import { promiseHooks } from 'node:v8'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import { createServerBridge, ServerTransport } from '../src/index.js'

const event = JSON.stringify({ payload: { typ: 'event', prc: 'test' } })
const bytes = new TextEncoder().encode(event)
const bridges: Array<{ dispose: () => void }> = []

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.dispose()
  vi.useRealTimers()
})

function bridge(maxBufferedBodyBytes = bytes.length) {
  const value = createServerBridge({
    maxRequestBodySize: bytes.length * 2,
    maxBufferedBodyBytes,
    requestTimeoutMs: 100,
  })
  bridges.push(value)
  return value
}

function body(params: { chunk?: Uint8Array; declared?: number; signal?: AbortSignal } = {}) {
  const consumed = defer<void>()
  const cancelled = vi.fn()
  let controller: ReadableStreamDefaultController<Uint8Array>
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      start(value) {
        controller = value
      },
      pull(value) {
        if (pulls++ === 0) value.enqueue(params.chunk ?? bytes)
        else consumed.resolve()
      },
      cancel: cancelled,
    },
    { highWaterMark: 0 },
  )
  const request = new Request('http://localhost/', {
    method: 'POST',
    body: stream,
    duplex: 'half',
    signal: params.signal,
    headers: params.declared == null ? {} : { 'content-length': String(params.declared) },
  } as RequestInit & { duplex: 'half' })
  return {
    request,
    consumed: consumed.promise,
    cancelled,
    close: () => controller.close(),
    enqueue: (chunk: Uint8Array) => controller.enqueue(chunk),
    fail: () => controller.error(new Error('read failed')),
  }
}

function post(value = event) {
  return new Request('http://localhost/', { method: 'POST', body: value })
}

test('many small chunks do not accumulate reactions on a pending promise', async () => {
  const chunkCount = 1024
  const server = createServerBridge({
    maxRequestBodySize: chunkCount + bytes.length,
    maxBufferedBodyBytes: chunkCount + bytes.length,
  })
  bridges.push(server)
  const consumed = defer<void>()
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let sent = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      start(value) {
        controller = value
      },
      pull(value) {
        if (sent++ < chunkCount) value.enqueue(Uint8Array.of(32))
        else consumed.resolve()
      },
    },
    { highWaterMark: 0 },
  )
  const request = new Request('http://localhost/', {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  const reactions = new WeakMap<Promise<unknown>, number>()
  let maximumReactions = 0
  const stopHook = promiseHooks.createHook({
    init(promise, parent) {
      reactions.set(promise, 0)
      if (parent == null || !reactions.has(parent)) return
      const count = (reactions.get(parent) ?? 0) + 1
      reactions.set(parent, count)
      maximumReactions = Math.max(maximumReactions, count)
    },
    settled(promise) {
      reactions.delete(promise)
    },
  })
  const pending = server.handleRequest(request)
  try {
    await consumed.promise
    expect(sent).toBe(chunkCount + 1)
    expect(maximumReactions).toBeLessThanOrEqual(2)
  } finally {
    stopHook()
    controller?.close()
    expect((await pending).status).toBe(400)
  }
})

test('concurrent chunked bodies refuse the excess immediately and release after handover', async () => {
  const server = bridge()
  const first = body()
  const pending = server.handleRequest(first.request)
  await first.consumed
  const excess = body()
  expect((await server.handleRequest(excess.request)).status).toBe(503)
  expect(excess.cancelled).toHaveBeenCalledOnce()
  first.close()
  expect((await pending).status).toBe(204)
  expect((await server.handleRequest(post())).status).toBe(204)
})

test('Content-Length does not reserve unsent bytes', async () => {
  const server = bridge()
  const empty = body({ chunk: new Uint8Array(), declared: bytes.length * 2 })
  const pending = server.handleRequest(empty.request)
  await empty.consumed
  expect((await server.handleRequest(post())).status).toBe(204)
  empty.close()
  expect((await pending).status).toBe(400)
})

test.each(['invalid JSON', 'read error', 'abort', '413', '503'] as const)(
  'releases received bytes after %s',
  async (outcome) => {
    const server = bridge(outcome === '413' ? bytes.length * 3 : bytes.length)
    const abort = new AbortController()
    const input = body({
      chunk: outcome === 'invalid JSON' ? new Uint8Array(bytes.length).fill(120) : bytes,
      signal: abort.signal,
    })
    const pending = server.handleRequest(input.request)
    await input.consumed
    if (outcome === 'read error') input.fail()
    else if (outcome === 'abort') abort.abort()
    else if (outcome === '413' || outcome === '503') {
      input.enqueue(new Uint8Array(outcome === '413' ? bytes.length + 1 : 1))
    } else input.close()
    expect((await pending).status).toBe(
      outcome === 'abort' ? 499 : outcome === '413' ? 413 : outcome === '503' ? 503 : 400,
    )
    expect((await server.handleRequest(post())).status).toBe(204)
  },
)

test('stalled body times out, cancels and releases budget', async () => {
  vi.useFakeTimers()
  const server = bridge()
  const input = body()
  const pending = server.handleRequest(input.request)
  await input.consumed
  await vi.advanceTimersByTimeAsync(100)
  expect((await pending).status).toBe(408)
  expect(input.cancelled).toHaveBeenCalledOnce()
  expect((await server.handleRequest(post())).status).toBe(204)
})

test('disposal cancels active body readers promptly', async () => {
  const server = bridge()
  const input = body()
  const pending = server.handleRequest(input.request)
  await input.consumed
  server.dispose()
  expect((await pending).status).toBe(503)
  expect(input.cancelled).toHaveBeenCalledOnce()
})

test('receiving another chunk restarts the body inactivity deadline', async () => {
  vi.useFakeTimers()
  const server = bridge()
  const input = body({ chunk: bytes.slice(0, 1) })
  const pending = server.handleRequest(input.request)
  await input.consumed
  await vi.advanceTimersByTimeAsync(75)
  input.enqueue(bytes.slice(1))
  await vi.advanceTimersByTimeAsync(75)
  input.close()
  expect((await pending).status).toBe(204)
})

test('hands over parsed requests without retaining the body budget until the reply', async () => {
  const requestBody = JSON.stringify({ payload: { typ: 'request', prc: 'test', rid: 'pending' } })
  const server = createServerBridge({ maxBufferedBodyBytes: Buffer.byteLength(requestBody) })
  bridges.push(server)
  const reader = server.stream.readable.getReader()
  const pending = server.handleRequest(post(requestBody))
  expect((await reader.read()).value).toMatchObject({ payload: { rid: 'pending' } })
  expect((await server.handleRequest(post())).status).toBe(204)
  server.dispose()
  expect((await pending).status).toBe(503)
})

test('the transport forwards the shared body budget', async () => {
  const transport = new ServerTransport({ maxBufferedBodyBytes: bytes.length - 1 })
  try {
    expect((await transport.fetch(post())).status).toBe(503)
  } finally {
    await transport.dispose()
  }
})
