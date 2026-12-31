import { randomIdentity, verifyToken } from '@kokuin/token'
import { expect, test, vi } from 'vitest'

import { createTransportStream, type FetchFunction } from '../src/index.js'

test('signed HTTP request carries its payload once and verifies after decoding', async () => {
  const token = await randomIdentity().signToken({
    payload: { typ: 'request' as const, prc: 'echo', rid: 'r', prm: 'x'.repeat(64 * 1024) },
  })
  let body = ''
  const stream = createTransportStream({
    url: 'http://localhost',
    fetch: async (_url, init) => {
      body = String(init?.body)
      return new Response(null, { status: 204 })
    },
  })
  await stream.send(token)
  expect(new TextEncoder().encode(body).byteLength).toBeLessThan(
    JSON.stringify(token.payload).length * 1.5,
  )
  expect(typeof JSON.parse(body)).toBe('string')
  expect(body).not.toContain('"data":')
  await expect(
    verifyToken({ token: JSON.parse(body), keyPurpose: 'write' }),
  ).resolves.toHaveProperty('payload', token.payload)
  await stream.writable.getWriter().close()
})

test('decodes signed JSON replies before exposing them to the client', async () => {
  const { stringifyToken } = await import('@kokuin/token')
  const token = await randomIdentity().signToken({
    payload: { typ: 'result', rid: 'r', val: 'reply' },
  })
  const stream = createTransportStream({
    url: 'http://localhost',
    fetch: async () =>
      new Response(JSON.stringify(stringifyToken(token)), {
        headers: { 'content-type': 'application/json' },
      }),
  })
  const reader = stream.readable.getReader()
  await stream.send({
    header: { typ: 'JWT', alg: 'none' },
    payload: { typ: 'request', prc: 'echo', rid: 'r', prm: null },
  })
  try {
    const { value } = await reader.read()
    if (value == null) throw new Error('Missing reply')
    await expect(verifyToken({ token: value, keyPurpose: 'write' })).resolves.toHaveProperty(
      'data',
      token.data,
    )
  } finally {
    reader.releaseLock()
    await stream.writable.getWriter().close()
  }
})

test('decodes compact signed SSE frames before exposing them to the client', async () => {
  const { stringifyToken } = await import('@kokuin/token')
  const token = await randomIdentity().signToken({
    payload: { typ: 'receive', rid: 'r', val: 'streamed' },
  })
  let source: ReadableStreamDefaultController<Uint8Array> | undefined
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller
    },
  })
  const stream = createTransportStream({
    url: 'http://localhost',
    fetch: async () =>
      new Response(body, {
        headers: { 'content-type': 'text/event-stream', 'enkaku-session-id': 'session' },
      }),
  })
  const reader = stream.readable.getReader()
  await stream.send({
    header: { typ: 'JWT', alg: 'none' },
    payload: { typ: 'stream', prc: 'echo', rid: 'r', prm: null },
  })
  try {
    source?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(stringifyToken(token))}\n\n`))
    const { value } = await reader.read()
    if (value == null) throw new Error('Missing frame')
    await expect(verifyToken({ token: value, keyPurpose: 'write' })).resolves.toHaveProperty(
      'data',
      token.data,
    )
  } finally {
    reader.releaseLock()
    await stream.writable.getWriter().close()
    source?.close()
  }
})

test('malformed compact JSON reply fails only its own call', async () => {
  const stream = createTransportStream({
    url: 'http://localhost',
    fetch: async () =>
      new Response(JSON.stringify('a.b.c'), {
        headers: { 'content-type': 'application/json' },
      }),
  })
  const reader = stream.readable.getReader()
  const failed = expect(reader.read()).resolves.toMatchObject({
    done: false,
    value: {
      payload: {
        typ: 'error',
        rid: 'r',
        code: 'EK09',
        data: { reason: 'HTTP_RESPONSE_UNREADABLE', status: 200 },
      },
    },
  })
  await stream.send({
    header: { typ: 'JWT', alg: 'none' },
    payload: { typ: 'request', prc: 'echo', rid: 'r', prm: null },
  })
  await failed
  await stream.writable.getWriter().close()
})

test('malformed SSE frames cancel the reader and let the next stream reconnect', async () => {
  const cancel = vi.fn()
  let source: ReadableStreamDefaultController<Uint8Array> | undefined
  let nextSource: ReadableStreamDefaultController<Uint8Array> | undefined
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller
    },
    cancel,
  })
  const nextBody = new ReadableStream<Uint8Array>({
    start(controller) {
      nextSource = controller
    },
  })
  const fetch = vi
    .fn<FetchFunction>()
    .mockResolvedValueOnce(
      new Response(body, {
        headers: { 'content-type': 'text/event-stream', 'enkaku-session-id': 'first' },
      }),
    )
    .mockResolvedValueOnce(
      new Response(nextBody, {
        headers: { 'content-type': 'text/event-stream', 'enkaku-session-id': 'second' },
      }),
    )
  const stream = createTransportStream({ url: 'http://localhost', fetch })
  const reader = stream.readable.getReader()
  const message = {
    header: { typ: 'JWT', alg: 'none' },
    payload: { typ: 'stream', prc: 'echo', rid: 'first', prm: null },
  } as const
  try {
    await stream.send(message)
    const rejected = expect(reader.read()).rejects.toMatchObject({
      code: 'EK09',
      data: { reason: 'HTTP_RESPONSE_UNREADABLE' },
      message: 'Failed to parse response',
      cause: expect.any(Error),
    })
    source?.enqueue(new TextEncoder().encode('data: "a.b.c"\n\n'))
    await rejected
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    await stream.send({ ...message, payload: { ...message.payload, rid: 'second' } })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenLastCalledWith(
      'http://localhost',
      expect.objectContaining({
        headers: expect.objectContaining({ accept: 'text/event-stream' }),
      }),
    )
  } finally {
    reader.releaseLock()
    await stream.writable.getWriter().close()
    if (cancel.mock.calls.length === 0) source?.close()
    nextSource?.close()
  }
})
