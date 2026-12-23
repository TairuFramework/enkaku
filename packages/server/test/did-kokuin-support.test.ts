import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import {
  createControllerIdentity,
  createControllerResolver,
  createInception,
  didFromInception,
} from '@kokuin/controller'
import { type CryptoProvider, nobleCrypto, type VerifyItem } from '@kokuin/crypto'
import {
  createIdentity,
  createPeer4DocumentMethod,
  type MethodRegistry,
  randomIdentity,
} from '@kokuin/token'
import { describe, expect, it, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  ping: {
    type: 'request',
    param: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const expiresAt = () => Math.floor(Date.now() / 1000) + 300

async function makePeer(seedFill: number) {
  const identity = await createIdentity({
    didMethod: 'peer:4',
    keys: [
      { purpose: 'write', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(seedFill) },
      { purpose: 'kem', alg: 'X-Wing' },
      { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
    ],
  })
  return { did: identity.id, identity, longForm: identity.longForm }
}

function registryFor(did: string, longForm: string): MethodRegistry {
  return [
    createPeer4DocumentMethod({ load: async (asked) => (asked === did ? longForm : undefined) }),
  ]
}

describe('RPC signing identities via the methods registry', () => {
  it('verifies a peer-issued request when a methods registry is supplied', async () => {
    const serverIdentity = randomIdentity()
    const client = await makePeer(1)
    const handler = vi.fn(async () => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      protocol,
      handlers,
      identity: serverIdentity,
      accessRules: { ping: { allow: [client.did] } },
      methods: registryFor(client.did, client.longForm),
      transport: transports.server,
    })

    const msg = await client.identity.signToken({
      embedLongForm: false,
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-kokuin-1',
        prm: 'hello',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
    })

    await transports.client.write(msg as unknown as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()
    expect(response.value?.payload.typ).toBe('result')
    expect(handler).toHaveBeenCalledTimes(1)

    await server.dispose()
    await transports.dispose()
  })

  it.each([
    ['accepts', true, 'result'],
    ['refuses', false, 'error'],
  ])('%s a peer-issued request by the crypto provider verdict', async (_, verdict, typ) => {
    const serverIdentity = randomIdentity()
    const client = await makePeer(3)
    const verify = vi.fn(async (item: VerifyItem) => verdict && (await nobleCrypto.verify(item)))
    const crypto: CryptoProvider = {
      ...nobleCrypto,
      verify,
      verifyBatch: (items) => Promise.all(items.map(verify)),
    }
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      protocol,
      crypto,
      handlers: { ping: vi.fn(async () => 'pong') } as unknown as ProcedureHandlers<Protocol>,
      identity: serverIdentity,
      accessRules: { ping: { allow: [client.did] } },
      methods: registryFor(client.did, client.longForm),
      transport: transports.server,
    })

    const msg = await client.identity.signToken({
      embedLongForm: false,
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-kokuin-provider',
        prm: 'hello',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
    })
    await transports.client.write(msg as unknown as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()

    expect(response.value?.payload.typ).toBe(typ)
    expect(verify).toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  })

  it('rejects a peer-issued request when no methods registry is supplied', async () => {
    const serverIdentity = randomIdentity()
    const client = await makePeer(2)
    const handler = vi.fn(async () => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      protocol,
      handlers,
      identity: serverIdentity,
      accessRules: { ping: { allow: [client.did] } },
      transport: transports.server,
    })

    const msg = await client.identity.signToken({
      embedLongForm: false,
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-kokuin-2',
        prm: 'hello',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
    })

    await transports.client.write(msg as unknown as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()
    expect(response.value?.payload.typ).toBe('error')
    expect(handler).not.toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  })

  it.each([
    {
      name: 'refuses a controller-signed request at the signature bound with a protocol',
      withProtocol: true,
    },
    {
      name: 'without a protocol, refuses a controller-signed RPC through the methods registry',
      withProtocol: false,
    },
  ])('$name', async ({ withProtocol }) => {
    const seed = new Uint8Array(32).fill(4)
    const inception = await createInception({ seed, profile: 0 })
    const did = didFromInception(inception.event)
    const log = { chain: [inception], events: [] }
    const identity = await createControllerIdentity({ seed, profile: 0, log })
    const serverIdentity = randomIdentity()
    const handler = vi.fn(async () => 'pong')
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      protocol: withProtocol ? protocol : undefined,
      handlers: { ping: handler } as ProcedureHandlers<Protocol>,
      identity: serverIdentity,
      accessRules: { ping: { allow: [did] } },
      methods: [
        createControllerResolver({
          loadLog: async (asked) => {
            expect(asked).toBe(did)
            return log
          },
        }),
      ],
      transport: transports.server,
    })
    const message = await identity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'controller-request',
        prm: 'hello',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
    })
    expect(message.signature).toHaveLength(4498)
    await transports.client.write(message as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()
    if (withProtocol) {
      expect(response.value?.payload).toMatchObject({
        typ: 'error',
        code: 'EK02',
        data: { reason: 'INVALID_MESSAGE' },
      })
      expect(handler).not.toHaveBeenCalled()
    } else {
      expect(response.value?.payload).toMatchObject({
        typ: 'error',
        code: 'EK04',
        data: { reason: 'ACCESS_DENIED' },
      })
      expect(handler).not.toHaveBeenCalled()
    }
    await server.dispose()
    await transports.dispose()
  })
})
