import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createCapability } from '@kokuin/capability'
import {
  createIdentity,
  type DIDCache,
  type DIDDoc,
  isSignedToken,
  normalizeDID,
  randomIdentity,
  stringifyToken,
} from '@kokuin/token'
import { expect, onTestFinished, test, vi } from 'vitest'

import { serve } from '../src/index.js'

const protocol = {
  request: { type: 'request', result: { type: 'string' } },
  stream: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  channel: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

function createClearableCache(): { cache: DIDCache; clear: () => void } {
  const docs = new Map<string, DIDDoc>()
  return {
    cache: {
      get: (shortForm) => docs.get(shortForm),
      set: ({ shortForm, doc }) => {
        docs.set(shortForm, doc)
      },
    },
    clear: () => docs.clear(),
  }
}

function createClientIdentity() {
  return createIdentity({
    keys: [
      { purpose: 'write', alg: 'EdDSA' },
      { purpose: 'kem', alg: 'X-Wing' },
      { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
    ],
  })
}

async function setup(subject?: string) {
  const identity = randomIdentity()
  const sender = await createClientIdentity()
  const { cache, clear } = createClearableCache()
  await cache.set({ shortForm: normalizeDID(sender.id), doc: sender.doc })
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const handler = vi.fn(async () => 'ok')
  const handlerError = vi.fn()
  const checkAndRecord = vi.fn(() => true)
  const server = serve<Protocol>({
    identity,
    cache,
    transport: transports.server,
    handlers: { request: handler, stream: handler, channel: handler },
    accessRules: { '*': { allow: [subject ?? sender.id] } },
    signReply: true,
    replay: { cache: { checkAndRecord } },
  })
  server.events.on('handlerError', handlerError)
  onTestFinished(async () => {
    await server.dispose()
    await transports.dispose()
  })

  async function send(typ: keyof Protocol, cap?: string) {
    const message = await sender.signToken({
      embedLongForm: false,
      payload: {
        typ,
        prc: typ,
        rid: 'r1',
        aud: identity.id,
        exp: Math.floor(Date.now() / 1000) + 60,
        sub: subject,
        cap,
      },
    })
    await transports.client.write(message as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()
    if (response.done) throw new Error('Missing response')
    return response.value
  }
  return { cache, clear, sender, identity, send, handler, handlerError, checkAndRecord }
}

test('a request from an unknown short ID is told its document is missing', async () => {
  const { clear, send, handler, handlerError, checkAndRecord } = await setup()
  clear()
  const response = await send('request')
  expect(response.payload).toMatchObject({
    typ: 'error',
    code: 'EK06',
    data: { reason: 'DOCUMENT_MISSING' },
    rid: 'r1',
  })
  expect(isSignedToken(response)).toBe(false)
  expect(handler).not.toHaveBeenCalled()
  expect(handlerError).not.toHaveBeenCalled()
  expect(checkAndRecord).not.toHaveBeenCalled()
})

test('an unknown capability issuer is an access denial', async () => {
  const issuer = await createClientIdentity()
  const subject = normalizeDID(issuer.id)
  const { cache, sender, identity, send, handlerError } = await setup(subject)
  const get = vi.spyOn(cache, 'get')
  const capability = await createCapability({
    signer: issuer,
    embedLongForm: false,
    payload: { aud: normalizeDID(sender.id), sub: subject, act: 'request', res: identity.id },
  })
  const response = await send('request', stringifyToken(capability))
  expect(get).toHaveBeenCalledWith(subject)
  expect(response.payload).toMatchObject({
    typ: 'error',
    code: 'EK04',
    data: { reason: 'ACCESS_DENIED' },
  })
  expect(handlerError).toHaveBeenCalledWith(expect.objectContaining({ category: 'auth' }))
})

test.each(['stream', 'channel'] as const)(
  'an unknown short ID opening a %s is an access denial',
  async (typ) => {
    const { clear, send } = await setup()
    clear()
    const response = await send(typ)
    expect(response.payload).toMatchObject({
      typ: 'error',
      code: 'EK04',
      data: { reason: 'ACCESS_DENIED' },
    })
  },
)
