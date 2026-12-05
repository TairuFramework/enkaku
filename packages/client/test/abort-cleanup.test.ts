import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { expect, test, vi } from 'vitest'

import { Client } from '../src/index.js'

const protocol = {
  request: { type: 'request', result: { type: 'string' } },
  stream: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  channel: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition

type Protocol = typeof protocol

test.each([undefined, 0])(
  'abort settles immediately without a cleanup wait (%s)',
  async (timeout) => {
    vi.useFakeTimers()
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const client = new Client<Protocol>({
      transport: transports.client,
      abortCleanupTimeout: timeout,
    })
    try {
      const call = client.request('request')
      const outcome = call.catch((error: unknown) => error)
      await transports.server.read()
      await vi.advanceTimersByTimeAsync(0)
      call.abort('Stop')
      const abort = await transports.server.read()
      expect(abort.value?.payload).toEqual({ typ: 'abort', rid: call.id, rsn: 'Stop' })
      expect(vi.getTimerCount()).toBe(0)
      await expect(outcome).resolves.toBe('Stop')
    } finally {
      await client.dispose()
      await transports.dispose()
      vi.useRealTimers()
    }
  },
)

for (const type of ['request', 'stream', 'channel'] as const) {
  test.each([50, 30_000])(`${type} bounds cleanup wait (%s ms)`, async (timeout) => {
    vi.useFakeTimers()
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const client = new Client<Protocol>({
      transport: transports.client,
      abortCleanupTimeout: timeout,
    })
    try {
      const call =
        type === 'request'
          ? client.request('request')
          : type === 'stream'
            ? client.createStream('stream')
            : client.createChannel('channel')
      await transports.server.read()
      await vi.advanceTimersByTimeAsync(0)
      let settled = false
      const outcome = call.catch((error: unknown) => {
        settled = true
        return error
      })
      const reason = new Error('Stop')
      call.abort(reason.message)
      const budget = timeout
      await vi.advanceTimersByTimeAsync(budget - 1)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(outcome).resolves.toBe(reason.message)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await client.dispose()
      await transports.dispose()
      vi.useRealTimers()
    }
  })
}

for (const terminal of ['result', 'error', 'transport', 'dispose'] as const) {
  test(`clears cleanup timeout on ${terminal} and preserves a null abort reason`, async () => {
    vi.useFakeTimers()
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const client = new Client<Protocol>({
      transport: transports.client,
      abortCleanupTimeout: 30_000,
    })
    try {
      const abort = new AbortController()
      const call = client.request('request', { signal: abort.signal })
      const outcome = call.catch((error: unknown) => error)
      await transports.server.read()
      await vi.advanceTimersByTimeAsync(0)
      abort.abort(null)
      await transports.server.read()
      expect(vi.getTimerCount()).toBe(1)
      if (terminal === 'dispose') await client.dispose()
      else if (terminal === 'transport') await transports.server.dispose()
      else
        await transports.server.write({
          header: { typ: 'JWT', alg: 'none' },
          payload:
            terminal === 'result'
              ? { typ: 'result', rid: call.id, val: 'late result' }
              : { typ: 'error', rid: call.id, code: 'LEGACY', msg: 'Handler failed', data: {} },
        })
      await expect(outcome).resolves.toBe(null)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await client.dispose()
      await transports.dispose()
      vi.useRealTimers()
    }
  })
}
