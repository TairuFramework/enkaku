import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { getLogger } from '@sozai/log'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'

import { Server, type ServerEvents, type ServerParams } from '../src/index.js'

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

type SetupParams = Pick<ServerParams<Protocol>, 'handlers' | 'redactProcedures'>

function setup(params: Partial<SetupParams> = {}) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const logger = getLogger(['test', 'server'])
  const debug = vi.spyOn(logger, 'debug')
  const warn = vi.spyOn(logger, 'warn')
  const server = new Server<Protocol>({
    handlers: { echo: ({ param }) => param },
    logger,
    requireAuth: false,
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
    expect(warn).toHaveBeenCalledWith(expect.any(String), { name, error })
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
  expect(warn).toHaveBeenCalledWith(expect.any(String), { name: 'transportRemoved', error })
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
  expect(warn).toHaveBeenCalledWith('disposing listener failed', { cause })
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
