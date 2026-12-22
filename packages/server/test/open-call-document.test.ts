import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { nobleCrypto } from '@kokuin/crypto'
import {
  createIdentity,
  type DIDCache,
  type DIDDoc,
  normalizeDID,
  randomIdentity,
} from '@kokuin/token'
import { expect, onTestFinished, test, vi } from 'vitest'

import { type InvocationHook, MemoryReplayCache, serve } from '../src/index.js'

const protocol = {
  request: { type: 'request', result: { type: 'string' } },
  stream: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  channel: {
    type: 'channel',
    send: { anyOf: [{ type: 'string' }, { type: 'number' }] },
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

async function setup(onInvocation?: InvocationHook, capacity = 1) {
  const identity = randomIdentity()
  const sender = await createClientIdentity()
  const { cache, clear } = createClearableCache()
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const { client } = transports
  const replay = new MemoryReplayCache({})
  const checked = vi.fn<(key: string, expiry: number) => boolean | Promise<boolean>>(
    (key, expiry) => replay.checkAndRecord(key, expiry),
  )
  const started = Promise.withResolvers<AbortSignal>()
  const values = new TransformStream<unknown, unknown>()
  const reader = values.readable.getReader()
  const writer = values.writable.getWriter()
  function waitForAbort({ signal }: { signal: AbortSignal }) {
    started.resolve(signal)
    return new Promise<string>((resolve) => signal.addEventListener('abort', () => resolve('done')))
  }
  const verify = vi.fn(nobleCrypto.verify)
  const server = serve<Protocol>({
    crypto: { ...nobleCrypto, verify },
    identity,
    cache,
    onInvocation,
    transport: transports.server,
    handlers: {
      request: (ctx) => (ctx.message.payload.rid.startsWith('result') ? 'ok' : waitForAbort(ctx)),
      stream: waitForAbort,
      channel: async ({ signal, readable }) => {
        started.resolve(signal)
        for await (const value of readable) await writer.write(value)
        return 'done'
      },
    },
    limits: { maxConcurrentHandlers: capacity, maxControllers: capacity === 1 ? 10 : capacity },
    accessRules: { '*': { allow: true } },
    replay: { cache: { checkAndRecord: checked } },
  })
  const failed = Promise.withResolvers<string>()
  server.events.on('handlerError', ({ error, messageType }) => {
    if (messageType === 'send') failed.resolve(error.code)
  })
  onTestFinished(async () => {
    await reader.cancel()
    await server.dispose()
    await transports.dispose()
  })
  type Input = {
    typ: keyof Protocol | 'send' | 'abort'
    rid?: string
    val?: unknown
    full?: boolean
    exp?: number
    other?: boolean
  }
  async function write({
    typ,
    rid = 'call',
    val,
    full = typ !== 'send' && typ !== 'abort',
    exp,
    other,
  }: Input) {
    const signer = other ? randomIdentity() : sender
    const token = (await signer.signToken({
      embedLongForm: full,
      payload: {
        typ,
        rid,
        prc: typ === 'send' ? 'channel' : typ,
        aud: identity.id,
        ...(exp == null ? {} : { exp }),
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomUUID(),
        val,
      },
    })) as AnyClientMessageOf<Protocol>
    await client.write(token)
    return token
  }
  async function receive() {
    return Promise.race([reader.read().then(({ value }) => value), failed.promise])
  }
  async function response() {
    return (await client.read()).value?.payload
  }
  async function abort() {
    const signal = await started.promise
    const aborted = new Promise<string>((resolve) =>
      signal.addEventListener('abort', () => resolve('aborted')),
    )
    const failure = server.events.once('handlerError').then(({ error }) => error.code)
    await write({ typ: 'abort' })
    expect(await Promise.race([aborted, failure])).toBe('aborted')
    expect(signal.aborted).toBe(true)
  }
  return {
    server,
    transport: transports.server,
    client,
    cache,
    clear,
    sender,
    write,
    receive,
    response,
    abort,
    checked,
    verify,
    started: started.promise,
  }
}

test('a send arrives after the opener document is dropped', async () => {
  const { write, receive, clear, started, server } = await setup()
  const errors = vi.fn()
  server.events.on('handlerError', errors)
  await write({ typ: 'channel' })
  await started
  await write({ typ: 'send', val: 'first' })
  expect(await receive()).toBe('first')
  clear()
  await write({ typ: 'send', val: 'later' })
  expect(await receive()).toBe('later')
  expect(errors).not.toHaveBeenCalled()
})

test.each(['channel', 'stream', 'request'] as const)(
  'an abort of a %s works after the opener document is dropped',
  async (typ) => {
    const { write, started, clear, abort } = await setup()
    await write({ typ })
    await started
    clear()
    await abort()
  },
)

test('a document dropped before the handler starts is still held', async () => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const { cache, sender, write, clear, receive, checked } = await setup(() => {
    entered.resolve()
    return gate.promise
  })
  await cache.set({ shortForm: normalizeDID(sender.id), doc: sender.doc })
  await write({ typ: 'channel', full: false })
  await entered.promise
  clear()
  await write({ typ: 'send', val: 'early' })
  try {
    await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(2))
  } finally {
    gate.resolve()
  }
  expect(await receive()).toBe('early')
})

