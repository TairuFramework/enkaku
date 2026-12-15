import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createCapability } from '@kokuin/capability'
import { createIdentity, randomIdentity, stringifyToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  test: {
    type: 'request',
    param: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('Server verifyToken hook', () => {
  test('verifyToken hook is called during capability check', async () => {
    const serverSigner = randomIdentity()
    const delegatorSigner = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const clientSigner = randomIdentity()

    const verifyToken = vi.fn()

    const handlers = {
      test: vi.fn(async () => 'ok'),
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverSigner,
      accessRules: { '*': { allow: [delegatorSigner.id] } },
      verifyToken,
      transport: transports.server,
    })

    const capability = await createCapability({
      signer: delegatorSigner,
      payload: {
        sub: delegatorSigner.id,
        aud: clientSigner.id,
        act: '*',
        res: '*',
      },
    })

    const msg = await clientSigner.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: 'r1',
        prm: 'hello',
        aud: serverSigner.id,
        sub: delegatorSigner.id,
        cap: stringifyToken(capability),
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(msg as unknown as AnyClientMessageOf<Protocol>)

    const response = await transports.client.read()
    expect(response.value?.payload.typ).toBe('result')

    expect(verifyToken).toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  })

  test('verifyToken hook rejection prevents handler execution', async () => {
    const serverSigner = randomIdentity()
    const delegatorSigner = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const clientSigner = randomIdentity()

    const verifyToken = vi.fn(() => {
      throw new Error('Token revoked')
    })

    const handler = vi.fn(async () => 'ok')
    const handlers = { test: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverSigner,
      accessRules: { '*': { allow: [delegatorSigner.id] } },
      verifyToken,
      transport: transports.server,
    })

    const capability = await createCapability({
      signer: delegatorSigner,
      payload: {
        sub: delegatorSigner.id,
        aud: clientSigner.id,
        act: '*',
        res: '*',
      },
    })

    const msg = await clientSigner.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: 'r1',
        prm: 'hello',
        aud: serverSigner.id,
        sub: delegatorSigner.id,
        cap: stringifyToken(capability),
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(msg as unknown as AnyClientMessageOf<Protocol>)

    const response = await transports.client.read()
    expect(response.value?.payload.typ).toBe('error')

    expect(handler).not.toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  })
})
