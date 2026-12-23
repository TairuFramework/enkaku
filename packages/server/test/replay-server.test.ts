import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createCapability } from '@kokuin/capability'
import { nobleCrypto } from '@kokuin/crypto'
import {
  createIdentity,
  createUnsignedToken,
  randomIdentity,
  stringifyToken,
  TokenErrors,
  verifyToken,
} from '@kokuin/token'
import { expect, test, vi } from 'vitest'

import {
  MemoryReplayCache,
  type ProcedureHandlers,
  type ReplayCache,
  Server,
  serve,
} from '../src/index.js'

const protocol = {
  notify: { type: 'event', data: { type: 'object' } },
  ping: { type: 'request', result: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

test.each(['missing', 'stale', 'far ahead'])(
  'rejects a signed request when the time bound is %s',
  async (bound) => {
    const signer = randomIdentity()
    const handler = vi.fn(() => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { ping: { allow: true } },
      transport: transports.server,
    })
    const message = await signer.signToken({
      payload: {
        typ: 'request',
        aud: signer.id,
        prc: 'ping',
        rid: `request-${bound}`,
        jti: `ping-${bound}`,
        ...(bound === 'stale' ? { iat: nowSeconds() - 120 } : {}),
        ...(bound === 'far ahead' ? { exp: nowSeconds() + 3_600 } : {}),
      } as const,
    })

    await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()
    expect(response.value?.payload).toMatchObject({
      code: 'EK02',
      msg: 'Message time is not accepted',
      data: { reason: 'INVALID_MESSAGE_TIME' },
    })
    expect(handler).not.toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  },
)

test.each([
  'expired',
  'altered signature',
  'unsigned',
  'future nbf',
  'expired capability',
  'hook expiry',
  'resolver expiry',
  'wrapped expiry',
  'cache expiry',
  'signature provider expiry',
] as const)('rejects a request with %s credentials', async (scenario) => {
  type RequestProtocol = {
    ping: { type: 'request'; param: { type: 'string' }; result: { type: 'string' } }
  }

  function makeIdentity() {
    return createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
  }

  const identity = await makeIdentity()
  const signer = await makeIdentity()
  const handler = vi.fn(() => 'pong')
  const expiry = TokenErrors.create('TOKEN_EXPIRED', { message: 'Other token expired' })
  const reject = vi.fn(async () => {
    if (scenario === 'wrapped expiry') throw new Error('Lookup failed', { cause: expiry })
    throw expiry
  })
  const lookup = scenario === 'resolver expiry' || scenario === 'wrapped expiry'
  const delegated = scenario === 'expired capability' || scenario === 'hook expiry'
  const transports = new DirectTransports<
    AnyServerMessageOf<RequestProtocol>,
    AnyClientMessageOf<RequestProtocol>
  >()
  const server = serve<RequestProtocol>({
    handlers: { ping: handler },
    identity,
    accessRules: { ping: { allow: true } },
    transport: transports.server,
    resolver: lookup ? reject : undefined,
    verifyToken: scenario === 'hook expiry' ? reject : undefined,
    crypto:
      scenario === 'signature provider expiry'
        ? { ...nobleCrypto, verify: reject, verifyBatch: reject }
        : undefined,
    cache: scenario === 'cache expiry' ? { get: () => undefined, set: reject } : undefined,
  })
  const now = nowSeconds()
  const cap = delegated
    ? await createCapability({
        signer: identity,
        payload: {
          sub: identity.id,
          aud: signer.id,
          act: 'ping',
          res: identity.id,
          exp: scenario === 'expired capability' ? now - 60 : now + 120,
        },
      })
    : undefined
  const payload = {
    typ: 'request',
    aud: identity.id,
    prc: 'ping',
    prm: 'ping',
    rid: 'request',
    jti: 'ping',
    exp:
      scenario === 'expired' || scenario === 'altered signature' || scenario === 'unsigned'
        ? now - 60
        : now + 60,
    ...(scenario === 'future nbf' ? { nbf: now + 30 } : {}),
    ...(cap == null ? {} : { sub: identity.id, cap: stringifyToken(cap) }),
  } as const
  const signed = await signer.signToken({
    payload: { ...payload, iss: signer.id },
    embedLongForm: !lookup,
  })
  const message = scenario === 'unsigned' ? createUnsignedToken({ payload }) : signed
  if (scenario === 'altered signature') {
    signed.signature = (signed.signature.startsWith('A') ? 'B' : 'A') + signed.signature.slice(1)

    await expect(verifyToken({ token: signed, keyPurpose: 'write' })).rejects.toMatchObject({
      data: { reason: 'INVALID_SIGNATURE' },
    })
  }

  const event = server.events.once('handlerError')
  await transports.client.write(message)
  const response = await transports.client.read()
  const expired = scenario === 'expired'
  const expected = expired
    ? { code: 'EK03', msg: 'Token expired', data: { reason: 'TOKEN_EXPIRED' } }
    : { code: 'EK04', msg: 'Access denied', data: { reason: 'ACCESS_DENIED' } }
  expect(response.value?.payload).toMatchObject(expected)
  expect(response.value?.payload).not.toHaveProperty('cause')
  expect(response.value?.payload).toHaveProperty('data', expected.data)
  expect(await event).toMatchObject({
    category: 'auth',
    error: { code: expected.code, data: expected.data },
  })
  expect(handler).not.toHaveBeenCalled()
  if (
    lookup ||
    scenario === 'hook expiry' ||
    scenario === 'cache expiry' ||
    scenario === 'signature provider expiry'
  ) {
    expect(reject).toHaveBeenCalledOnce()
  }

  await server.dispose()
  await transports.dispose()
})

test('accepts a request without exp or iat once when rejectStale is false', async () => {
  const signer = randomIdentity()
  const handler = vi.fn(() => 'pong')
  const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { ping: { allow: true } },
    transport: transports.server,
    replay: { rejectStale: false },
  })
  const message = await signer.signToken({
    payload: {
      typ: 'request',
      aud: signer.id,
      prc: 'ping',
      rid: 'unbounded-dedup',
    } as const,
  })

  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
  const first = await transports.client.read()
  expect(first.value?.payload).toEqual(expect.objectContaining({ typ: 'result', val: 'pong' }))
  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
  const second = await transports.client.read()
  expect(second.value?.payload).toMatchObject({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } })
  expect(handler).toHaveBeenCalledTimes(1)

  await server.dispose()
  await transports.dispose()
})