test('a refused duplicate does not let a send overtake the invocation hook', async () => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const { write, client, server, abort, response, receive, checked, clear } = await setup(() => {
    entered.resolve()
    return gate.promise
  })
  const channel = await write({ typ: 'channel' })
  await entered.promise
  try {
    const refused = server.events.once('handlerError')
    await client.write(channel)
    expect((await refused).error).toMatchObject({
      code: 'EK09',
      data: { reason: 'REPLAY_DETECTED' },
    })
    clear()
    await write({ typ: 'send', val: 'early' })
    await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(3))
  } finally {
    gate.resolve()
  }
  await write({ typ: 'send', val: 'late' })
  expect(await receive()).toBe('early')
  expect(await receive()).toBe('late')
  await abort()
  expect(await response()).toMatchObject({ code: 'EK10' })
})

test('messages sent before the opener is verified keep their order', async () => {
  const { cache, write, receive } = await setup()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const store = cache.set
  cache.set = async (entry) => {
    entered.resolve()
    await gate.promise
    await store(entry)
  }
  await write({ typ: 'channel' })
  await entered.promise
  for (const val of [1, 2, 3]) await write({ typ: 'send', val })
  gate.resolve()
  expect(await Promise.all([receive(), receive(), receive()])).toEqual([1, 2, 3])
})

test('a refused duplicate ID leaves the running call abortable', async () => {
  const { write, started, server, client, response, clear, abort } = await setup()
  const request = await write({ typ: 'request' })
  await started
  const refused = server.events.once('handlerError')
  await client.write(request)
  expect((await refused).error).toMatchObject({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } })
  clear()
  await abort()
  expect(await response()).toMatchObject({ code: 'EK10' })
})

test.each(['request', 'stream', 'channel'] as const)(
  'duplicate %s cannot take ownership',
  async (typ) => {
    const { write, started, server, abort, response, clear } = await setup(undefined, 2)
    const starts = vi.fn()
    server.events.on('handlerStart', starts)
    await write({ typ })
    await started
    const refused = Promise.race([
      server.events.once('handlerError'),
      server.events.once('handlerStart').then(() => {
        throw Error('duplicate started')
      }),
    ])
    await write({ typ })
    expect((await refused).error).toMatchObject({
      code: 'EK02',
      data: { reason: 'INVALID_MESSAGE' },
      message: 'Request ID already in use',
    })
    expect(starts).toHaveBeenCalledTimes(1)
    clear()
    await abort()
    expect(await response()).toMatchObject({ code: 'EK10' })
    const next = server.events.once('handlerStart')
    await write({ typ: 'request', rid: 'pending' })
    await next
    await write({ typ: 'request', rid: 'result' })
    expect(await response()).toMatchObject({ val: 'ok' })
    await write({ typ: 'abort', rid: 'pending' })
    expect(await response()).toMatchObject({ code: 'EK10', rid: 'pending' })
  },
)

