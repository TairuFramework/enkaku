import { createServer, type Socket as NetSocket, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'

import { connectSocket, SocketTransport } from '../src/index.js'

function createTestServer(): Promise<{ server: Server; socketPath: string }> {
  return new Promise((resolve) => {
    const socketPath = join(
      tmpdir(),
      `enkaku-signal-dispose-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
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

describe('SocketTransport external signal', () => {
  test('aborting the signal disposes the transport and destroys the socket', async () => {
    const { server, socketPath } = await createTestServer()
    const connectionPromise = waitForConnection(server)

    const controller = new AbortController()
    let clientSocket: NetSocket | undefined
    const transport = new SocketTransport<unknown, { ping: boolean }>({
      socket: async () => {
        clientSocket = await connectSocket(socketPath)
        return clientSocket
      },
      signal: controller.signal,
    })

    const disposed = vi.fn()
    transport.events.on('disposed', disposed)

    await transport.write({ ping: true })
    const serverSocket = await connectionPromise
    serverSocket.resume()
    expect(clientSocket?.destroyed).toBe(false)

    controller.abort()
    await transport.disposed

    expect(disposed).toHaveBeenCalledTimes(1)
    expect(clientSocket?.destroyed).toBe(true)

    serverSocket.destroy()
    server.close()
  }, 10_000)

  test('aborting during a pending connect rejects the connect and still disposes cleanly', async () => {
    const socketPath = join(
      tmpdir(),
      `enkaku-nothing-listening-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
    )
    const controller = new AbortController()
    const transport = new SocketTransport<unknown, { ping: boolean }>({
      socket: socketPath,
      signal: controller.signal,
      connectTimeoutMs: 0,
    })

    const disposed = vi.fn()
    transport.events.on('disposed', disposed)

    const write = transport.write({ ping: true })
    write.catch(() => {})
    controller.abort()

    await expect(write).rejects.toThrow()
    await expect(transport.disposed).resolves.toBeUndefined()
    expect(disposed).toHaveBeenCalledTimes(1)
  }, 10_000)
})
