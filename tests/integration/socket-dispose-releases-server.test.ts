import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SocketTransport } from '@enkaku/socket'
import { describe, expect, test } from 'vitest'

function createTestServer(): Promise<{ server: Server; socketPath: string }> {
  return new Promise((resolve) => {
    const socketPath = join(
      tmpdir(),
      `enkaku-dispose-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
    )
    const server = createServer()
    server.listen(socketPath, () => {
      resolve({ server, socketPath })
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      error ? reject(error) : resolve()
    })
  })
}

describe('SocketTransport dispose releases the peer server', () => {
  test('a draining server closes once the client transport disposes', async () => {
    const { server, socketPath } = await createTestServer()
    const connections: Array<Socket> = []
    server.on('connection', (socket) => {
      connections.push(socket)
      socket.on('error', () => {})
      socket.resume()
      socket.write(Buffer.alloc(5 * 1_048_576, 'x'))
    })

    const transport = new SocketTransport<{ n: number }, { n: number }>({
      socket: socketPath,
    })
    await transport.write({ n: 1 })
    expect(connections).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(connections[0]?.writableLength).toBeGreaterThan(0)

    await transport.dispose()

    await expect(
      Promise.race([
        closeServer(server),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('server did not close: connection still open')), 2000),
        ),
      ]),
    ).resolves.toBeUndefined()
  })
})
