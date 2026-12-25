import { getLogger } from '@sozai/log'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'

type Listener = (event: unknown) => void

const { mainListeners, rendererListeners, connect } = vi.hoisted(() => {
  const mainListeners = new Map<string, Listener>()
  const rendererListeners = new Map<string, Listener>()
  function connect(name: string) {
    const sender = {
      postMessage: (channel: string, _message: unknown, ports: Array<unknown> = []) => {
        const listener = rendererListeners.get(channel)
        rendererListeners.delete(channel)
        listener?.({ ports })
      },
    }
    mainListeners.get(name)?.({ sender })
  }
  return { mainListeners, rendererListeners, connect }
})

vi.mock('electron', () => {
  return {
    contextBridge: {
      exposeInMainWorld: (name: string, value: unknown) => {
        vi.stubGlobal('window', { [name]: value })
      },
    },
    ipcMain: {
      on: (name: string, listener: Listener) => mainListeners.set(name, listener),
    },
    ipcRenderer: {
      once: (name: string, listener: Listener) => rendererListeners.set(name, listener),
      send: connect,
    },
    MessageChannelMain: class {
      #channel = new MessageChannel()
      get port1() {
        return this.#channel.port1
      }
      get port2() {
        return this.#channel.port2
      }
    },
  }
})

vi.mock('@sozai/log', async (importOriginal) => {
  const original = await importOriginal<typeof import('@sozai/log')>()
  const logger = original.getLogger(['test', 'electron'])
  return { ...original, getLogger: () => logger }
})

const { handleProcessPort } = await import('../src/main.js')
const { createRendererClient } = await import('../src/renderer.js')
await import('../src/preload.js')

type Protocol = { echo: { type: 'request'; result: { type: 'string' } } }

const rejections: Array<unknown> = []
const onRejection = (reason: unknown) => {
  rejections.push(reason)
}

beforeEach(() => {
  mainListeners.clear()
  rendererListeners.clear()
  rejections.length = 0
  process.on('unhandledRejection', onRejection)
})

afterEach(() => {
  process.off('unhandledRejection', onRejection)
})

test('sends the port once the handler is done', async () => {
  const gate = Promise.withResolvers<void>()
  handleProcessPort('test', () => gate.promise)
  const postMessage = vi.fn()
  mainListeners.get('enkaku:process/test/create')?.({ sender: { postMessage } })
  expect(postMessage).not.toHaveBeenCalled()
  gate.resolve()
  await vi.waitFor(() => {
    expect(postMessage).toHaveBeenCalledWith('enkaku:process/test/port', null, [
      expect.any(MessagePort),
    ])
  })
})

test('fails the renderer client when the port handler fails', async () => {
  const log = vi.spyOn(getLogger([]), 'error')
  onTestFinished(() => log.mockRestore())
  const cause = new Error('handler')
  handleProcessPort('test', async () => {
    throw cause
  })
  const client = createRendererClient<Protocol>({ name: 'test' })
  const call = client.request('echo').catch((error: unknown) => error)
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith('Failed to create process port', { cause })
  })

  expect(client.signal.aborted).toBe(true)
  await expect(call).resolves.toMatchObject({ reason: 'CONNECTION_FAILED' })
  await client.dispose()
  expect(rejections).toEqual([])
})

test('logs both errors when a failed handler cannot be answered', async () => {
  const log = vi.spyOn(getLogger([]), 'error')
  onTestFinished(() => log.mockRestore())
  const handlerCause = new Error('handler')
  handleProcessPort('test', async () => {
    throw handlerCause
  })
  const cause = new Error('Object has been destroyed')
  const postMessage = vi.fn(() => {
    throw cause
  })
  mainListeners.get('enkaku:process/test/create')?.({ sender: { postMessage } })
  await new Promise((resolve) => setImmediate(resolve))

  expect(log.mock.calls).toEqual([
    ['Failed to create process port', { cause: handlerCause }],
    ['Failed to create process port', { cause }],
  ])
  expect(rejections).toEqual([])
})
