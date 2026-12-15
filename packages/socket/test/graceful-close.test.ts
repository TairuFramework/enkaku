import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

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
        await client?.readable.cancel()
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
