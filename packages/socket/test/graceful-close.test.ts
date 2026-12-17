import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'

import { connectSocket, createTransportStream, SocketTransport } from '../src/index.js'

async function createSocketPair() {
  const path = join(tmpdir(), `enkaku-grace-${process.pid}-${crypto.randomUUID()}.sock`)
  const server = createServer({ allowHalfOpen: true })
  server.listen(path)
  await once(server, 'listening')
  const connection = new Promise<Socket>((resolve) => server.once('connection', resolve))
  const clientSocket = await connectSocket(path)
  const serverSocket = await connection
  return {
    clientSocket,
    serverSocket,
    cleanup() {
      clientSocket.destroy()
      serverSocket.destroy()
      server.close()
    },
  }
}

test.each(['dispose', 'signal', 'writer', 'cancelled-reader'] as const)(
  '%s drains in-flight replies and gives the server EOF instead of EPIPE',
  async (mode) => {
    const { clientSocket, serverSocket, cleanup } = await createSocketPair()
    try {
      const initialListeners = new Map(
        ['data', 'end', 'close'].map((event) => [event, clientSocket.listeners(event)]),
      )
      const errors: Array<Error> = []
      serverSocket.on('error', (error) => errors.push(error))
      const stream = await createTransportStream<unknown, { payload: string }>(serverSocket)
      const reader = stream.readable.getReader()
      const serverRead = reader.read()
      const peerEnded = once(serverSocket, 'end')
      const controller = new AbortController()
      const transport = new SocketTransport<unknown, unknown>({
        socket: clientSocket,
        highWaterMark: 1,
        signal: controller.signal,
      })
      const client =
        mode === 'writer' || mode === 'cancelled-reader'
          ? await createTransportStream<unknown, unknown>(clientSocket, { highWaterMark: 1 })
          : undefined
      if (mode === 'cancelled-reader') {
        const paused = once(clientSocket, 'pause')
        const sent = new Promise<void>((resolve, reject) => {
          serverSocket.write('{"reply":true}\n'.repeat(300_000), (error) => {
            if (error != null) {
              reject(error)
            } else {
              resolve()
            }
          })
        })
        await paused
        expect(clientSocket.isPaused()).toBe(true)
        await client?.readable.cancel()
        await sent
        expect(clientSocket.isPaused()).toBe(false)
        for (const event of ['data', 'end', 'close']) {
          expect(clientSocket.listeners(event)).toEqual(initialListeners.get(event))
        }
      }
      const writer = client?.writable.getWriter()
      if (writer != null) {
        await writer.write({ cancel: true })
      } else {
        await transport.write({ cancel: true })
      }
      expect((await serverRead).value).toEqual({ cancel: true })
      const next = reader.read().catch((error: unknown) => error)
      let disposed = false
      transport.events.on('disposed', () => {
        disposed = true
      })
      const disposal = writer != null ? writer.close() : transport.disposed
      if (mode === 'signal') {
        controller.abort()
      } else if (mode === 'dispose') {
        void transport.dispose()
      }
      await peerEnded
      expect(disposed).toBe(false)
      const serverWriter = stream.writable.getWriter()
      const reply = await serverWriter
        .write({ payload: 'x'.repeat(4 * 1_048_576) })
        .catch((error: unknown) => error)
      await serverWriter.close().catch(() => {})
      await disposal
      expect(errors).toEqual([])
      expect(reply).toBeUndefined()
      expect(await next).toEqual({ done: true, value: undefined })
      expect(clientSocket.destroyed).toBe(true)
    } finally {
      cleanup()
    }
  },
  5_000,
)

test.each(['default', 'custom'] as const)(
  '%s invalid JSON handler ignores a frame abandoned during shutdown',
  async (handler) => {
    const { clientSocket, serverSocket, cleanup } = await createSocketPair()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const invalid: Array<string> = []
    try {
      const stream = await createTransportStream<unknown, unknown>(clientSocket, {
        ...(handler === 'custom'
          ? {
              onInvalidJSON(value, controller) {
                invalid.push(value)
                controller.error(new Error('Invalid JSON'))
              },
            }
          : {}),
      })
      const result = stream.readable
        .getReader()
        .read()
        .catch((error: unknown) => error)
      const prefixReceived = once(clientSocket, 'data')
      serverSocket.write('{"payload":')
      await prefixReceived
      const peerEnded = once(serverSocket, 'end')
      serverSocket.resume()
      const closing = stream.writable.getWriter().close()
      await peerEnded
      serverSocket.end('"reply"}\n')
      await closing
      expect(await result).toEqual({ done: true, value: undefined })
      expect(invalid).toEqual([])
      expect(warning).not.toHaveBeenCalled()
    } finally {
      warning.mockRestore()
      cleanup()
    }
  },
)

