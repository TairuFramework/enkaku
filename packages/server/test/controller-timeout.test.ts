import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'
import { createResourceLimiter } from '../src/limits.js'

describe('Controller timeout cleanup', () => {
  test('ResourceLimiter detects expired controllers after real delay', async () => {
    const limiter = createResourceLimiter({ controllerTimeoutMs: 50 })
    limiter.addController('r1')

    await new Promise((resolve) => setTimeout(resolve, 100))

    const expired = limiter.getExpiredControllers()
    expect(expired).toEqual(['r1'])
  })

  test('Server cleanup interval removes expired controllers', async () => {
    const protocol = {
      slow: {
        type: 'request',
        result: { type: 'string' },
      },
    } as const satisfies ProtocolDefinition
    type Protocol = typeof protocol

    let handlerAbortSignal: AbortSignal | null = null
    const handlerResolve: Array<(value: string) => void> = []
    const handler = vi.fn((ctx) => {
      handlerAbortSignal = ctx.signal
      return new Promise<string>((resolve) => {
        handlerResolve.push(resolve)
        ctx.signal.addEventListener('abort', () => resolve('aborted'))
      })
    })
    const handlers = { slow: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const timeoutHandler = vi.fn()
    const server = serve<Protocol>({
      requireAuth: false,
      handlers,
      transport: transports.server,
      limits: { controllerTimeoutMs: 50 },
    })
    server.events.on('handlerTimeout', timeoutHandler)

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          prc: 'slow',
          rid: 'r1',
        },
      }) as AnyClientMessageOf<Protocol>,
    )

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handler).toHaveBeenCalled()

    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(timeoutHandler).toHaveBeenCalledWith({ rid: 'r1' })
    expect((handlerAbortSignal as AbortSignal | null)?.aborted).toBe(true)

    await server.dispose()
    await transports.dispose()
  })
})

test('late completion cannot remove the next controller', async () => {
  type P = { slow: { type: 'request'; result: { type: 'string' } } }
  const transports = new DirectTransports<AnyServerMessageOf<P>, AnyClientMessageOf<P>>()
  const first = Promise.withResolvers<string>()
  const second = Promise.withResolvers<string>()
  let count = 0
  const server = serve<P>({
    transport: transports.server,
    requireAuth: false,
    handlers: { slow: () => (++count === 1 ? first.promise : second.promise) },
    limits: { controllerTimeoutMs: 250, maxControllers: 1, maxConcurrentHandlers: 1 },
  })
  const write = () =>
    transports.client.write(
      createUnsignedToken({
        payload: { typ: 'request', prc: 'slow', rid: 'r' },
      }) as AnyClientMessageOf<P>,
    )
  try {
    await write()
    expect((await transports.client.read()).value?.payload).toMatchObject({
      code: 'EK09',
      data: { reason: 'HANDLER_TIMEOUT' },
    })
    const start = server.events.once('handlerStart')
    await write()
    await start
    const ended = server.events.once('handlerEnd')
    first.resolve('old')
    await ended
    await transports.client.write(
      createUnsignedToken({
        payload: { typ: 'abort', rid: 'r', rsn: 'cancel' },
      }) as AnyClientMessageOf<P>,
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    second.resolve('new')
    expect((await transports.client.read()).value?.payload).toMatchObject({ code: 'EK10' })
  } finally {
    first.resolve('old')
    second.resolve('new')
    await server.dispose()
    await transports.dispose()
  }
})

test('holds the raw opening through the timeout write and releases once', async () => {
  type P = { slow: { type: 'request'; result: { type: 'string' } } }
  const transports = new DirectTransports<AnyServerMessageOf<P>, AnyClientMessageOf<P>>()
  const gate = Promise.withResolvers<string>()
  const flushed = Promise.withResolvers<void>()
  const release = vi.fn()
  const holdMessage = vi.fn(() => release)
  const transport = Object.assign(transports.server, { holdMessage })
  const send = transport.write.bind(transport)
  vi.spyOn(transport, 'write').mockImplementation(async (message) => {
    await send(message)
    await flushed.promise
  })
  const server = serve<P>({
    transport,
    requireAuth: false,
    handlers: { slow: () => gate.promise },
    limits: { controllerTimeoutMs: 20 },
  })
  const raw = createUnsignedToken({
    payload: { typ: 'request', prc: 'slow', rid: 'r' },
  }) as AnyClientMessageOf<P>
  try {
    await transports.client.write(raw)
    expect((await transports.client.read()).value?.payload).toMatchObject({
      code: 'EK09',
      data: { reason: 'HANDLER_TIMEOUT' },
    })
    expect(holdMessage).toHaveBeenCalledExactlyOnceWith(raw)
    expect(release).not.toHaveBeenCalled()
    flushed.resolve()
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
    const ended = server.events.once('handlerEnd')
    gate.resolve('old')
    await ended
    expect(transport.write).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
  } finally {
    flushed.resolve()
    gate.resolve('old')
    await server.dispose()
    await transports.dispose()
  }
})

test('a stalled final reply gives its place back on timeout', async () => {
  type P = { quick: { type: 'request'; result: { type: 'string' } } }
  const transports = new DirectTransports<AnyServerMessageOf<P>, AnyClientMessageOf<P>>()
  const flushed = Promise.withResolvers<void>()
  const send = transports.server.write.bind(transports.server)
  vi.spyOn(transports.server, 'write').mockImplementationOnce(async (message) => {
    await flushed.promise
    await send(message)
  })
  const server = serve<P>({
    transport: transports.server,
    requireAuth: false,
    handlers: { quick: () => 'done' },
    limits: { controllerTimeoutMs: 100, maxControllers: 1, maxConcurrentHandlers: 1 },
  })
  const write = (rid: string) =>
    transports.client.write(
      createUnsignedToken({
        payload: { typ: 'request', prc: 'quick', rid },
      }) as AnyClientMessageOf<P>,
    )
  try {
    const expired = server.events.once('handlerTimeout')
    await write('stalled')
    expect(await expired).toMatchObject({ rid: 'stalled' })
    await write('next')
    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'next',
      val: 'done',
    })
    flushed.resolve()
    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'stalled',
      val: 'done',
    })
  } finally {
    flushed.resolve()
    await server.dispose()
    await transports.dispose()
  }
})
