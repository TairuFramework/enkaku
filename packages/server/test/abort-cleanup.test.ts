import type {
  AnyClientMessageOf,
  AnyClientPayloadOf,
  AnyServerMessageOf,
  ProtocolDefinition,
} from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { expect, test, vi } from 'vitest'

import { serve } from '../src/index.js'

const protocol = {
  request: { type: 'request', result: { type: 'string' } },
  stream: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  channel: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition

type Protocol = typeof protocol

for (const type of ['request', 'stream', 'channel'] as const) {
  for (const reason of ['Stop', 'Close']) {
    test.each([false, true])(
      `${type} sends one terminal after ${reason} cleanup (failure: %s)`,
      async (fail) => {
        const cleaning = Promise.withResolvers<void>()
        const started = Promise.withResolvers<void>()
        const gate = Promise.withResolvers<void>()
        const transports = new DirectTransports<
          AnyServerMessageOf<Protocol>,
          AnyClientMessageOf<Protocol>
        >()
        const write = vi.spyOn(transports.server, 'write')
        const handler = async ({ signal }: { signal: AbortSignal }) => {
          const aborted = new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          )
          started.resolve()
          await aborted
          cleaning.resolve()
          await gate.promise
          if (fail) throw new Error('Failed after cleanup')
          return 'cleaned'
        }
        const server = serve<Protocol>({
          protocol,
          requireAuth: false,
          transport: transports.server,
          handlers: { request: handler, stream: handler, channel: handler },
        })
        try {
          const ended = server.events.once('handlerEnd')
          await transports.client.write(
            createUnsignedToken({
              payload: { typ: type, prc: type, rid: 'cleanup' } as AnyClientPayloadOf<Protocol>,
            }),
          )
          await started.promise
          await transports.client.write(
            createUnsignedToken({ payload: { typ: 'abort', rid: 'cleanup', rsn: reason } }),
          )
          await cleaning.promise
          expect(write).not.toHaveBeenCalled()
          gate.resolve()
          await ended
          expect(write).toHaveBeenCalledTimes(1)
          expect(write.mock.calls[0]?.[0].payload).toEqual(
            reason === 'Close'
              ? fail
                ? expect.objectContaining({
                    typ: 'error',
                    rid: 'cleanup',
                    code: 'EK01',
                    data: { reason: 'HANDLER_FAILED' },
                  })
                : { typ: 'result', rid: 'cleanup', val: 'cleaned' }
              : expect.objectContaining({
                  typ: 'error',
                  rid: 'cleanup',
                  code: 'EK10',
                  data: { reason: 'REQUEST_ABORTED' },
                }),
          )
        } finally {
          gate.resolve()
          await server.dispose()
          await transports.dispose()
        }
      },
    )
  }
}
