import type { Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { describe, expect, test } from 'vitest'

import { createTransportStream } from '../src/index.js'

function fakeSocket(): Socket {
  const socket = new PassThrough() as unknown as Socket & PassThrough
  Object.assign(socket, {
    unref: () => socket,
    ref: () => socket,
  })
  return socket as unknown as Socket
}

describe('socket write-after-close', () => {
  test('rejects the write instead of emitting an unhandled error', async () => {
    const socket = fakeSocket()
    const { writable } = await createTransportStream<unknown, { hello: string }>(socket)

    socket.destroy()
    await new Promise((resolve) => setTimeout(resolve, 10))

    const writer = writable.getWriter()
    await expect(writer.write({ hello: 'world' })).rejects.toThrow(/closed/i)
  })

  test('rejects the write when the socket is ended but not destroyed', async () => {
    const socket = fakeSocket()
    const { writable } = await createTransportStream<unknown, { hello: string }>(socket)

    socket.end()
    expect(socket.destroyed).toBe(false)
    expect(socket.writableEnded).toBe(true)

    const writer = writable.getWriter()
    await expect(writer.write({ hello: 'world' })).rejects.toThrow(/closed/i)
  })

  test('a late socket error does not crash the process', async () => {
    const socket = fakeSocket()
    await createTransportStream<unknown, unknown>(socket)

    socket.destroy()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(() => socket.emit('error', new Error('EPIPE'))).not.toThrow()
  })
})
