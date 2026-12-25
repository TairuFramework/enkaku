import { getLogger } from '@sozai/log'
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest'

const { listeners } = vi.hoisted(() => {
  return { listeners: new Map<string, (event: unknown) => unknown>() }
})

vi.mock('electron', () => {
  return {
    ipcMain: {
      on: (name: string, listener: (event: unknown) => unknown) => listeners.set(name, listener),
    },
    MessageChannelMain: class {
      port1 = 'port1'
      port2 = 'port2'
    },
  }
})

vi.mock('@sozai/log', async (importOriginal) => {
  const original = await importOriginal<typeof import('@sozai/log')>()
  const logger = original.getLogger(['test', 'electron'])
  return { ...original, getLogger: () => logger }
})

const { handleProcessPort } = await import('../src/main.js')

beforeEach(() => {
  listeners.clear()
})

function connect() {
  const postMessage = vi.fn()
  const result = listeners.get('enkaku:process/test/create')?.({ sender: { postMessage } })
  return { postMessage, result }
}

test('sends the port once the handler is done', async () => {
  const gate = Promise.withResolvers<void>()
  handleProcessPort('test', () => gate.promise)
  const { postMessage } = connect()
  expect(postMessage).not.toHaveBeenCalled()
  gate.resolve()
  await vi.waitFor(() => {
    expect(postMessage).toHaveBeenCalledWith('enkaku:process/test/port', null, ['port2'])
  })
})

test('logs a failing port handler and sends no port', async () => {
  const log = vi.spyOn(getLogger([]), 'error')
  onTestFinished(() => log.mockRestore())
  const cause = new Error('handler')
  handleProcessPort('test', async () => {
    throw cause
  })
  const { postMessage, result } = connect()

  expect(result).toBeUndefined()
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith('Failed to create process port', { cause })
  })
  expect(postMessage).not.toHaveBeenCalled()
})