test('rejects a replayed signed event with EK09', async () => {
  const signer = randomIdentity()
  const handler = vi.fn()
  const handlers = { notify: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { notify: { allow: true } },
    transport: transports.server,
  })

  const message = await signer.signToken({
    payload: {
      typ: 'event',
      aud: signer.id,
      prc: 'notify',
      data: 'hello',
      jti: 'evt-1',
      exp: nowSeconds() + 300,
    } as const,
  })

  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
  const errorEvent = server.events.once('handlerError')
  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await errorEvent
  expect(emitted).toEqual(
    expect.objectContaining({
      error: expect.objectContaining({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }),
      category: 'auth',
    }),
  )

  await server.dispose()
  await transports.dispose()
})

test('rejects a replay across two connections to the same server', async () => {
  const signer = randomIdentity()
  const handler = vi.fn()
  const handlers = { notify: handler } as unknown as ProcedureHandlers<Protocol>
  const t1 = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
  const t2 = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()

  const server = new Server<Protocol>({
    handlers,
    identity: signer,
    accessRules: { notify: { allow: true } },
    transports: [t1.server, t2.server],
  })

  const message = await signer.signToken({
    payload: {
      typ: 'event',
      aud: signer.id,
      prc: 'notify',
      data: 'hello',
      jti: 'evt-cross',
      exp: nowSeconds() + 300,
    } as const,
  })

  await t1.client.write(message as unknown as AnyClientMessageOf<Protocol>)
  const errorEvent = server.events.once('handlerError')
  await t2.client.write(message as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await errorEvent
  expect(emitted).toEqual(
    expect.objectContaining({
      error: expect.objectContaining({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }),
    }),
  )

  await server.dispose()
  await t1.dispose()
  await t2.dispose()
})

test.each(['missing', 'expired', 'stale'])(
  'rejects a signed event when the time bound is %s',
  async (bound) => {
    const signer = randomIdentity()
    const handler = vi.fn()
    const handlers = { notify: handler } as unknown as ProcedureHandlers<Protocol>
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { notify: { allow: true } },
      transport: transports.server,
      replay: { maxAge: 1_000, now: () => Date.now() + 120_000 },
    })

    const message = await signer.signToken({
      payload: {
        typ: 'event',
        aud: signer.id,
        prc: 'notify',
        data: 'hello',
        jti: `evt-${bound}`,
        ...(bound === 'stale' ? { iat: nowSeconds() - 300 } : {}),
        ...(bound === 'expired' ? { exp: nowSeconds() + 60 } : {}),
      } as const,
    })

    const errorEvent = server.events.once('handlerError')
    await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

    const emitted = await errorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK02', data: { reason: 'INVALID_MESSAGE_TIME' } }),
      }),
    )
    expect(handler).not.toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  },
)

