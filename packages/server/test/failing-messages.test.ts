import type {
  AnyClientMessageOf,
  AnyServerMessageOf,
  ProtocolDefinition,
  ServerTransportOf,
} from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, isSignedToken, randomIdentity, type Token } from '@kokuin/token'
import { getLogger } from '@sozai/log'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'

import {
  Server,
  type ServerAccessOptions,
  type ServerEvents,
  type ServerParams,
} from '../src/index.js'

const protocol = {
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const readFailure = new Error('read')

const rejections: Array<unknown> = []
const onRejection = (reason: unknown) => {
  rejections.push(reason)
}

beforeEach(() => {
  rejections.length = 0
  process.on('unhandledRejection', onRejection)
})

afterEach(() => {
  process.off('unhandledRejection', onRejection)
})

type SetupParams = Pick<
  ServerParams<Protocol>,
  'handlers' | 'limits' | 'onInvocation' | 'redactProcedures' | 'replay' | 'signReply'
> & {
  access: ServerAccessOptions
  hold: (message: unknown) => (() => void) | undefined
  prepare: (transport: ServerTransportOf<Protocol>) => void
}

function setup({
  access = { requireAuth: false },
  hold,
  prepare,
  ...params
}: Partial<SetupParams> = {}) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  if (hold != null) transports.server.holdMessage = hold
  prepare?.(transports.server)
  const logger = getLogger(['test', 'server'])
  const debug = vi.spyOn(logger, 'debug')
  const warn = vi.spyOn(logger, 'warn')
  const server = new Server<Protocol>({
    handlers: { echo: ({ param }) => param },
    logger,
    ...access,
    ...params,
  })
  const handled = server.handle(transports.server, { logger })
  onTestFinished(async () => {
    debug.mockRestore()
    warn.mockRestore()
    await server.dispose()
    await transports.dispose()
  })
  async function write(message: unknown) {
    await transports.client.write(message as AnyClientMessageOf<Protocol>)
  }
  async function request(rid: string) {
    await write(createUnsignedToken({ payload: { typ: 'request', rid, prc: 'echo', prm: rid } }))
    return (await transports.client.read()).value?.payload
  }
  return { debug, handled, request, server, transports, warn, write }
}

async function settleRejections() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('keeps serving after a message without a payload', async () => {
  const { request, server, warn, write } = setup()
  const invalid = vi.fn()
  server.events.on('invalidMessage', invalid)
  await write({})
  await settleRejections()

  expect(rejections).toEqual([])
  expect(invalid).toHaveBeenCalledWith(
    expect.objectContaining({ error: expect.objectContaining({ reason: 'INVALID_MESSAGE' }) }),
  )
  expect(warn).toHaveBeenCalledWith('failed to handle client message', {
    cause: expect.any(TypeError),
  })
  await expect(request('next')).resolves.toMatchObject({ typ: 'result', val: 'next' })
})

test('answers a request that cannot be handled and accepts its ID again', async () => {
  const { request, transports, write } = setup()
  await write({ payload: { typ: 'request', rid: 'same', prc: 'echo', prm: 'x' } })
  await settleRejections()

  expect(rejections).toEqual([])
  expect((await transports.client.read()).value?.payload).toMatchObject({
    typ: 'error',
    rid: 'same',
    code: 'EK02',
  })
  await expect(request('same')).resolves.toMatchObject({ typ: 'result', val: 'same' })
})

test('leaves the cause out of the log for a redacted procedure', async () => {
  const { warn, write } = setup({ redactProcedures: ['echo'] })
  await write({ payload: { typ: 'request', rid: 'same', prc: 'echo', prm: 'x' } })
  await settleRejections()

  expect(warn).toHaveBeenCalledWith('failed to handle client message: {name}', {
    name: 'TypeError',
  })
})

test.each(['handlerStart', 'handlerEnd'] satisfies Array<keyof ServerEvents>)(
  'logs a failing %s listener and answers the call',
  async (name) => {
    const { request, server, warn } = setup()
    const error = new Error('listener')
    server.events.on(name, () => {
      throw error
    })
    await expect(request('one')).resolves.toMatchObject({ typ: 'result', val: 'one' })
    await settleRejections()

    expect(rejections).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.any(String), { event: name, cause: error })
  },
)

