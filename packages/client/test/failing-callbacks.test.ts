import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { getLogger } from '@sozai/log'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'

import { Client, type ClientEvents, type ClientParams } from '../src/index.js'

const protocol = {
  echo: { type: 'request', result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const rejections: Array<unknown> = []
const onRejection = (reason: unknown) => {
  rejections.push(reason)
}

beforeEach(() => {
  rejections.length = 0
  process.on('unhandledRejection', onRejection)
})

afterEach(() => {
  process.off('unhandledRejection', onRejection)
})

function setup(params: Partial<ClientParams<Protocol>> = {}) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const logger = getLogger(['test', 'client'])
  const warn = vi.spyOn(logger, 'warn')
  const client = new Client<Protocol>({ transport: transports.client, logger, ...params })
  onTestFinished(async () => {
    warn.mockRestore()
    await client.dispose()
    await transports.dispose()
  })
  return { client, transports, warn }
}

async function settleRejections() {
  await new Promise((resolve) => setImmediate(resolve))
}

test.each(['requestStart', 'requestEnd'] satisfies Array<keyof ClientEvents>)(
  'logs a failing %s listener and completes the call',
  async (name) => {
    const { client, transports, warn } = setup()
    const error = new Error('listener')
    client.events.on(name, () => {
      throw error
    })
    const call = client.request('echo', { id: 'one' })
    await transports.server.read()
    await transports.server.write({
      payload: { typ: 'result', rid: 'one', val: 'ok' },
    } as unknown as AnyServerMessageOf<Protocol>)
    await expect(call).resolves.toBe('ok')
    await settleRejections()

    expect(rejections).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.any(String), { name, error })
  },
)

test('fails pending calls when the transport disposed handler throws', async () => {
  const cause = new Error('no replacement')
  const { client, transports, warn } = setup({
    handleTransportDisposed: () => {
      throw cause
    },
  })
  const call = client.request('echo').catch((error: unknown) => error)
  await transports.server.read()
  await transports.client.dispose()
  await settleRejections()

  expect(rejections).toEqual([])
  expect(client.signal.aborted).toBe(true)
  await expect(call).resolves.toMatchObject({ reason: 'CONNECTION_LOST' })
  expect(warn).toHaveBeenCalledWith(expect.any(String), { cause })
})

test('fails pending calls when the transport error handler throws', async () => {
  const cause = new Error('no replacement')
  const pair = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
  const reading = Promise.withResolvers<never>()
  vi.spyOn(pair.client, 'read').mockReturnValueOnce(reading.promise)
  const { client, warn } = setup({
    transport: pair.client,
    handleTransportError: () => {
      throw cause
    },
  })
  onTestFinished(() => pair.dispose())
  const call = client.request('echo').catch((error: unknown) => error)
  await pair.server.read()
  reading.reject(new Error('read'))
  await settleRejections()

  expect(rejections).toEqual([])
  expect(client.signal.aborted).toBe(true)
  await expect(call).resolves.toMatchObject({ reason: 'CONNECTION_LOST' })
  expect(warn).toHaveBeenCalledWith(expect.any(String), { cause })
})

test('closes pending calls and the transport when a disposing listener throws', async () => {
  const { client, transports, warn } = setup()
  const cause = new Error('listener')
  client.events.on('disposing', () => {
    throw cause
  })
  const disposed = vi.fn()
  client.events.on('disposed', disposed)
  const call = client.request('echo').catch((error: unknown) => error)
  await transports.server.read()
  const reason = new Error('closing')
  await client.dispose(reason)

  expect(transports.client.signal.aborted).toBe(true)
  expect(disposed).toHaveBeenCalledWith({ reason })
  await expect(call).resolves.toBe(reason)
  expect(warn).toHaveBeenCalledWith('disposing listener failed', { cause })
})

test('keeps a replacement when the disposed handler of the old transport throws', async () => {
  const cause = new Error('no replacement')
  const first = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
  const second = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
  onTestFinished(async () => {
    await first.dispose()
    await second.dispose()
  })
  const reading = Promise.withResolvers<never>()
  vi.spyOn(first.client, 'read').mockReturnValueOnce(reading.promise)
  const closing = Promise.withResolvers<void>()
  vi.spyOn(first.client, 'disposed', 'get').mockReturnValue(closing.promise)
  const { client, warn } = setup({
    transport: first.client,
    handleTransportDisposed: () => {
      throw cause
    },
    handleTransportError: () => second.client,
  })
  closing.resolve()
  reading.reject(new Error('read'))
  await settleRejections()

  expect(warn).toHaveBeenCalledWith(expect.any(String), { cause })
  expect(client.signal.aborted).toBe(false)
  const call = client.request('echo', { id: 'one' })
  await second.server.read()
  await second.server.write({
    payload: { typ: 'result', rid: 'one', val: 'ok' },
  } as unknown as AnyServerMessageOf<Protocol>)
  await expect(call).resolves.toBe('ok')
})

test('keeps the transport error when a writeFailed listener throws', async () => {
  const { client, transports, warn } = setup()
  const cause = new Error('write failed')
  vi.spyOn(transports.client, 'write').mockRejectedValueOnce(cause)
  const error = new Error('listener')
  client.events.on('writeFailed', () => {
    throw error
  })
  await expect(client.request('echo')).rejects.toMatchObject({ reason: 'CONNECTION_LOST', cause })
  await settleRejections()

  expect(rejections).toEqual([])
  expect(warn).toHaveBeenCalledWith(expect.any(String), {
    event: 'writeFailed',
    cause: error,
  })
})
