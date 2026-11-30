import { setImmediate } from 'node:timers/promises'
import type { AnyServerPayloadOf, ProtocolDefinition } from '@enkaku/protocol'
import { createUnsignedToken } from '@kokuin/token'
import { defer } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
import { getLogger } from '@sozai/log'
import { describe, expect, test } from 'vitest'

import { handleChannel } from '../src/handlers/channel.js'
import { handleStream } from '../src/handlers/stream.js'
import type { HandlerContext, ServerEvents } from '../src/types.js'

const protocol = {
  channel: {
    type: 'channel',
    param: { type: 'null' },
    send: { type: 'number' },
    receive: { type: 'number' },
    result: { type: 'string' },
  },
  stream: {
    type: 'stream',
    param: { type: 'null' },
    receive: { type: 'number' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe.each(['channel', 'stream'] as const)('%s receive pipe rejection', (type) => {
  test('observes writable teardown while the handler is still running', async () => {
    const started = defer<WritableStream<number>>()
    const release = defer<void>()
    const rejections: Array<unknown> = []
    const onRejection = (reason: unknown) => {
      rejections.push(reason)
    }
    const sent: Array<AnyServerPayloadOf<Protocol>> = []
    const handler = async ({ writable }: { writable: WritableStream<number> }) => {
      started.resolve(writable)
      await release.promise
      return 'OK'
    }
    const context: HandlerContext<Protocol> = {
      controllers: {},
      events: new EventEmitter<ServerEvents>(),
      handlers: { channel: handler, stream: handler },
      logger: getLogger(['enkaku', 'test']),
      send: async (payload) => {
        sent.push(payload)
      },
      signal: new AbortController().signal,
    }
    process.on('unhandledRejection', onRejection)
    const running =
      type === 'channel'
        ? handleChannel(
            context,
            createUnsignedToken({
              payload: { typ: 'channel', prc: 'channel', rid: '1', prm: null } as const,
            }),
          )
        : handleStream(
            context,
            createUnsignedToken({
              payload: { typ: 'stream', prc: 'stream', rid: '1', prm: null } as const,
            }),
          )

    try {
      const writable = await started.promise
      await writable.abort(new Error('receive channel torn down'))
      await setImmediate()

      expect(rejections).toEqual([])
      expect(sent).toEqual([])
      expect(context.controllers['1']).toBeDefined()

      release.resolve()
      await expect(running).resolves.toBeUndefined()
      expect(sent).toEqual([{ typ: 'result', rid: '1', val: 'OK' }])
      expect(context.controllers).toEqual({})
    } finally {
      release.resolve()
      try {
        await running
      } finally {
        process.off('unhandledRejection', onRejection)
      }
    }
  })
})