test('settles handling when a transportRemoved listener fails', async () => {
  const { handled, request, server, transports, warn } = setup()
  const error = new Error('listener')
  server.events.on('transportRemoved', () => {
    throw error
  })
  await request('one')
  await transports.client.dispose()
  await handled
  await settleRejections()

  expect(rejections).toEqual([])
  expect(server.activeTransportsCount).toBe(0)
  expect(warn).toHaveBeenCalledWith(expect.any(String), {
    event: 'transportRemoved',
    cause: error,
  })
})

test('aborts running handlers and closes the transport when a disposing listener throws', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const { handled, server, transports, warn, write } = setup({
    handlers: {
      echo: async ({ signal }) => {
        started.resolve(signal)
        await new Promise((resolve) => signal.addEventListener('abort', resolve))
        return 'stopped'
      },
    },
  })
  const cause = new Error('listener')
  server.events.on('disposing', () => {
    throw cause
  })
  const disposed = vi.fn()
  server.events.on('disposed', disposed)
  await write(createUnsignedToken({ payload: { typ: 'request', rid: 'a', prc: 'echo', prm: 'a' } }))
  const signal = await started.promise
  await server.dispose()

  expect(signal.aborted).toBe(true)
  expect(transports.server.signal.aborted).toBe(true)
  expect(disposed).toHaveBeenCalled()
  await handled
  expect(warn).toHaveBeenCalledWith('listener for {event} failed', {
    event: 'disposing',
    cause,
  })
})

test.each([
  ['progress', 'progress'],
  ['x'.repeat(1000), 'x'.repeat(128)],
  [undefined, 'undefined'],
])('logs a message with an unknown type and keeps serving', async (typ, name) => {
  const { debug, request, write } = setup()
  await write({ payload: { typ, rid: 'odd' } })

  await expect(request('next')).resolves.toMatchObject({ rid: 'next', typ: 'result' })
  expect(debug).toHaveBeenCalledWith('received message with unknown type {name}', { name })
})

test('runs a repeated request once while its reply is being written', async () => {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  let runs = 0
  const server = new Server<Protocol>({
    handlers: { echo: async () => `run ${++runs}` },
    requireAuth: false,
  })
  onTestFinished(async () => {
    await server.dispose()
    await transports.dispose()
  })
  const errors = vi.fn()
  server.events.on('handlerError', errors)
  const gate = Promise.withResolvers<void>()
  const write = transports.server.write.bind(transports.server)
  vi.spyOn(transports.server, 'write').mockImplementationOnce(async (message) => {
    await gate.promise
    await write(message)
  })
  const message = createUnsignedToken({
    payload: { typ: 'request', rid: 'same', prc: 'echo', prm: 'x' },
  }) as unknown as AnyClientMessageOf<Protocol>
  const written = [transports.client.write(message), transports.client.write(message)]
  void server.handle(transports.server)
  await Promise.all(written)
  await settleRejections()
  gate.resolve()

  expect((await transports.client.read()).value?.payload).toMatchObject({ val: 'run 1' })
  await settleRejections()
  expect(runs).toBe(1)
  expect(errors.mock.calls.map(([{ error }]) => error.reason)).toEqual(['INVALID_MESSAGE'])
})

test('releases the handler slot once when a handler cannot be started', async () => {
  const gate = Promise.withResolvers<string>()
  const { request, server, transports, write } = setup({
    handlers: { echo: ({ param }) => (param === 'wait' ? gate.promise : param) },
    limits: { maxConcurrentHandlers: 2 },
  })
  const limited = vi.fn()
  server.events.on('handlerError', limited)
  const payload = { typ: 'request', prc: 'echo', prm: 'wait' }
  await write(createUnsignedToken({ payload: { ...payload, rid: 'waiting' } }))
  await write(createUnsignedToken({ payload: { ...payload, rid: 'bad', prc: { toString: 0 } } }))
  expect((await transports.client.read()).value?.payload).toMatchObject({
    rid: 'bad',
    code: 'EK02',
  })
  await expect(request('next')).resolves.toMatchObject({ typ: 'result', val: 'next' })

  await write(createUnsignedToken({ payload: { ...payload, rid: 'second' } }))
  await expect(request('third')).resolves.toMatchObject({ rid: 'third', code: 'EK07' })
  gate.resolve('done')
})

test('forgets the controller of a handler that cannot be started', async () => {
  const { request, transports, write } = setup({ limits: { maxControllers: 1 } })
  const payload = { typ: 'request', rid: 'bad', prc: { toString: 0 }, prm: 'x' }
  await write(createUnsignedToken({ payload }))
  expect((await transports.client.read()).value?.payload).toMatchObject({ rid: 'bad' })
  await expect(request('next')).resolves.toMatchObject({ typ: 'result', val: 'next' })
})