test('replay: { enabled: false } disables protection', async () => {
  const signer = randomIdentity()
  const handler = vi.fn()
  const handlers = { notify: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const errorHandler = vi.fn()

  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { notify: { allow: true } },
    transport: transports.server,
    replay: { enabled: false },
  })
  server.events.on('handlerError', errorHandler)

  const message = await signer.signToken({
    payload: {
      typ: 'event',
      aud: signer.id,
      prc: 'notify',
      data: 'hello',
      jti: 'evt-off',
      exp: nowSeconds() + 300,
    } as const,
  })

  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

  await server.dispose()
  await transports.dispose()

  expect(handler).toHaveBeenCalledTimes(2)
  expect(errorHandler).not.toHaveBeenCalled()
})

test('uses a custom cache when provided', async () => {
  const signer = randomIdentity()
  const handlers = { notify: vi.fn() } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const cache = new MemoryReplayCache()
  const spy = vi.spyOn(cache, 'checkAndRecord')

  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { notify: { allow: true } },
    transport: transports.server,
    replay: { cache },
  })

  const message = await signer.signToken({
    payload: {
      typ: 'event',
      aud: signer.id,
      prc: 'notify',
      data: 'hello',
      jti: 'evt-custom',
      exp: nowSeconds() + 300,
    } as const,
  })
  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

  await server.dispose()
  await transports.dispose()

  expect(spy).toHaveBeenCalled()
})

test.each([
  ['replayed', 'EK09', 'REPLAY_DETECTED'],
  ['stale', 'EK02', 'INVALID_MESSAGE_TIME'],
])('rejects a %s signed channel send with %s', async (kind, code, reason) => {
  const rid = `channel-${kind}`
  const ready = Promise.withResolvers<void>()
  const delivered = Promise.withResolvers<void>()
  const expiresAt = nowSeconds() + 300
  const signer = randomIdentity()
  const receivedValues: Array<unknown> = []
  const handler = vi.fn(async (ctx) => {
    ready.resolve()
    for await (const value of ctx.readable) {
      receivedValues.push(value)
      delivered.resolve()
    }
    return 'done'
  })
  const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { chat: { allow: true } },
    transport: transports.server,
  })

  const channelMsg = await signer.signToken({
    payload: {
      typ: 'channel',
      aud: signer.id,
      prc: 'chat',
      rid,
      jti: `open-${kind}`,
      exp: expiresAt,
    } as const,
  })
  await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
  await ready.promise

  const sendMsg = await signer.signToken({
    payload: {
      typ: 'send',
      prc: 'chat',
      rid,
      val: 'hello',
      jti: `send-${kind}`,
      ...(kind === 'stale' ? { iat: nowSeconds() - 120 } : { exp: expiresAt }),
    } as const,
  })

  if (kind === 'replayed') {
    await transports.client.write(sendMsg as AnyClientMessageOf<Protocol>)
    await delivered.promise
  }

  const writes = vi.spyOn(transports.server, 'write')
  const errorEvent = server.events.once('handlerError')
  await transports.client.write(sendMsg as AnyClientMessageOf<Protocol>)
  expect(await errorEvent).toMatchObject({
    category: 'auth',
    payload: { rid },
    error: { code, data: { reason } },
  })
  expect(writes).not.toHaveBeenCalled()
  expect(receivedValues).toEqual(kind === 'replayed' ? ['hello'] : [])

  await server.dispose()
  await transports.dispose()
})

