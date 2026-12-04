import { createServer, type Socket as NetSocket, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

import { connectSocket, SocketTransport } from '../src/index.js'

function createTestServer(): Promise<{ server: Server; socketPath: string }> {
  return new Promise((resolve) => {
    const socketPath = join(
      tmpdir(),
      `enkaku-stalled-peer-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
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

describe('SocketTransport dispose() vs a peer that stalls then recovers', () => {
  test('flushes the full payload once a stalled peer resumes reading', async () => {
    const { server, socketPath } = await createTestServer()
    const connectionPromise = waitForConnection(server)

    let clientSocket: NetSocket | undefined
    const transport = new SocketTransport<unknown, { payload: string }>({
      socket: async () => {
        clientSocket = await connectSocket(socketPath)
        return clientSocket
      },
    })

    const payload = 'x'.repeat(8 * 1_048_576)
    const encoded = `${JSON.stringify({ payload })}\n`

    const bigWrite = transport.write({ payload })
    bigWrite.catch(() => {})
    const serverSocket = await connectionPromise

    await new Promise((resolve) => setTimeout(resolve, 50))

    const disposePromise = transport.dispose()

    let receivedBytes = 0
    const serverDone = new Promise<void>((resolve) => {
      serverSocket.on('end', resolve)
      serverSocket.on('close', resolve)
    })

    await new Promise((resolve) => setTimeout(resolve, 400))
    serverSocket.on('data', (chunk: Buffer) => {
      receivedBytes += chunk.length
    })
    serverSocket.resume()

    await expect(
      Promise.race([
        disposePromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('dispose() did not settle')), 5_000),
        ),
      ]),
    ).resolves.toBeUndefined()

    await bigWrite.catch(() => {})
    await serverDone

    expect(receivedBytes).toBe(encoded.length)

    serverSocket.destroy()
    server.close()
  }, 8_000)
})
