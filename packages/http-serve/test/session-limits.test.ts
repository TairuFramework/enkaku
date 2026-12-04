import { describe, expect, test, vi } from 'vitest'

import { createServerBridge } from '../src/index.js'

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

describe('session limits', () => {
  test('rejects session creation when maxSessions is reached', async () => {
    const bridge = createServerBridge({ maxSessions: 1 })

    const res1 = await bridge.handleRequest(createStreamPost('r1'))
    expect(res1.status).toBe(200)
    expect(res1.headers.get('enkaku-session-id')).toBeTruthy()

    const res2 = await bridge.handleRequest(createStreamPost('r2'))
    expect(res2.status).toBe(503)
    const body = await res2.json()
    expect(body.error).toMatch(/session limit/i)
  })

  test('cleans up expired sessions after sessionTimeoutMs', async () => {
    vi.useFakeTimers()
    try {
      const bridge = createServerBridge({
        maxSessions: 1,
        sessionTimeoutMs: 1000,
      })

      const res1 = await bridge.handleRequest(createStreamPost('r1'))
      expect(res1.status).toBe(200)

      vi.advanceTimersByTime(2500)

      const res2 = await bridge.handleRequest(createStreamPost('r2'))
      expect(res2.status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })

  test('session access via POST refreshes its timeout', async () => {
    vi.useFakeTimers()
    try {
      const bridge = createServerBridge({
        maxSessions: 1,
        sessionTimeoutMs: 1000,
      })

      const res1 = await bridge.handleRequest(createStreamPost('r1'))
      const sessionID = res1.headers.get('enkaku-session-id') as string

      vi.advanceTimersByTime(800)

      const res2 = await bridge.handleRequest(createStreamPost('r2', sessionID))
      expect(res2.status).toBe(204)

      vi.advanceTimersByTime(800)

      const res3 = await bridge.handleRequest(createStreamPost('r3'))
      expect(res3.status).toBe(503)
    } finally {
      vi.useRealTimers()
    }
  })

  test('defaults to generous limits', async () => {
    const bridge = createServerBridge()
    const res = await bridge.handleRequest(createStreamPost('r1'))
    expect(res.status).toBe(200)
  })

  test('an outbound SSE write refreshes the session timeout', async () => {
    vi.useFakeTimers()
    try {
      const bridge = createServerBridge({ maxSessions: 1, sessionTimeoutMs: 1000 })

      const res1 = await bridge.handleRequest(createStreamPost('r1'))
      expect(res1.status).toBe(200)

      vi.advanceTimersByTime(1100)

      const writer = bridge.stream.writable.getWriter()
      await writer.write({
        payload: { typ: 'receive', rid: 'r1', val: 'tick' },
      } as never)
      writer.releaseLock()

      vi.advanceTimersByTime(900)

      const res2 = await bridge.handleRequest(createStreamPost('r2'))
      expect(res2.status).toBe(503)
    } finally {
      vi.useRealTimers()
    }
  })
})
