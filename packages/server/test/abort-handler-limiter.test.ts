import {
  type AnyClientMessageOf,
  type AnyServerMessageOf,
  ErrorCodes,
  type ProtocolDefinition,
} from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  slow: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('requestAborted releases the handler slot exactly once', () => {
  test('freed slot admits exactly one more handler, not two', async () => {
    const resolvers = new Map<string, () => void>()
    const started: Array<string> = []
    const handler = vi.fn((ctx) => {
      started.push(ctx.param as string)
      return new Promise<string>((resolve) => {
        resolvers.set(ctx.param as string, () => resolve('done'))
        ctx.signal.addEventListener('abort', () => resolve('aborted'))
      })
    })
    const handlers = { slow: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      requireAuth: false,
      handlers,
      transport: transports.server,
      limits: { maxConcurrentHandlers: 2, maxControllers: 10 },
    })

    const limitErrors = vi.fn()
    server.events.on('handlerError', (event) => {
      if (event.category === 'limit') {
        limitErrors(event)
      }
    })

    await transports.client.write(
      createUnsignedToken({ payload: { typ: 'request', prc: 'slow', rid: 'k', prm: 'K' } }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toEqual(['K'])

    await transports.client.write(
      createUnsignedToken({ payload: { typ: 'request', prc: 'slow', rid: 'a', prm: 'A' } }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toEqual(['K', 'A'])

    await transports.server.events.emit('requestAborted', {
      rid: 'a',
      reason: 'ClientDisconnected',
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    await transports.client.write(
      createUnsignedToken({ payload: { typ: 'request', prc: 'slow', rid: 'b', prm: 'B' } }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toEqual(['K', 'A', 'B'])

    await transports.client.write(
      createUnsignedToken({ payload: { typ: 'request', prc: 'slow', rid: 'c', prm: 'C' } }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(started).toEqual(['K', 'A', 'B'])
    expect(limitErrors).toHaveBeenCalledTimes(1)
    const [limitEvent] = limitErrors.mock.calls[0] as [{ error: { code: string; message: string } }]
    expect(limitEvent.error.code).toBe(ErrorCodes.HANDLER_LIMIT)
    expect(limitEvent.error.message).toBe('Server handler limit reached')

    resolvers.get('K')?.()
    resolvers.get('B')?.()
    await server.dispose()
    await transports.dispose()
  })
})