test('rejects a replayed signed channel abort with EK09', async () => {
  const expiresAt = nowSeconds() + 300
  const signer = randomIdentity()

  let resolveHandler: (value: string) => void = () => {}
  const handlerDone = new Promise<string>((resolve) => {
    resolveHandler = resolve
  })
  const handler = vi.fn(() => handlerDone)
  const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { chat: { allow: true } },
    transport: transports.server,
  })

  const channelMsg = await signer.signToken({
    payload: {
      typ: 'channel',
      aud: signer.id,
      prc: 'chat',
      rid: 'abort-replay',
      prm: undefined,
      exp: expiresAt,
    } as const,
  })
  await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
  await new Promise((resolve) => setTimeout(resolve, 50))

  const abortMsg = await signer.signToken({
    payload: {
      typ: 'abort',
      rid: 'abort-replay',
      rsn: 'Close',
      jti: 'abort-replay-1',
      exp: expiresAt,
    } as const,
  })

  const aborted = vi.fn()
  server.events.on('handlerAbort', aborted)

  await transports.client.write(abortMsg as unknown as AnyClientMessageOf<Protocol>)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(aborted).toHaveBeenCalledWith({ rid: 'abort-replay', reason: 'Close' })

  const errorEvent = server.events.once('handlerError')
  await transports.client.write(abortMsg as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await errorEvent
  expect(emitted).toEqual(
    expect.objectContaining({
      error: expect.objectContaining({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }),
      category: 'auth',
    }),
  )

  resolveHandler('done')
  await server.dispose()
  await transports.dispose()
})

test('rejects a replayed abort even after its target controller is gone', async () => {
  const expiresAt = nowSeconds() + 300
  const signer = randomIdentity()

  const handler = vi.fn(async (ctx) => {
    for await (const _value of ctx.readable) {
    }
    return 'done'
  })
  const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { chat: { allow: true } },
    transport: transports.server,
  })

  const channelMsg = await signer.signToken({
    payload: {
      typ: 'channel',
      aud: signer.id,
      prc: 'chat',
      rid: 'abort-gone',
      prm: undefined,
      exp: expiresAt,
    } as const,
  })
  await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
  await new Promise((resolve) => setTimeout(resolve, 50))

  const abortMsg = await signer.signToken({
    payload: {
      typ: 'abort',
      rid: 'abort-gone',
      rsn: 'Close',
      jti: 'abort-gone-1',
      exp: expiresAt,
    } as const,
  })

  const aborted = vi.fn()
  server.events.on('handlerAbort', aborted)

  await transports.client.write(abortMsg as unknown as AnyClientMessageOf<Protocol>)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(aborted).toHaveBeenCalledWith({ rid: 'abort-gone', reason: 'Close' })

  const errorEvent = server.events.once('handlerError')
  await transports.client.write(abortMsg as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await errorEvent
  expect(emitted).toEqual(
    expect.objectContaining({
      error: expect.objectContaining({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }),
      category: 'auth',
    }),
  )

  await server.dispose()
  await transports.dispose()
})

