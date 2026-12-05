import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { DirectTransports } from '@enkaku/transport'
import { expect, test } from 'vitest'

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

function setup(fail: boolean) {
  const started = Promise.withResolvers<void>()
  const cleaning = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const handler = async ({ signal }: { signal: AbortSignal }) => {
    const aborted = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    started.resolve()
    await aborted
    cleaning.resolve()
    await gate.promise
    if (fail) throw new Error('Handler failed after cleanup')
    return 'cleaned'
  }
  const server = serve<Protocol>({
    protocol,
    requireAuth: false,
    transport: transports.server,
    handlers: { request: handler, stream: handler, channel: handler },
  })
  const client = new Client<Protocol>({ transport: transports.client, abortCleanupTimeout: 30_000 })
  return {
    client,
    transports,
    started: started.promise,
    cleaning: cleaning.promise,
    gate,
    dispose: async () => {
      gate.resolve()
      await client.dispose()
      await server.dispose()
      await transports.dispose()
    },
  }
}

for (const type of ['request', 'stream', 'channel'] as const) {
  test.each([false, true])(
    `${type} waits for cleanup before rejecting (failure: %s)`,
    async (fail) => {
      const fixture = setup(fail)
      try {
        const abort = new AbortController()
        const call =
          type === 'request'
            ? fixture.client.request('request', { signal: abort.signal })
            : type === 'stream'
              ? fixture.client.createStream('stream', { signal: abort.signal })
              : fixture.client.createChannel('channel', { signal: abort.signal })
        let settled = false
        const outcome = call.then(
          () => {
            settled = true
          },
          (error: unknown) => {
            settled = true
            return error
          },
        )
        await fixture.started
        const reason = new Error('Stop')
        abort.abort(reason)
        await fixture.cleaning
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        expect(settled).toBe(false)
        fixture.gate.resolve()
        await expect(outcome).resolves.toBe(reason)
      } finally {
        await fixture.dispose()
      }
    },
  )

  test.each(['transport', 'client', 'remote'] as const)(
    `${type} settles during cleanup on %s disposal`,
    async (target) => {
      const fixture = setup(false)
      try {
        const call =
          type === 'request'
            ? fixture.client.request('request')
            : type === 'stream'
              ? fixture.client.createStream('stream')
              : fixture.client.createChannel('channel')
        const outcome = call.catch((error: unknown) => error)
        await fixture.started
        call.abort('Stop')
        await fixture.cleaning
        if (target === 'transport') await fixture.transports.client.dispose()
        else if (target === 'client') await fixture.client.dispose()
        else await fixture.transports.server.dispose()
        await expect(outcome).resolves.toBe('Stop')
      } finally {
        await fixture.dispose()
      }
    },
  )
}