test.each(['authentication', 'invocation hook'])(
  'answers and reports a request that fails while it is opened: %s',
  async (kind) => {
    const identity = randomIdentity()
    const release = vi.fn()
    const { request, server, transports, warn, write } = setup({
      hold: () => release,
      ...(kind === 'authentication'
        ? { access: { identity, accessRules: { '*': { allow: true } } } }
        : { onInvocation: async () => {} }),
    })
    const invalid = vi.fn()
    server.events.on('invalidMessage', invalid)
    const payload = { typ: 'request', rid: 'one', prc: { toString: 0 }, prm: 'x' }
    await write(kind === 'authentication' ? { payload } : createUnsignedToken({ payload }))
    await settleRejections()

    expect(rejections).toEqual([])
    expect(invalid).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('failed to handle client message', {
      cause: expect.any(TypeError),
    })
    expect((await transports.client.read()).value?.payload).toMatchObject({
      typ: 'error',
      rid: 'one',
      code: 'EK02',
    })
    await settleRejections()
    expect(release).toHaveBeenCalledTimes(1)
    await expect(request('two')).resolves.toMatchObject({ rid: 'two' })
  },
)

test('logs only the name of a failing listener when procedures are redacted', async () => {
  const { request, server, warn } = setup({
    handlers: {
      echo: ({ param }) => {
        throw new Error(`failed for ${param}`)
      },
    },
    redactProcedures: ['echo'],
  })
  server.events.on('handlerError', ({ error }) => {
    throw error
  })
  await expect(request('parameter')).resolves.toMatchObject({ typ: 'error', code: 'EK01' })
  await settleRejections()

  expect(warn).toHaveBeenCalledWith('listener for {event} failed: {name}', {
    event: 'handlerError',
    name: 'Error',
  })
  const logged = (warn.mock.calls as Array<Array<unknown>>).flatMap(([, properties]) => {
    return Object.values(properties ?? {})
  })
  expect(logged.filter((value) => typeof value === 'object')).toEqual([])
})

test('answers a request whose message cannot be held and reads the next one', async () => {
  const cause = new Error('hold')
  const hold = vi.fn((): (() => void) | undefined => () => {})
  hold.mockImplementationOnce(() => {
    throw cause
  })
  const { request, warn } = setup({ hold })
  await expect(request('one')).resolves.toMatchObject({ typ: 'error', rid: 'one', code: 'EK02' })
  await expect(request('two')).resolves.toMatchObject({ typ: 'result', val: 'two' })
  expect(rejections).toEqual([])
  expect(warn).toHaveBeenCalledWith('failed to handle client message', { cause })
})

test('logs a failing release callback and reads the next message', async () => {
  const cause = new Error('release')
  const release = vi.fn(() => {
    throw cause
  })
  const { request, server, warn } = setup({ hold: () => release })
  const ended = vi.fn()
  const failed = vi.fn()
  server.events.on('handlerEnd', ended)
  server.events.on('handlerError', failed)
  await expect(request('one')).resolves.toMatchObject({ typ: 'result', val: 'one' })
  await expect(request('two')).resolves.toMatchObject({ typ: 'result', val: 'two' })
  await settleRejections()

  expect(rejections).toEqual([])
  expect(release).toHaveBeenCalledTimes(2)
  expect(ended).toHaveBeenCalledTimes(2)
  expect(failed).not.toHaveBeenCalled()
  expect(warn).toHaveBeenCalledWith('failed to release message', { cause })
})

test('reports an event that fails while it is opened', async () => {
  const { request, server, warn, write } = setup({ onInvocation: async () => {} })
  const invalid = vi.fn()
  server.events.on('invalidMessage', invalid)
  await write(createUnsignedToken({ payload: { typ: 'event', prc: { toString: 0 } } }))
  await settleRejections()

  expect(rejections).toEqual([])
  expect(invalid).toHaveBeenCalledTimes(1)
  expect(warn).toHaveBeenCalledWith('failed to handle client message', {
    cause: expect.any(TypeError),
  })
  await expect(request('next')).resolves.toMatchObject({ typ: 'result', val: 'next' })
})

