import { getLogger } from '@sozai/log'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'

type Sender = { postMessage: (channel: string, message: unknown, ports?: Array<unknown>) => void }
type CreateListener = (event: { sender: Sender }, id?: unknown) => void

const { answers, main, renderer, sender } = vi.hoisted(() => {
  type Listener = (...args: Array<unknown>) => void
  function createChannels() {
    const listeners = new Map<string, Set<Listener>>()
    return {
      clear: () => listeners.clear(),
      count: (name: string) => listeners.get(name)?.size ?? 0,
      emit: (name: string, ...args: Array<unknown>) => {
        for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
      },
      on: (name: string, listener: Listener) => {
        listeners.set(name, (listeners.get(name) ?? new Set()).add(listener))
      },
      once: (name: string, listener: Listener) => {
        const wrapped: Listener = (...args) => {
          listeners.get(name)?.delete(wrapped)
          listener(...args)
        }
        listeners.set(name, (listeners.get(name) ?? new Set()).add(wrapped))
      },
      removeListener: (name: string, listener: Listener) => {
        listeners.get(name)?.delete(listener)
      },
    }
  }
  const answers: Array<{ channel: string; message: unknown; ports: Array<unknown> }> = []
  const main = createChannels()
  const renderer = createChannels()
  const sender = {
    postMessage: (channel: string, message: unknown, ports: Array<unknown> = []) => {
      answers.push({ channel, message, ports })
      renderer.emit(channel, { ports }, message)
    },
  }
  return { answers, main, renderer, sender }
})

vi.mock('electron', () => {
  return {
    contextBridge: {
      exposeInMainWorld: (name: string, value: unknown) => {
        vi.stubGlobal('window', { [name]: value })
      },
    },
    ipcMain: { on: main.on },
    ipcRenderer: {
      on: renderer.on,
      once: renderer.once,
      removeListener: renderer.removeListener,
      send: (name: string, ...args: Array<unknown>) => main.emit(name, { sender }, ...args),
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

const CREATE = 'enkaku:process/test/create'
const PORT = 'enkaku:process/test/port'

type Protocol = { echo: { type: 'request'; result: { type: 'string' } } }

const rejections: Array<unknown> = []
const onRejection = (reason: unknown) => {
  rejections.push(reason)
}

beforeEach(() => {
  answers.length = 0
  main.clear()
  renderer.clear()
  rejections.length = 0
  process.on('unhandledRejection', onRejection)
})

afterEach(() => {
  process.off('unhandledRejection', onRejection)
})

function spyLog() {
  const log = vi.spyOn(getLogger([]), 'error')
  onTestFinished(() => log.mockRestore())
  return log
}

function createClient() {
  const client = createRendererClient<Protocol>({ name: 'test' })
  onTestFinished(() => client.dispose())
  return client
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('sends the port once the handler is done', async () => {
  const gate = Promise.withResolvers<void>()
  handleProcessPort('test', () => gate.promise)
  main.emit(CREATE, { sender }, 'one')
  await settle()
  expect(answers).toEqual([])
  gate.resolve()
  await settle()
  expect(answers).toEqual([
    { channel: PORT, message: { id: 'one' }, ports: [expect.any(MessagePort)] },
  ])
})

test('fails the renderer client when the port handler fails', async () => {
  const log = spyLog()
  const cause = new Error('handler')
  handleProcessPort('test', async () => {
    throw cause
  })
  const client = createClient()
  const call = client.request('echo').catch((error: unknown) => error)
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith('Failed to create process port', { cause })
  })

  expect(client.signal.aborted).toBe(true)
  await expect(call).resolves.toMatchObject({ reason: 'CONNECTION_FAILED' })
  await client.dispose()
  expect(rejections).toEqual([])
})

test.each(['first', 'second'])('fails only the client that asked: %s', async (failing) => {
  spyLog()
  const gates = {
    first: Promise.withResolvers<void>(),
    second: Promise.withResolvers<void>(),
  }
  const handler = vi
    .fn<() => Promise<void>>()
    .mockReturnValueOnce(gates.first.promise)
    .mockReturnValueOnce(gates.second.promise)
  handleProcessPort('test', handler)
  const clients = { first: createClient(), second: createClient() }
  const [failed, working] =
    failing === 'first' ? (['first', 'second'] as const) : (['second', 'first'] as const)
  gates[failed].reject(new Error('handler'))
  await settle()

  expect(clients[failed].signal.aborted).toBe(true)
  expect(clients[working].signal.aborted).toBe(false)
  expect(renderer.count(PORT)).toBe(1)
  gates[working].resolve()
  await settle()
  expect(clients[working].signal.aborted).toBe(false)
  expect(renderer.count(PORT)).toBe(0)
})

test('gives each client its own port', async () => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const received: Array<string> = []
  let calls = 0
  handleProcessPort('test', async (port) => {
    const index = calls++
    const channelPort = port as unknown as MessagePort
    channelPort.onmessage = () => {
      received.push(`handler ${index}`)
    }
    onTestFinished(() => channelPort.close())
    await gates[index]?.promise
  })
  const { createProcess } = window.Enkaku
  const first = createProcess<unknown, string>('test', () => {})
  const second = createProcess<unknown, string>('test', () => {})
  gates[1]?.resolve()
  const sendSecond = await second
  gates[0]?.resolve()
  const sendFirst = await first
  sendSecond('hello')
  await vi.waitFor(() => expect(received).toEqual(['handler 1']))
  sendFirst('hello')
  await vi.waitFor(() => expect(received).toEqual(['handler 1', 'handler 0']))
})

test.each([
  ['a port', true],
  ['no port', false],
])('answers a renderer that sends no ID as before: %s', async (_name, succeeds) => {
  spyLog()
  handleProcessPort('test', async () => {
    if (!succeeds) throw new Error('handler')
  })
  main.emit(CREATE, { sender })
  await settle()
  expect(answers).toEqual([
    { channel: PORT, message: null, ports: succeeds ? [expect.any(MessagePort)] : [] },
  ])
})

test('accepts an answer without an ID', async () => {
  const listener: CreateListener = (event) => {
    event.sender.postMessage(PORT, null, [new MessageChannel().port2])
  }
  main.on(CREATE, listener as never)
  const { createProcess } = window.Enkaku
  await expect(createProcess('test', () => {})).resolves.toBeTypeOf('function')
  expect(renderer.count(PORT)).toBe(0)
})

test('rejects on an answer without an ID and without a port', async () => {
  const listener: CreateListener = (event) => event.sender.postMessage(PORT, null)
  main.on(CREATE, listener as never)
  await expect(window.Enkaku.createProcess('test', () => {})).rejects.toThrow('No port received')
})

test('logs both errors when a failed handler cannot be answered', async () => {
  const log = spyLog()
  const handlerCause = new Error('handler')
  handleProcessPort('test', async () => {
    throw handlerCause
  })
  const cause = new Error('Object has been destroyed')
  const postMessage = vi.fn(() => {
    throw cause
  })
  main.emit(CREATE, { sender: { postMessage } })
  await settle()

  expect(log.mock.calls).toEqual([
    ['Failed to create process port', { cause: handlerCause }],
    ['Failed to create process port', { cause }],
  ])
  expect(rejections).toEqual([])
})