test('active connections report invalid JSON and continue reading', async () => {
  const { clientSocket, serverSocket, cleanup } = await createSocketPair()
  const invalid: Array<string> = []
  try {
    const stream = await createTransportStream<unknown, unknown>(clientSocket, {
      onInvalidJSON(value) {
        invalid.push(value)
      },
    })
    const reader = stream.readable.getReader()
    const result = reader.read()
    serverSocket.write('invalid\n{"valid":true}\n')
    expect(await result).toEqual({ done: false, value: { valid: true } })
    expect(invalid).toEqual(['invalid'])
    serverSocket.end()
    expect(await reader.read()).toEqual({ done: true, value: undefined })
  } finally {
    cleanup()
  }
})

test.each(['default', 'custom'] as const)(
  '%s invalid JSON handler still validates partial frames at active peer EOF',
  async (handler) => {
    const { clientSocket, serverSocket, cleanup } = await createSocketPair()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const invalid: Array<string> = []
    const error = new Error('Invalid JSON')
    try {
      const stream = await createTransportStream<unknown, unknown>(clientSocket, {
        ...(handler === 'custom'
          ? {
              onInvalidJSON(value, controller) {
                invalid.push(value)
                controller.error(error)
              },
            }
          : {}),
      })
      const result = stream.readable
        .getReader()
        .read()
        .catch((error: unknown) => error)
      serverSocket.end('{"payload":')
      if (handler === 'custom') {
        expect(await result).toBe(error)
        expect(invalid).toEqual(['{"payload":'])
        expect(warning).not.toHaveBeenCalled()
      } else {
        expect(await result).toEqual({ done: true, value: undefined })
        expect(warning).toHaveBeenCalledOnce()
      }
    } finally {
      warning.mockRestore()
      cleanup()
    }
  },
)

test('disposal releases a half-open peer at the grace deadline', async () => {
  const { clientSocket, serverSocket, cleanup } = await createSocketPair()
  try {
    serverSocket.resume()
    const transport = new SocketTransport<unknown, unknown>({ socket: clientSocket })
    await transport.write({ cancel: true })
    const finished = once(clientSocket, 'finish')
    const started = performance.now()
    const disposal = transport.dispose()
    await finished
    expect(clientSocket.destroyed).toBe(false)
    await disposal
    const elapsed = performance.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(1_900)
    expect(elapsed).toBeLessThan(3_000)
    expect(clientSocket.destroyed).toBe(true)
  } finally {
    cleanup()
  }
}, 5_000)

test('peer FIN completes the readable before the local writable closes', async () => {
  const { clientSocket, serverSocket, cleanup } = await createSocketPair()
  try {
    const stream = await createTransportStream<unknown, unknown>(serverSocket)
    const next = stream.readable.getReader().read()
    clientSocket.end()
    expect(await next).toEqual({ done: true, value: undefined })
    expect(serverSocket.writableEnded).toBe(false)
    expect(serverSocket.destroyed).toBe(false)
  } finally {
    cleanup()
  }
})

test.each([
  { code: 'EPIPE', ending: true, closes: true },
  { code: 'ECONNRESET', ending: true, closes: true },
  { code: 'EINVAL', ending: true, closes: false },
  { code: 'EPIPE', ending: false, closes: false },
  { code: 'ECONNRESET', ending: false, closes: false },
])('$code with ending=$ending closes=$closes', async ({ code, ending, closes }) => {
  const { clientSocket, serverSocket, cleanup } = await createSocketPair()
  try {
    serverSocket.resume()
    const stream = await createTransportStream<unknown, unknown>(clientSocket)
    const read = stream.readable.getReader().read()
    const result = read.catch((error: unknown) => error)
    if (ending) {
      const finished = once(clientSocket, 'finish')
      clientSocket.end()
      await finished
    }
    const error = Object.assign(new Error(code), { code })
    clientSocket.destroy(error)
    if (closes) {
      expect(await result).toEqual({ done: true, value: undefined })
    } else {
      expect(await result).toBe(error)
    }
  } finally {
    cleanup()
  }
})