test('immediate reuse after every result', async () => {
  const { write, response, transport, checked } = await setup()
  const send = transport.write.bind(transport)
  let gate = Promise.withResolvers<void>()
  vi.spyOn(transport, 'write').mockImplementation(async (message) => {
    const wait = gate.promise
    await send(message)
    await wait
  })
  try {
    for (let i = 0; i < 6; i++) {
      const previous = gate
      gate = Promise.withResolvers<void>()
      const verified = Promise.withResolvers<void>()
      checked.mockImplementationOnce(() => {
        verified.resolve()
        return true
      })
      await write({ typ: 'request', rid: 'result' })
      await verified.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      previous.resolve()
      expect(await response()).toMatchObject({ val: 'ok' })
    }
  } finally {
    gate.resolve()
  }
})

test('nothing is kept for finished calls', async () => {
  const { write, server, response, clear } = await setup(({ rid }) => {
    if (rid?.startsWith('reject')) throw new Error('rejected')
  })
  const ids: Array<string> = []
  for (let i = 0; i < 5; i++) {
    const result = `result${i}`
    const abort = `abort${i}`
    const reject = `reject${i}`
    const limit = `limit${i}`
    ids.push(result, abort, reject, limit)
    const ended = server.events.once('handlerEnd')
    await write({ typ: 'request', rid: result })
    expect(await response()).toMatchObject({ typ: 'result', rid: result })
    await ended
    const running = server.events.once('handlerStart')
    await write({ typ: 'request', rid: abort })
    await running
    await write({ typ: 'request', rid: limit })
    expect(await response()).toMatchObject({
      code: 'EK07',
      data: { reason: 'HANDLER_LIMIT' },
      rid: limit,
    })
    await write({ typ: 'request', rid: reject })
    expect(await response()).toMatchObject({ typ: 'error', rid: reject })
    const stopped = server.events.once('handlerEnd')
    await write({ typ: 'abort', rid: abort })
    expect(await response()).toMatchObject({ typ: 'error', rid: abort })
    await stopped
  }
  clear()
  for (const rid of ids) {
    const failure = server.events.once('handlerError')
    await write({ typ: 'abort', rid })
    expect(await failure).toMatchObject({
      error: { code: 'EK04', data: { reason: 'ACCESS_DENIED' } },
      payload: { rid },
    })
  }
})

test('only the opener can send', async () => {
  const { write, started, response, server, abort } = await setup()
  await write({ typ: 'channel' })
  await started
  const failure = server.events.once('handlerError')
  await write({ typ: 'send', other: true, val: 'intruder' })
  expect((await failure).error).toMatchObject({
    code: 'EK04',
    data: { reason: 'ACCESS_DENIED' },
    message: 'Send issuer does not match channel owner',
  })
  await abort()
  expect(await response()).toMatchObject({ code: 'EK10' })
})

test('a failing replay cache during a send disposes the server', async () => {
  const { server, transport, write, started, checked } = await setup()
  await write({ typ: 'channel' })
  await started
  checked.mockImplementationOnce(() => {
    throw new Error('cache failed')
  })
  const removed = server.events.once('transportRemoved')
  await write({ typ: 'send', val: 'failed' })
  await transport.disposed
  await removed
  await server.dispose()
  await server.disposed
})

