import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { getLogger } from '@sozai/log'
import { expect, onTestFinished, test, vi } from 'vitest'

import { Client } from '../src/index.js'

const protocol = {
  echo: { type: 'request', result: { type: 'string' } },
  watch: { type: 'stream', receive: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

function setup() {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const logger = getLogger(['test', 'client'])
  const warn = vi.spyOn(logger, 'warn')
  const client = new Client<Protocol>({ transport: transports.client, logger })
  onTestFinished(async () => {
    warn.mockRestore()
    await client.dispose()
    await transports.dispose()
  })
  async function reply(payload: Record<string, unknown>) {
    await transports.server.write({ payload } as unknown as AnyServerMessageOf<Protocol>)
  }
  async function readPayload() {
    return (await transports.server.read()).value?.payload
  }
  return { client, readPayload, reply, warn }
}

async function outcome(call: Promise<unknown>) {
  return await Promise.race([
    call.catch((error: unknown) => error),
    new Promise((resolve) => setImmediate(resolve, 'pending')),
  ])
}

test.each([
  ['a string', 'progress', 'progress'],
  ['a long string', 'x'.repeat(1000), 'x'.repeat(128)],
  ['an object without a usable string form', { toString: 1 }, 'object'],
  ['missing', undefined, 'undefined'],
])('fails only the call whose reply type is unknown: %s', async (_name, typ, expected) => {
  const { client, readPayload, reply } = setup()
  const call = client.request('echo', { id: 'first' })
  await readPayload()
  await reply({ typ, rid: 'first', val: 'ignored' })

  const next = client.request('echo', { id: 'second' })
  await readPayload()
  await reply({ typ: 'result', rid: 'second', val: 'ok' })
  await expect(next).resolves.toBe('ok')

  expect(await outcome(call)).toMatchObject({
    code: 'EK09',
    reason: 'REPLY_UNKNOWN_TYPE',
    message: `Unknown reply type: ${expected}`,
  })

  const late = client.events.once('lateReply')
  await reply({ typ: 'result', rid: 'first', val: 'late' })
  expect(await late).toMatchObject({ rid: 'first', terminal: 'completed' })

  const reused = client.request('echo', { id: 'first' })
  await readPayload()
  await reply({ typ: 'result', rid: 'first', val: 'again' })
  await expect(reused).resolves.toBe('again')
})

test('logs an unknown reply type for a stream and keeps the stream open', async () => {
  const { client, readPayload, reply, warn } = setup()
  const stream = client.createStream('watch', { id: 'live' })
  await readPayload()
  await reply({ typ: 'progress', rid: 'live' })
  await reply({ typ: 'receive', rid: 'live', val: 'value' })
  await expect(stream.readable.getReader().read()).resolves.toEqual({ done: false, value: 'value' })
  await reply({ typ: 'result', rid: 'live' })
  await expect(stream).resolves.toBeUndefined()

  expect(warn).toHaveBeenCalledWith(expect.any(String), {
    name: 'progress',
    type: 'stream',
    procedure: 'watch',
    rid: 'live',
  })
})
