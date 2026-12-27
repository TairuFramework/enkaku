import type { AnyClientMessageOf } from '@enkaku/protocol'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { ClientTransport } from '../src/index.js'

type Protocol = {
  stream: { type: 'stream'; receive: { type: 'string' }; result: { type: 'string' } }
}
const open = { payload: { typ: 'stream', prc: 'stream', rid: 's' } } as AnyClientMessageOf<Protocol>

function session(interval?: string) {
  let now = 100
  const headers = new Headers({ 'enkaku-session-id': 'session' })
  if (interval != null) headers.set('enkaku-heartbeat-interval', interval)
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const runtime = createRuntime({
    now: () => now,
    fetch: async () => new Response(readable, { headers }),
  })
  const transport = new ClientTransport<Protocol>({ url: 'http://localhost', runtime })
  return {
    transport,
    writer,
    heartbeat: async () => {
      now = 200
      await writer.write(new TextEncoder().encode(':\n\n'))
    },
  }
}

test('stream activity includes idle comments and ends with the response', async () => {
  const { transport, writer, heartbeat } = session('15000')
  try {
    expect(transport.streamActivity).toBeUndefined()
    await transport.write(open)
    expect(transport.streamActivity).toEqual({ receivedAt: 100, heartbeatIntervalMs: 15000 })
    await heartbeat()
    expect(transport.streamActivity).toEqual({ receivedAt: 200, heartbeatIntervalMs: 15000 })
    await writer.close()
    await expect.poll(() => transport.streamActivity).toBeUndefined()
  } finally {
    await transport.dispose()
  }
})

test.each([undefined, '0', '-1', '2ms', '2.5', '1e3', '9007199254740992'])(
  'unknown heartbeat interval %s',
  async (interval) => {
    const { transport, writer, heartbeat } = session(interval)
    await transport.write(open)
    await heartbeat()
    expect(transport.streamActivity).toBeUndefined()
    await writer.close()
    await transport.dispose()
  },
)
