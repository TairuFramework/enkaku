import { setTimeout } from 'node:timers/promises'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { SocketTransport } from '@enkaku/socket'
import { Transport } from '@enkaku/transport'
import { expect, onTestFinished, test, vi } from 'vitest'

type Protocol = {
  ping: { type: 'request' }
  watch: { type: 'stream'; receive: { type: 'string' } }
  chat: { type: 'channel'; receive: { type: 'string' }; send: { type: 'string' } }
  notify: { type: 'event' }
}

const calls = {
  request: (client: Client<Protocol>) => client.request('ping'),
  stream: (client: Client<Protocol>) => client.createStream('watch'),
  channel: (client: Client<Protocol>) => client.createChannel('chat'),
  event: (client: Client<Protocol>) => client.sendEvent('notify'),
}

test.each([0, 20])(
  'missing socket fails all pending calls with disposal delay %i',
  async (delay) => {
    const transport = new SocketTransport<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >({
      socket: `/tmp/enkaku-${crypto.randomUUID()}.sock`,
    })
    const client = new Client<Protocol>({ transport })
    if (delay) client.events.on('disposing', () => setTimeout(delay))
    onTestFinished(async () => {
      await client.dispose()
    })
    const results = await Promise.allSettled(Object.values(calls).map((call) => call(client)))
    expect(results).toEqual(
      Object.values(calls).map(() => {
        return {
          status: 'rejected',
          reason: expect.objectContaining({ code: 'EK08', reason: 'CONNECTION_FAILED' }),
        }
      }),
    )
  },
)

test.each(Object.entries(calls))(
  'HTTP reset then refusal leaves %s outcome unknown',
  async (_, call) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
      .mockRejectedValueOnce(
        Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'connect' }),
      )
    const transport = new ClientTransport<Protocol>({ url: 'http://localhost/rpc', fetch })
    const client = new Client<Protocol>({ transport })
    onTestFinished(async () => {
      await client.dispose()
    })
    await expect(call(client)).rejects.toMatchObject({ code: 'EK09', reason: 'CONNECTION_LOST' })
    expect(fetch).toHaveBeenCalledTimes(2)
  },
)

function accessDenied() {
  return Object.assign(new Error('Access denied'), {
    code: 'EK04',
    data: { reason: 'ACCESS_DENIED' },
  })
}

test.each([0, 20])('HTTP event preserves denial with writeFailed delay %i', async (delay) => {
  const cause = accessDenied()
  const transport = new ClientTransport<Protocol>({
    url: 'http://localhost/rpc',
    fetch: () => Promise.reject(cause),
  })
  const client = new Client<Protocol>({ transport })
  const listener = vi.fn(() => setTimeout(delay))
  if (delay) client.events.on('writeFailed', listener)
  onTestFinished(async () => {
    await client.dispose()
  })

  await expect(client.sendEvent('notify')).rejects.toMatchObject({
    code: 'EK04',
    reason: 'ACCESS_DENIED',
  })
  if (delay) {
    expect(listener).toHaveBeenCalledWith({
      error: expect.objectContaining({ cause }),
      rid: undefined,
    })
  }
})

for (const delay of [0, 20]) {
  test.each(Object.entries(calls))(
    `coded open failure rejects %s with disposal delay ${delay}`,
    async (_, call) => {
      const transport = new Transport<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>({
        stream: () => Promise.reject(accessDenied()),
      })
      const client = new Client<Protocol>({ transport })
      if (delay) client.events.on('disposing', () => setTimeout(delay))
      onTestFinished(async () => {
        await client.dispose()
      })

      await expect(call(client)).rejects.toMatchObject({
        code: 'EK08',
        reason: 'CONNECTION_FAILED',
      })
    },
  )
}