test('keeps serving after a message whose payload cannot be read', async () => {
  const { request, server, write } = setup()
  const invalid = vi.fn()
  server.events.on('invalidMessage', invalid)
  const cause = new Error('payload')
  const message = {
    get payload() {
      throw cause
    },
  }
  await write(message)
  await settleRejections()

  expect(rejections).toEqual([])
  expect(invalid).toHaveBeenCalledTimes(1)
  expect(invalid.mock.calls[0]?.[0].error.cause).toBe(cause)
  expect(invalid.mock.calls[0]?.[0].message).toBe(message)
  await expect(request('next')).resolves.toMatchObject({ typ: 'result', val: 'next' })
})

test.each([
  ['a request', { typ: 'request', rid: 'a', prc: 'echo', prm: 'x' }, 1],
  ['an event', { typ: 'event', prc: 'echo' }, 1],
  ['a send', { typ: 'send', rid: 'a', prc: 'echo', val: 'x' }, 2],
  ['an abort', { typ: 'abort', rid: 'a' }, 2],
  ['an oversized event', { typ: 'event', prc: 'echo', data: 'x'.repeat(500) }, 2],
  ['an oversized request', { typ: 'request', rid: 'a', prc: 'echo', prm: 'x'.repeat(500) }, 2],
  ['an oversized abort', { typ: 'abort', rid: 'a', rsn: 'x'.repeat(500) }, 2],
])('reads on without an added step after %s', async (_name, payload, expected) => {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const server = new Server<Protocol>({
    handlers: { echo: ({ param }) => param },
    limits: { maxMessageSize: 200 },
    requireAuth: false,
  })
  onTestFinished(async () => {
    await server.dispose()
    await transports.dispose()
  })
  const received = Promise.withResolvers<Awaited<ReturnType<typeof transports.server.read>>>()
  const read = vi
    .spyOn(transports.server, 'read')
    .mockReturnValueOnce(received.promise)
    .mockReturnValue(new Promise(() => {}))
  void server.handle(transports.server)
  received.resolve({
    done: false,
    value: createUnsignedToken({ payload }) as unknown as AnyClientMessageOf<Protocol>,
  })
  let steps = 0
  while (read.mock.calls.length < 2 && steps < 50) {
    await Promise.resolve()
    steps++
  }
  expect(steps).toBe(expected)
})

type FailingEvent = 'disposing' | 'disposed'

test.each([
  ['disposing', false],
  ['disposing', true],
  ['disposed', false],
  ['disposed', true],
] satisfies Array<[FailingEvent, boolean]>)(
  'logs a failing %s listener and finishes disposal, redacted: %s',
  async (event, redacted) => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => log.mockRestore())
    const { server, warn } = setup(redacted ? { redactProcedures: ['echo'] } : {})
    const cause = new Error('listener')
    server.events.on(event, async () => {
      throw cause
    })
    await server.dispose()

    expect(log).not.toHaveBeenCalled()
    if (redacted) {
      expect(warn).toHaveBeenCalledWith('listener for {event} failed: {name}', {
        event,
        name: 'Error',
      })
    } else {
      expect(warn).toHaveBeenCalledWith('listener for {event} failed', { event, cause })
    }
  },
)

test.each([false, true])('logs a failed read, redacted: %s', async (redacted) => {
  const { handled, server, transports, warn } = setup({
    redactProcedures: redacted ? ['echo'] : undefined,
    prepare: (transport) => {
      vi.spyOn(transport, 'read').mockRejectedValue(readFailure)
    },
  })
  await handled

  expect(server.activeTransportsCount).toBe(0)
  expect(transports.server.signal.aborted).toBe(true)
  if (redacted) {
    expect(warn).toHaveBeenCalledWith('failed to read from transport: {name}', { name: 'Error' })
  } else {
    expect(warn).toHaveBeenCalledWith('failed to read from transport', { cause: readFailure })
  }
})

test.each([false, true])('logs a failing release callback, redacted: %s', async (redacted) => {
  const cause = new Error('release')
  const { request, warn } = setup({
    hold: () => () => {
      throw cause
    },
    redactProcedures: redacted ? ['echo'] : undefined,
  })
  await request('one')
  await settleRejections()

  if (redacted) {
    expect(warn).toHaveBeenCalledWith('failed to release message: {name}', { name: 'Error' })
  } else {
    expect(warn).toHaveBeenCalledWith('failed to release message', { cause })
  }
})

