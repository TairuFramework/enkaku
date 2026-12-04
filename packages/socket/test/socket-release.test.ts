import { createServer, type Socket as NetSocket, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

import { connectSocket, createTransportStream } from '../src/index.js'

function createTestServer(): Promise<{ server: Server; socketPath: string }> {
  return new Promise((resolve) => {
    const socketPath = join(
      tmpdir(),
      `enkaku-socket-release-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
    )
    const server = createServer()
    server.listen(socketPath, () => {
      resolve({ server, socketPath })
    })
  })
}

function waitForConnection(server: Server): Promise<NetSocket> {
  return new Promise((resolve) => {
    server.once('connection', resolve)
  })
}

describe('bare createTransportStream socket release', () => {
  test('destroys the socket after a clean close against a healthy peer', async () => {
    const { server, socketPath } = await createTestServer()
    const connectionPromise = waitForConnection(server)

    const socket = await connectSocket(socketPath)
    const { writable } = await createTransportStream<unknown, { payload: string }>(socket)

    const serverSocket = await connectionPromise
    let receivedBytes = 0
    serverSocket.on('data', (chunk: Buffer) => {
      receivedBytes += chunk.length
    })
    const serverDone = new Promise<void>((resolve) => {
      serverSocket.on('end', resolve)
      serverSocket.on('close', resolve)
    })

    const payload = 'x'.repeat(1024)
    const encoded = `${JSON.stringify({ payload })}\n`

    const writer = writable.getWriter()
    await writer.write({ payload })
    await writer.close()
    await serverDone

    expect(receivedBytes).toBe(encoded.length)
    expect(socket.destroyed).toBe(true)

    serverSocket.destroy()
    server.close()
  }, 10_000)

  test('destroys the socket when the sink write rejects against a stalled peer', async () => {
    const { server, socketPath } = await createTestServer()
    const connectionPromise = waitForConnection(server)

    const socket = await connectSocket(socketPath)
    const controller = new AbortController()
    const { writable } = await createTransportStream<unknown, { payload: string }>(socket, {
      signal: controller.signal,
    })

    const serverSocket = await connectionPromise

    const writer = writable.getWriter()
    const bigWrite = writer.write({ payload: 'x'.repeat(8 * 1_048_576) })
    bigWrite.catch(() => {})

    await new Promise((resolve) => setTimeout(resolve, 50))

    controller.abort()
    await bigWrite.catch(() => {})

    expect(socket.destroyed).toBe(true)

    serverSocket.destroy()
    server.close()
  }, 15_000)

  test('destroys the socket when the writer is explicitly aborted', async () => {
    const { server, socketPath } = await createTestServer()
    const connectionPromise = waitForConnection(server)

    const socket = await connectSocket(socketPath)
    const { writable } = await createTransportStream<unknown, { payload: string }>(socket)

    const serverSocket = await connectionPromise

    const writer = writable.getWriter()
    await writer.abort(new Error('caller gave up'))

    expect(socket.destroyed).toBe(true)

    serverSocket.destroy()
    server.close()
  }, 10_000)
})