test('does not treat a reused jti from a different issuer as a replay', async () => {
  const signerA = randomIdentity()
  const signerB = randomIdentity()
  const handler = vi.fn()
  const handlers = { notify: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const errorHandler = vi.fn()

  const server = serve<Protocol>({
    handlers,
    identity: signerA,
    accessRules: { notify: { allow: true } },
    transport: transports.server,
  })
  server.events.on('handlerError', errorHandler)

  const messageA = await signerA.signToken({
    payload: {
      typ: 'event',
      aud: signerA.id,
      prc: 'notify',
      data: 'from-a',
      jti: 'shared-jti',
      exp: nowSeconds() + 300,
    } as const,
  })
  const messageB = await signerB.signToken({
    payload: {
      typ: 'event',
      aud: signerA.id,
      prc: 'notify',
      data: 'from-b',
      jti: 'shared-jti',
      exp: nowSeconds() + 300,
    } as const,
  })

  await transports.client.write(messageA as unknown as AnyClientMessageOf<Protocol>)
  await transports.client.write(messageB as unknown as AnyClientMessageOf<Protocol>)

  await server.dispose()
  await transports.dispose()

  expect(handler).toHaveBeenCalledTimes(2)
  expect(errorHandler).not.toHaveBeenCalled()
})

test('delegates the dedup decision to a custom cache', async () => {
  const signer = randomIdentity()
  const handler = vi.fn()
  const handlers = { notify: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const seen: Array<string> = []
  const cache: ReplayCache = {
    checkAndRecord(key: string): boolean {
      seen.push(key)
      return false
    },
  }

  const server = serve<Protocol>({
    handlers,
    identity: signer,
    accessRules: { notify: { allow: true } },
    transport: transports.server,
    replay: { cache },
  })

  const message = await signer.signToken({
    payload: {
      typ: 'event',
      aud: signer.id,
      prc: 'notify',
      data: 'hello',
      jti: 'evt-delegate',
      exp: nowSeconds() + 300,
    } as const,
  })

  const errorEvent = server.events.once('handlerError')
  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await errorEvent
  expect(emitted).toEqual(
    expect.objectContaining({
      error: expect.objectContaining({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }),
      category: 'auth',
    }),
  )
  expect(handler).not.toHaveBeenCalled()
  expect(seen).toHaveLength(1)
  expect(seen[0]).toContain('evt-delegate')

  await server.dispose()
  await transports.dispose()
})

test('does not consume the replay key when a message fails the encryption check', async () => {
  const localProtocol = {
    secret: { type: 'request', result: { type: 'string' } },
  } as const satisfies ProtocolDefinition
  type Local = typeof localProtocol

  const signer = randomIdentity()
  const handler = vi.fn(() => 'OK')
  const handlers = { secret: handler } as unknown as ProcedureHandlers<Local>
  const transports = new DirectTransports<AnyServerMessageOf<Local>, AnyClientMessageOf<Local>>()

  const server = serve<Local>({
    handlers,
    identity: signer,
    encryptionPolicy: 'required',
    transport: transports.server,
  })

  const message = (await signer.signToken({
    payload: {
      typ: 'request',
      prc: 'secret',
      rid: 'r1',
      jti: 'enc-fail-1',
      exp: nowSeconds() + 300,
    },
  })) as unknown as AnyClientMessageOf<Local>

  await transports.client.write(message)
  const first = await transports.client.read()
  expect(first.value?.payload).toMatchObject({
    code: 'EK02',
    data: { reason: 'ENCRYPTION_REQUIRED' },
  })

  await transports.client.write(message)
  const second = await transports.client.read()
  expect(second.value?.payload).toMatchObject({
    code: 'EK02',
    data: { reason: 'ENCRYPTION_REQUIRED' },
  })

  expect(handler).not.toHaveBeenCalled()

  await server.dispose()
  await transports.dispose()
})

test('a rejecting async replay cache surfaces transportError and disposes', async () => {
  const signer = randomIdentity()
  const handler = vi.fn()
  const handlers = { notify: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const cache: ReplayCache = {
    checkAndRecord: () => Promise.reject(new Error('cache backend down')),
  }

  const server = new Server<Protocol>({
    handlers,
    identity: signer,
    accessRules: { notify: { allow: true } },
    replay: { cache },
  })

  const message = await signer.signToken({
    payload: {
      typ: 'event',
      aud: signer.id,
      prc: 'notify',
      data: 'hello',
      jti: 'evt-guard',
      iat: nowSeconds(),
    } as const,
  })

  const transportError = server.events.once('transportError')
  const handling = server.handle(transports.server)
  await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await transportError
  expect(emitted.error).toBeInstanceOf(Error)
  expect(handler).not.toHaveBeenCalled()
  await expect(handling).resolves.toBeUndefined()

  await server.dispose()
  await transports.dispose()
})

test('a rejecting async replay cache surfaces transportError and disposes (send guard)', async () => {
  const expiresAt = nowSeconds() + 300
  const signer = randomIdentity()
  const receivedValues: Array<unknown> = []
  const handler = vi.fn(async (ctx) => {
    for await (const value of ctx.readable) {
      receivedValues.push(value)
    }
    return 'done'
  })
  const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const cache: ReplayCache = {
    checkAndRecord: (key: string) =>
      key.includes('send-guard') ? Promise.reject(new Error('cache backend down')) : true,
  }

  const server = new Server<Protocol>({
    handlers,
    identity: signer,
    accessRules: { chat: { allow: true } },
    replay: { cache },
  })

  const handling = server.handle(transports.server)

  const channelMsg = await signer.signToken({
    payload: {
      typ: 'channel',
      aud: signer.id,
      prc: 'chat',
      rid: 'send-guard-rid',
      prm: undefined,
      exp: expiresAt,
    } as const,
  })
  await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
  await new Promise((resolve) => setTimeout(resolve, 50))

  const sendMsg = await signer.signToken({
    payload: {
      typ: 'send',
      prc: 'chat',
      rid: 'send-guard-rid',
      val: 'hello',
      jti: 'send-guard-1',
      exp: expiresAt,
    } as const,
  })

  const transportError = server.events.once('transportError')
  await transports.client.write(sendMsg as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await transportError
  expect(emitted.error).toBeInstanceOf(Error)
  expect(receivedValues).not.toContain('hello')
  await expect(handling).resolves.toBeUndefined()

  await server.dispose()
  await transports.dispose()
})

test('a rejecting async replay cache surfaces transportError and disposes (abort guard)', async () => {
  const expiresAt = nowSeconds() + 300
  const signer = randomIdentity()

  let resolveHandler: (value: string) => void = () => {}
  const handlerDone = new Promise<string>((resolve) => {
    resolveHandler = resolve
  })
  const handler = vi.fn(() => handlerDone)
  const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()

  const cache: ReplayCache = {
    checkAndRecord: (key: string) =>
      key.includes('abort-guard') ? Promise.reject(new Error('cache backend down')) : true,
  }

  const server = new Server<Protocol>({
    handlers,
    identity: signer,
    accessRules: { chat: { allow: true } },
    replay: { cache },
  })

  const handling = server.handle(transports.server)

  const channelMsg = await signer.signToken({
    payload: {
      typ: 'channel',
      aud: signer.id,
      prc: 'chat',
      rid: 'abort-guard-rid',
      prm: undefined,
      exp: expiresAt,
    } as const,
  })
  await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
  await new Promise((resolve) => setTimeout(resolve, 50))

  const abortMsg = await signer.signToken({
    payload: {
      typ: 'abort',
      rid: 'abort-guard-rid',
      rsn: 'Close',
      jti: 'abort-guard-1',
      exp: expiresAt,
    } as const,
  })

  const aborted = vi.fn()
  server.events.on('handlerAbort', aborted)

  const transportError = server.events.once('transportError')
  await transports.client.write(abortMsg as unknown as AnyClientMessageOf<Protocol>)

  const emitted = await transportError
  expect(emitted.error).toBeInstanceOf(Error)
  expect(aborted).not.toHaveBeenCalledWith({ rid: 'abort-guard-rid', reason: 'Close' })

  resolveHandler('done')

  await expect(handling).resolves.toBeUndefined()

  await server.dispose()
  await transports.dispose()
})

test.each(
  (['abort', 'send'] as const).flatMap((typ) =>
    (['data first', 'data omitted first', 'distinct without data'] as const).map((mode) => ({
      typ,
      mode,
    })),
  ),
)('$typ uses verified signed input: $mode', async ({ typ, mode }) => {
  const signer = randomIdentity()
  const received: Array<string> = []
  let ready = Promise.withResolvers<void>()
  const handlers: ProcedureHandlers<Protocol> = {
    ping: () => 'pong',
    notify: () => {},
    chat: async (ctx) => {
      ready.resolve()
      for await (const value of ctx.readable) {
        received.push(value)
      }
      return 'done'
    },
  }
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const server = serve<Protocol>({
    protocol,
    handlers,
    identity: signer,
    accessRules: { chat: { allow: true }, ping: { allow: true } },
    transport: transports.server,
  })
  const errors = vi.fn()
  const aborted = vi.fn()
  server.events.on('handlerError', errors)
  server.events.on('handlerAbort', aborted)
  try {
    for (const rid of ['first', 'second']) {
      ready = Promise.withResolvers<void>()
      await transports.client.write(
        (await signer.signToken({
          payload: { typ: 'channel', prc: 'chat', rid, aud: signer.id, exp: nowSeconds() + 300 },
        })) as AnyClientMessageOf<Protocol>,
      )
      await ready.promise
    }
    const first = await signer.signToken({
      payload:
        typ === 'send'
          ? { typ, prc: 'chat', rid: 'first', val: 'hello', exp: nowSeconds() + 300 }
          : { typ, rid: 'first', rsn: 'Close', exp: nowSeconds() + 300 },
    })
    const second =
      mode === 'distinct without data'
        ? await signer.signToken({ payload: { ...first.payload, rid: 'second' } })
        : first
    const withoutData = ({ header, payload, signature }: typeof first) => ({
      header,
      payload,
      signature,
    })
    await transports.client.write(
      (mode === 'data first' ? first : withoutData(first)) as AnyClientMessageOf<Protocol>,
    )
    await transports.client.write(
      (mode === 'data omitted first'
        ? second
        : withoutData(second)) as AnyClientMessageOf<Protocol>,
    )
    await transports.client.write(
      (await signer.signToken({
        payload: {
          typ: 'request',
          prc: 'ping',
          rid: 'barrier',
          aud: signer.id,
          exp: nowSeconds() + 300,
        },
      })) as AnyClientMessageOf<Protocol>,
    )
    let response = await transports.client.read()
    const replies = []
    while (response.value?.payload.rid !== 'barrier') {
      replies.push(response.value?.payload)
      response = await transports.client.read()
    }
    expect(response.value?.payload).toMatchObject({ typ: 'result', val: 'pong' })
    const distinct = mode === 'distinct without data'
    expect(errors, mode).toHaveBeenCalledTimes(distinct ? 0 : 1)
    if (!distinct) {
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'auth',
          payload: expect.objectContaining({ rid: 'first' }),
          error: expect.objectContaining({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }),
        }),
      )
      expect(replies.every((reply) => reply?.typ === 'result')).toBe(true)
      if (typ === 'send') {
        await transports.client.write(
          (await signer.signToken({
            payload: {
              typ: 'abort',
              rid: 'first',
              rsn: 'Close',
              jti: crypto.randomUUID(),
              exp: nowSeconds() + 300,
            },
          })) as AnyClientMessageOf<Protocol>,
        )
      }
      if (replies.length === 0) replies.push((await transports.client.read()).value?.payload)
      expect(replies).toEqual([
        expect.objectContaining({ typ: 'result', rid: 'first', val: 'done' }),
      ])
    }
    if (typ === 'send') {
      expect(received, mode).toEqual(distinct ? ['hello', 'hello'] : ['hello'])
    } else {
      expect(aborted, mode).toHaveBeenCalledTimes(distinct ? 2 : 1)
    }
  } finally {
    await server.dispose()
    await transports.dispose()
  }
})