test.each([
  ['request', false],
  ['request', true],
  ['abort', false],
  ['abort', true],
])('logs a failing replay cache for a %s, redacted: %s', async (typ, redacted) => {
  const identity = randomIdentity()
  const caller = randomIdentity()
  const cause = new Error('cache')
  let failing = typ === 'request'
  const { handled, warn, write } = setup({
    access: { identity, accessRules: { '*': { allow: true } } },
    handlers: {
      echo: async ({ signal }) => {
        await new Promise((resolve) => signal.addEventListener('abort', resolve))
        return 'stopped'
      },
    },
    redactProcedures: redacted ? ['echo'] : undefined,
    replay: {
      cache: {
        checkAndRecord: () => {
          if (failing) throw cause
          failing = true
          return true
        },
      },
    },
  })
  const claims = { rid: 'one', aud: identity.id, exp: Math.floor(Date.now() / 1000) + 60 }
  await write(
    await caller.signToken({ payload: { ...claims, typ: 'request', prc: 'echo', prm: 'x' } }),
  )
  if (typ === 'abort') await write(await caller.signToken({ payload: { ...claims, typ } }))
  await handled

  if (redacted) {
    expect(warn).toHaveBeenCalledWith('replay cache check failed: {name}', { name: 'Error' })
  } else {
    expect(warn).toHaveBeenCalledWith('replay cache check failed', { cause })
  }
})

test.each([
  ['a redacted procedure', { live: 'plain', procedure: 'secret', redacted: true }],
  ['an unknown procedure', { live: 'plain', procedure: 'other', redacted: true }],
  ['another procedure', { live: 'secret', procedure: 'plain', redacted: false }],
])(
  'logs a message that cannot be held by its own procedure: %s',
  async (_name, { live, procedure, redacted }) => {
    const gate = Promise.withResolvers<string>()
    const cause = new Error('hold')
    const hold = vi.fn((): (() => void) | undefined => () => {})
    const { warn, write } = setup({
      handlers: { plain: () => gate.promise, secret: () => gate.promise } as never,
      hold,
      redactProcedures: ['secret'],
    })
    const payload = { typ: 'request', rid: 'same', prm: 'x' }
    await write(createUnsignedToken({ payload: { ...payload, prc: live } }))
    await settleRejections()
    hold.mockImplementationOnce(() => {
      throw cause
    })
    await write(createUnsignedToken({ payload: { ...payload, prc: procedure } }))
    await settleRejections()

    if (redacted) {
      expect(warn).toHaveBeenCalledWith('failed to handle client message: {name}', {
        name: 'Error',
      })
    } else {
      expect(warn).toHaveBeenCalledWith('failed to handle client message', { cause })
    }
    gate.resolve('done')
  },
)

function setupFailingLookup(params: Partial<SetupParams> = {}) {
  const identity = randomIdentity()
  const caller = randomIdentity()
  const invoked: Array<string | undefined> = []
  let failing = false
  const fixture = setup({
    access: { identity, accessRules: { '*': { allow: true } } },
    handlers: {
      get echo() {
        if (failing) {
          failing = false
          throw new Error('lookup')
        }
        return ({ param }: { param: string }) => param
      },
    },
    onInvocation: async ({ message }) => {
      const { jti } = message.payload as { jti?: string }
      invoked.push(jti)
      failing = jti === 'bad'
    },
    signReply: true,
    ...params,
  })
  async function send(jti: string, rid = jti) {
    const payload = {
      typ: 'request',
      rid,
      prc: 'echo',
      prm: jti,
      aud: identity.id,
      jti,
      exp: Math.floor(Date.now() / 1000) + 60,
    }
    await fixture.write(await caller.signToken({ payload }))
  }
  async function read() {
    return (await fixture.transports.client.read()).value
  }
  function holdSigning() {
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const sign = identity.signToken.bind(identity)
    vi.spyOn(identity, 'signToken').mockImplementationOnce((async (
      ...args: Parameters<typeof sign>
    ) => {
      started.resolve()
      await gate.promise
      return await sign(...args)
    }) as typeof identity.signToken)
    return { release: gate.resolve, started: started.promise }
  }
  return { ...fixture, holdSigning, identity, invoked, read, send }
}

function endAfterFirstRead(transport: ServerTransportOf<Protocol>) {
  const ended = Promise.withResolvers<{ done: true; value: undefined }>()
  const read = transport.read.bind(transport)
  vi.spyOn(transport, 'read').mockImplementationOnce(read).mockReturnValue(ended.promise)
  return () => ended.resolve({ done: true, value: undefined })
}