test.each(['send', 'abort'] as const)(
  '%s pauses reads through replay verification',
  async (typ) => {
    const { write, transport, checked, started, receive } = await setup()
    await write({ typ: 'channel' })
    await started
    const reads = vi.spyOn(transport, 'read')
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<boolean>()
    checked.mockImplementationOnce(() => {
      entered.resolve()
      return gate.promise
    })
    await write({ typ, val: 1 })
    await entered.promise
    try {
      expect(reads).not.toHaveBeenCalled()
    } finally {
      gate.resolve(true)
    }
    if (typ === 'send') {
      await write({ typ, val: 2 })
      expect(await Promise.all([receive(), receive()])).toEqual([1, 2])
    }
    await vi.waitFor(() => expect(reads).toHaveBeenCalled())
  },
)

test.each([
  ['send', 'accepted'],
  ['send', 'refused'],
  ['abort', 'refused'],
  ['send', 'invalid'],
  ['abort', 'invalid'],
] as const)('disposal during %s verification ignores a late %s result', async (typ, outcome) => {
  const { server, transport, write, checked, verify, started } = await setup()
  await write({ typ: 'channel' })
  const signal = await started
  const gate = Promise.withResolvers<boolean>()
  const entered = Promise.withResolvers<void>()
  const check = outcome === 'invalid' ? verify : checked
  check.mockImplementationOnce(() => {
    entered.resolve()
    return gate.promise
  })
  await write({ typ, val: 1 })
  await entered.promise
  try {
    await server.dispose()
    expect(signal.aborted).toBe(true)
  } finally {
    gate.resolve(outcome === 'accepted')
  }
  const writes = vi.spyOn(transport, 'write')
  const errors = vi.fn()
  server.events.on('handlerError', errors)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect.soft(errors).not.toHaveBeenCalled()
  expect(writes).not.toHaveBeenCalled()
})

test('duplicate during invocation preserves the hook signal', async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const gate = Promise.withResolvers<void>()
  const hook = vi.fn(({ signal }: { signal: AbortSignal }) => {
    entered.resolve(signal)
    return gate.promise
  })
  const { write, server } = await setup(hook)
  try {
    await write({ typ: 'request' })
    const signal = await entered.promise
    const refused = vi.fn()
    server.events.on('handlerError', refused)
    await write({ typ: 'request' })
    await vi.waitFor(() => expect(hook.mock.calls.length + refused.mock.calls.length).toBe(2))
    expect(hook).toHaveBeenCalledTimes(1)
    expect(refused.mock.calls[0]?.[0].error.code).toBe('EK02')
    await write({ typ: 'abort' })
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
  } finally {
    gate.resolve()
  }
})

test('a bad signature cannot answer a live request', async () => {
  const { write, client, started, server, abort, response, sender } = await setup()
  await write({ typ: 'request' })
  await started
  const bad = await sender.signToken({
    payload: {
      typ: 'request',
      rid: 'call',
      prc: 'request',
      iat: Math.floor(Date.now() / 1000),
      jti: crypto.randomUUID(),
    },
  })
  const refused = server.events.once('handlerError')
  await client.write({ ...bad, signature: 'A'.repeat(86) } as AnyClientMessageOf<Protocol>)
  expect((await refused).error.code).toBe('EK04')
  await abort()
  expect(await response()).toMatchObject({ code: 'EK10' })
})

test('an expired opening cannot answer a live request', async () => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const { write, server, transport, response } = await setup(() => {
    entered.resolve()
    return gate.promise
  })
  const writes = vi.spyOn(transport, 'write')
  try {
    await write({ typ: 'request', rid: 'result' })
    await entered.promise
    const refused = server.events.once('handlerError')
    await write({ typ: 'request', rid: 'result', exp: Math.floor(Date.now() / 1000) - 60 })
    expect(await refused).toMatchObject({
      category: 'auth',
      messageType: 'request',
      error: { code: 'EK03', data: { reason: 'TOKEN_EXPIRED' } },
    })
    expect(writes).not.toHaveBeenCalled()
  } finally {
    gate.resolve()
  }
  expect(await response()).toMatchObject({ typ: 'result', rid: 'result', val: 'ok' })
  expect(writes).toHaveBeenCalledTimes(1)
})
