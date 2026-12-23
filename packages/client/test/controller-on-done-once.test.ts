import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken as unsignedToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { Client } from '../src/client.js'

const protocol = {
  'test/channel': {
    type: 'channel',
    send: { type: 'object' },
    receive: { type: 'object' },
    result: { type: 'string' },
  },
  'test/stream': {
    type: 'stream',
    receive: { type: 'object' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('createController onDone fires at most once', () => {
  test('channel: result then close() does not throw a second writer.close()', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const transports = new DirectTransports<
        AnyServerMessageOf<Protocol>,
        AnyClientMessageOf<Protocol>
      >()
      const client = new Client<Protocol>({ transport: transports.client })

      const channel = client.createChannel('test/channel')
      const sentRead = await transports.server.read()
      const rid = sentRead.value?.payload.rid as string

      await transports.server.write(unsignedToken({ payload: { typ: 'result', rid, val: 'OK' } }))
      await expect(channel).resolves.toBe('OK')

      channel.close()
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(unhandled).not.toHaveBeenCalled()

      await client.dispose()
      await transports.server.dispose()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  test('stream: result then close() does not throw a second writer.close()', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const transports = new DirectTransports<
        AnyServerMessageOf<Protocol>,
        AnyClientMessageOf<Protocol>
      >()
      const client = new Client<Protocol>({ transport: transports.client })

      const stream = client.createStream('test/stream')
      const sentRead = await transports.server.read()
      const rid = sentRead.value?.payload.rid as string

      await transports.server.write(unsignedToken({ payload: { typ: 'result', rid, val: 'OK' } }))
      await expect(stream).resolves.toBe('OK')

      stream.close()
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(unhandled).not.toHaveBeenCalled()

      await client.dispose()
      await transports.server.dispose()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  test('channel: error reply then close() does not throw a second writer.close()', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const transports = new DirectTransports<
        AnyServerMessageOf<Protocol>,
        AnyClientMessageOf<Protocol>
      >()
      const client = new Client<Protocol>({ transport: transports.client })

      const channel = client.createChannel('test/channel')
      void channel.catch(() => {})

      const sentRead = await transports.server.read()
      const rid = sentRead.value?.payload.rid as string

      await transports.server.write(
        unsignedToken({ payload: { typ: 'error', rid, code: 'boom', msg: 'boom', data: {} } }),
      )
      await expect(channel).rejects.toMatchObject({
        code: 'EK01',
        reason: 'INVALID_ERROR_REPLY',
        data: { code: 'boom' },
        message: 'boom',
      })

      channel.close()
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(unhandled).not.toHaveBeenCalled()

      await client.dispose()
      await transports.server.dispose()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