test('signs the reply to a request that fails after authentication', async () => {
  const { read, send } = setupFailingLookup()
  await send('bad')
  const failed = await read()
  expect(failed?.payload).toMatchObject({ typ: 'error', code: 'EK02', req: 'bad' })
  expect(isSignedToken(failed as unknown as Token)).toBe(true)
  await send('next')
  const next = await read()
  expect(next?.payload).toMatchObject({ typ: 'result', req: 'next' })
  expect(isSignedToken(next as unknown as Token)).toBe(true)
})

test('sends a signed error reply when the input closes while it is signed', async () => {
  let end = () => {}
  const releaseMessage = vi.fn()
  const { handled, holdSigning, read, send } = setupFailingLookup({
    hold: () => releaseMessage,
    prepare: (transport) => {
      end = endAfterFirstRead(transport)
    },
  })
  const signing = holdSigning()
  await send('bad')
  await signing.started
  end()
  await settleRejections()
  expect(releaseMessage).not.toHaveBeenCalled()

  signing.release()
  expect((await read())?.payload).toMatchObject({ typ: 'error', code: 'EK02', req: 'bad' })
  await handled
  expect(releaseMessage).toHaveBeenCalledTimes(1)
})

test('answers a failed request before a second one with the same ID runs', async () => {
  const authenticated = Promise.withResolvers<void>()
  const keys = new Set<string>()
  const { holdSigning, invoked, read, send } = setupFailingLookup({
    replay: {
      cache: {
        checkAndRecord: (key) => {
          keys.add(key)
          if (keys.size === 2) authenticated.resolve()
          return true
        },
      },
    },
  })
  const signing = holdSigning()
  await send('bad', 'same')
  await signing.started
  await send('next', 'same')
  await authenticated.promise
  await settleRejections()
  expect(invoked).toEqual(['bad'])

  signing.release()
  expect((await read())?.payload).toMatchObject({ typ: 'error', rid: 'same', req: 'bad' })
  expect((await read())?.payload).toMatchObject({ typ: 'result', rid: 'same', req: 'next' })
})

test.each(['held', 'handled'])(
  'sends the error reply to a message that cannot be %s when the input closes meanwhile',
  async (kind) => {
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let end = () => {}
    const { handled, transports, write } = setup({
      hold: () => {
        if (kind === 'held') throw new Error('hold')
        return () => {}
      },
      prepare: (transport) => {
        end = endAfterFirstRead(transport)
        const send = transport.write.bind(transport)
        vi.spyOn(transport, 'write').mockImplementationOnce(async (message) => {
          started.resolve()
          await gate.promise
          await send(message)
        })
      },
    })
    await write({ payload: { typ: 'request', rid: 'one', prc: 'echo', prm: 'x' } })
    await started.promise
    end()
    await settleRejections()
    gate.resolve()

    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'one',
      code: 'EK02',
    })
    await handled
  },
)

test.each([false, true])(
  'logs a failed disposal of a transport, redacted: %s',
  async (redacted) => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => log.mockRestore())
    const cause = new Error('dispose')
    const { server, warn } = setup({
      redactProcedures: redacted ? ['echo'] : undefined,
      prepare: (transport) => {
        vi.spyOn(transport, 'dispose').mockImplementation(() => {
          throw cause
        })
      },
    })
    await server.dispose()

    expect(log).not.toHaveBeenCalled()
    for (const message of ['failed to stop handling transport', 'failed to dispose server']) {
      if (redacted) {
        expect(warn).toHaveBeenCalledWith(`${message}: {name}`, { name: 'Error' })
      } else {
        expect(warn).toHaveBeenCalledWith(message, { cause })
      }
    }
  },
)

test.each([false, true])(
  'logs a transport that cannot be handled, redacted: %s',
  async (redacted) => {
    const logger = getLogger(['test', 'server'])
    const error = vi.spyOn(logger, 'error')
    onTestFinished(() => error.mockRestore())
    const cause = new Error('events')
    const transport = {
      get events() {
        throw cause
      },
    }
    const server = new Server<Protocol>({
      handlers: { echo: ({ param }) => param },
      logger,
      redactProcedures: redacted ? ['echo'] : undefined,
      requireAuth: false,
      transports: [transport as unknown as ServerTransportOf<Protocol>],
    })
    onTestFinished(() => server.dispose())
    await settleRejections()

    if (redacted) {
      expect(error).toHaveBeenCalledWith('failed to handle transport: {name}', { name: 'Error' })
    } else {
      expect(error).toHaveBeenCalledWith('failed to handle transport', { cause })
    }
  },
)
