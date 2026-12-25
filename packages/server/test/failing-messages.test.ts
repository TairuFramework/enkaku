import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, randomIdentity } from '@kokuin/token'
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
  'handlers' | 'limits' | 'onInvocation' | 'redactProcedures'
> & {
  access: ServerAccessOptions
  hold: (message: unknown) => (() => void) | undefined
}

function setup({ access = { requireAuth: false }, hold, ...params }: Partial<SetupParams> = {}) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  if (hold != null) transports.server.holdMessage = hold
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

test.each(['authentication', 'invocation hook'])(
  'answers and reports a request that fails while it is opened: %s',
  async (kind) => {
    const identity = randomIdentity()
    const { request, server, transports, warn, write } = setup(
      kind === 'authentication'
        ? { access: { identity, accessRules: { '*': { allow: true } } } }
        : { onInvocation: async () => {} },
    )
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
