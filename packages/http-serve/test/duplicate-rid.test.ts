import { randomIdentity } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { createServerBridge } from '../src/index.js'

function createRequestPost(rid: string): Request {
  return new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payload: { typ: 'request', rid, prc: 'test/request' } }),
  })
}

function createStreamPost(rid: string, sessionID?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (sessionID != null) {
    headers['enkaku-session-id'] = sessionID
  }
  return new Request('http://localhost/', {
    method: 'POST',
    headers,
    body: JSON.stringify({ payload: { typ: 'stream', rid, prc: 'test/stream' } }),
  })
}

describe('duplicate request IDs', () => {
  test('a second in-flight request with the same rid gets 409', async () => {
    const bridge = createServerBridge()

    void bridge.handleRequest(createRequestPost('r1'))
    await new Promise((resolve) => setTimeout(resolve, 10))

    const res = await bridge.handleRequest(createRequestPost('r1'))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toMatch(/duplicate request id/i)
  })

  test('a stream reusing an in-flight rid gets 409', async () => {
    const bridge = createServerBridge()

    const res1 = await bridge.handleRequest(createStreamPost('r1'))
    expect(res1.status).toBe(200)
    const sessionID = res1.headers.get('enkaku-session-id') as string

    const res2 = await bridge.handleRequest(createStreamPost('r1', sessionID))
    expect(res2.status).toBe(409)
  })

  test('a released rid can be reused', async () => {
    const bridge = createServerBridge()

    const firstCall = bridge.handleRequest(createRequestPost('r1'))
    await new Promise((resolve) => setTimeout(resolve, 10))

    const writer = bridge.stream.writable.getWriter()
    await writer.write({ payload: { typ: 'result', rid: 'r1', val: 'first' } } as never)
    writer.releaseLock()

    const firstRes = await firstCall
    expect(firstRes.status).toBe(200)
    const firstBody = await firstRes.json()
    expect(firstBody.payload.val).toBe('first')

    const secondCall = bridge.handleRequest(createRequestPost('r1'))
    await new Promise((resolve) => setTimeout(resolve, 10))

    const writer2 = bridge.stream.writable.getWriter()
    await writer2.write({ payload: { typ: 'result', rid: 'r1', val: 'second' } } as never)
    writer2.releaseLock()

    const secondRes = await secondCall
    expect(secondRes.status).toBe(200)
    const secondBody = await secondRes.json()
    expect(secondBody.payload.val).toBe('second')
  })
})

test('an encoding failure releases the request ID and leaves the writer usable', async () => {
  const onWriteError = vi.fn()
  const bridge = createServerBridge({ onWriteError })
  const reader = bridge.stream.readable.getReader()
  const writer = bridge.stream.writable.getWriter()
  const header = { typ: 'JWT', alg: 'none' } as const
  const payload = { typ: 'result', rid: 'r1', val: 'ok' } as const
  try {
    const failed = bridge.handleRequest(createRequestPost('r1'))
    await reader.read()
    const signed = await randomIdentity().signToken({ payload })
    Reflect.deleteProperty(signed, 'data')
    await writer.write({ ...signed, payload: { ...signed.payload, val: 1n } })
    expect((await failed).status).toBe(500)
    expect(onWriteError).toHaveBeenCalledExactlyOnceWith({ rid: 'r1', error: expect.any(Error) })
    const next = bridge.handleRequest(createRequestPost('r1'))
    await reader.read()
    await writer.write({ header, payload })
    const response = await next
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ header, payload })
  } finally {
    reader.releaseLock()
    writer.releaseLock()
    bridge.dispose()
  }
})
