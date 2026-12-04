import { createServer, type Socket as NetSocket, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

import { connectSocket, SocketTransport } from '../src/index.js'

function createTestServer(): Promise<{ server: Server; socketPath: string }> {
  return new Promise((resolve) => {
    const socketPath = join(
      tmpdir(),
      `enkaku-dispose-drain-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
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

describe('SocketTransport dispose() vs a peer that never reads', () => {
  test('dispose() resolves and destroys the socket while a write is stuck mid-drain', async () => {
    const { server, socketPath } = await createTestServer()
    const connectionPromise = waitForConnection(server)

    let clientSocket: NetSocket | undefined
    const transport = new SocketTransport<unknown, { n: number; payload?: string }>({
      socket: async () => {
        clientSocket = await connectSocket(socketPath)
        return clientSocket
      },
    })

    const firstWrite = transport.write({ n: 1 })
    const serverSocket = await connectionPromise
    await firstWrite

    const bigPayload = 'x'.repeat(8 * 1_048_576)
    void transport.write({ n: 2, payload: bigPayload }).catch(() => {})

    await new Promise((resolve) => setTimeout(resolve, 50))

    await expect(
      Promise.race([
        transport.dispose(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('dispose() did not settle')), 3_000),
        ),
      ]),
    ).resolves.toBeUndefined()

    expect(clientSocket?.destroyed).toBe(true)

    serverSocket.destroy()
    server.close()
  }, 6_000)
})
