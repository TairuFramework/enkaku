import { type LogRecord, reset, setup } from '@sozai/log'
import { createConnection } from '@sozai/stream'
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest'

import { Transport } from '../src/index.js'

const records: Array<LogRecord> = []

beforeEach(() => {
  records.length = 0
  setup({
    sinks: { memory: (record) => records.push(record) },
    loggers: [
      { category: ['enkaku', 'transport'], lowestLevel: 'warning', sinks: ['memory'] },
      { category: ['logtape', 'meta'], sinks: [] },
    ],
  })
  onTestFinished(() => reset())
})

test('closes its writer when a disposing listener throws', async () => {
  const [stream, peer] = createConnection<string, string>()
  const transport = new Transport<string, string>({ stream })
  const reader = peer.readable.getReader()
  const received = reader.read()
  await transport.write('message')
  await expect(received).resolves.toEqual({ done: false, value: 'message' })

  const cause = new Error('listener')
  transport.events.on('disposing', () => {
    throw cause
  })
  const disposed = vi.fn()
  transport.events.on('disposed', disposed)
  const reason = new Error('closing')
  await transport.dispose(reason)

  expect(disposed).toHaveBeenCalledWith({ reason })
  await expect(reader.read()).resolves.toMatchObject({ done: true })
  expect(records.map(({ properties }) => properties)).toEqual([
    { event: 'disposing', name: 'Error' },
  ])
})

test('logs a failing listener of a fired event', async () => {
  const [stream] = createConnection<string, string>()
  const transport = new Transport<string, string>({ stream })
  const error = new TypeError('listener')
  transport.events.on('writeFailed', () => {
    throw error
  })
  transport.events.fire('writeFailed', { error: new Error('write') })

  await vi.waitFor(() => {
    expect(records.map(({ properties }) => properties)).toEqual([
      { event: 'writeFailed', name: 'TypeError' },
    ])
  })
  await transport.dispose()
})

test('logs a failing disposed listener and settles', async () => {
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => log.mockRestore())
  const [stream] = createConnection<string, string>()
  const transport = new Transport<string, string>({ stream })
  transport.events.on('disposed', async () => {
    throw new Error('listener')
  })
  await transport.dispose()

  expect(log).not.toHaveBeenCalled()
  expect(records.map(({ properties }) => properties)).toEqual([
    { event: 'disposed', name: 'Error' },
  ])
})

test('rejects with the read error when a readFailed listener throws', async () => {
  const error = new Error('read')
  const stream = {
    readable: new ReadableStream<string>({
      start: (controller) => controller.error(error),
    }),
    writable: new WritableStream<string>(),
  }
  const transport = new Transport<string, string>({ stream })
  transport.events.on('readFailed', () => {
    throw new Error('listener')
  })

  await expect(transport.read()).rejects.toBe(error)
  expect(records.map(({ properties }) => properties)).toEqual([
    { event: 'readFailed', name: 'Error' },
  ])
  await transport.dispose()
})
