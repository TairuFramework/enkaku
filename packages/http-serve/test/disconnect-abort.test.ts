import type { ProtocolDefinition } from '@enkaku/protocol'
import { type ProcedureHandlers, serve } from '@enkaku/server'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { createServerBridge, ServerTransport } from '../src/index.js'

const protocol = {
  'test/request': { type: 'request', result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

function createRequestPost(rid: string, signal: AbortSignal): Request {
  return new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ header: {}, payload: { typ: 'request', rid, prc: 'test/request' } }),
    signal,
  })
}

function createStreamPost(rid: string): Request {
  return new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payload: { typ: 'stream', rid, prc: 'test/stream' } }),
  })
}

describe('client disconnect', () => {
  test('emits requestAborted when a request client disconnects', async () => {
    const onRequestAborted = vi.fn()
    const bridge = createServerBridge({ onRequestAborted })
    const abort = new AbortController()

    const pending = bridge.handleRequest(createRequestPost('r1', abort.signal))
    await new Promise((resolve) => setTimeout(resolve, 10))

    abort.abort()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(onRequestAborted).toHaveBeenCalledWith({ rid: 'r1', reason: 'ClientDisconnected' })

    const res = await pending
    expect(res.status).toBe(499)
  })

  test('answers the request when a requestAborted listener fails', async () => {
    const rejections: Array<unknown> = []
    const onRejection = (reason: unknown) => rejections.push(reason)
    process.on('unhandledRejection', onRejection)
    onTestFinished(() => void process.off('unhandledRejection', onRejection))
    const transport = new ServerTransport<Protocol>()
    onTestFinished(() => transport.dispose())
    const error = new Error('listener')
    const listener = vi.fn(() => {
      throw error
    })
    transport.events.on('requestAborted', listener)
    const abort = new AbortController()
    const pending = transport.fetch(createRequestPost('r1', abort.signal))
    await transport.read()
    abort.abort()

    expect((await pending).status).toBe(499)
    expect(listener).toHaveBeenCalled()
    await new Promise((resolve) => setImmediate(resolve))
    expect(rejections).toEqual([])
  })

  test('a late abort of an answered request leaves a new request with the same ID alone', async () => {
    const onRequestAborted = vi.fn()
    const bridge = createServerBridge<Protocol>({ onRequestAborted })
    const reader = bridge.stream.readable.getReader()
    const writer = bridge.stream.writable.getWriter()
    const header = { typ: 'JWT', alg: 'none' } as const
    const abort = new AbortController()
    try {
      const first = bridge.handleRequest(createRequestPost('r1', abort.signal))
      await reader.read()
      await writer.write({ header, payload: { typ: 'result', rid: 'r1', val: 'first' } })
      expect((await first).status).toBe(200)

      const second = bridge.handleRequest(createRequestPost('r1', new AbortController().signal))
      await reader.read()
      abort.abort()
      await writer.write({ header, payload: { typ: 'result', rid: 'r1', val: 'second' } })

      const response = await second
      expect(response.status).toBe(200)
      expect((await response.json()).payload.val).toBe('second')
      expect(onRequestAborted).not.toHaveBeenCalled()
    } finally {
      reader.releaseLock()
      writer.releaseLock()
      bridge.dispose()
    }
  })

  test('emits requestAborted for every rid in a dropped session', async () => {
    const onRequestAborted = vi.fn()
    const bridge = createServerBridge({ maxSessionBufferBytes: 256, onRequestAborted })

    const res = await bridge.handleRequest(createStreamPost('r1'))
    expect(res.status).toBe(200)

    const writer = bridge.stream.writable.getWriter()
    const big = 'x'.repeat(200)
    for (let i = 0; i < 5; i++) {
      await writer.write({ payload: { typ: 'receive', rid: 'r1', val: big } } as never)
    }
    writer.releaseLock()

    expect(onRequestAborted).toHaveBeenCalledWith({ rid: 'r1', reason: 'SessionClosed' })
  })

  test('ServerTransport re-emits requestAborted on its events emitter', async () => {
    const transport = new ServerTransport<Protocol>()
    const listener = vi.fn()
    transport.events.on('requestAborted', listener)

    const abort = new AbortController()
    void transport.fetch(createRequestPost('r1', abort.signal))
    await new Promise((resolve) => setTimeout(resolve, 10))

    abort.abort()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(listener).toHaveBeenCalledWith({ rid: 'r1', reason: 'ClientDisconnected' })

    await transport.dispose()
  })

  test('a disconnecting HTTP client aborts the handler of a Server on a ServerTransport', async () => {
    let handlerSignal: AbortSignal | undefined
    const handlers = {
      'test/request': (ctx: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          handlerSignal = ctx.signal
          ctx.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
        }),
    } as unknown as ProcedureHandlers<Protocol>

    const transport = new ServerTransport<Protocol>()
    const server = serve<Protocol>({ handlers, requireAuth: false, transport })

    const abort = new AbortController()
    const pending = transport.fetch(createRequestPost('r1', abort.signal))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handlerSignal?.aborted).toBe(false)

    abort.abort()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(handlerSignal?.aborted).toBe(true)
    expect(handlerSignal?.reason).toBe('ClientDisconnected')
    expect((await pending).status).toBe(499)

    await server.dispose()
  })

  test('a throwing onRequestAborted does not break the disconnect path', async () => {
    const onRequestAborted = vi.fn(() => {
      throw new Error('onRequestAborted consumer callback blew up')
    })
    const bridge = createServerBridge({ onRequestAborted })

    const abort = new AbortController()
    const pending = bridge.handleRequest(createRequestPost('r1', abort.signal))
    await new Promise((resolve) => setTimeout(resolve, 10))

    const abort2 = new AbortController()
    const pending2 = bridge.handleRequest(createRequestPost('r2', abort2.signal))
    await new Promise((resolve) => setTimeout(resolve, 10))

    const uncaught: Array<Error> = []
    const onUncaughtException = (error: Error) => uncaught.push(error)
    process.once('uncaughtException', onUncaughtException)
    try {
      abort.abort()
      await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      process.removeListener('uncaughtException', onUncaughtException)
    }

    expect(onRequestAborted).toHaveBeenCalledWith({ rid: 'r1', reason: 'ClientDisconnected' })
    expect(uncaught).toHaveLength(0)

    expect((await pending).status).toBe(499)

    abort2.abort()
    expect((await pending2).status).toBe(499)
  })
})
