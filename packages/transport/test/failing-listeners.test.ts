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
  expect(records.map(({ properties }) => properties)).toEqual([{ cause }])
})

test('logs a failing listener of a fired event', async () => {
  const [stream] = createConnection<string, string>()
  const transport = new Transport<string, string>({ stream })
  const error = new Error('listener')
  transport.events.on('writeFailed', () => {
    throw error
  })
  transport.events.fire('writeFailed', { error: new Error('write') })

  await vi.waitFor(() => {
    expect(records.map(({ properties }) => properties)).toEqual([{ name: 'writeFailed', error }])
  })
  await transport.dispose()
})
