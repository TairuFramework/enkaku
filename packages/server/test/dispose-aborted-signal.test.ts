import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  test: {
    type: 'event',
    data: { type: 'object' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('Server external signal', () => {
  test('a signal already aborted before construction still disposes the server', async () => {
    const controller = new AbortController()
    controller.abort()

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      requireAuth: false,
      handlers: { test: vi.fn() } as unknown as ProcedureHandlers<Protocol>,
      protocol,
      transport: transports.server,
      signal: controller.signal,
    })

    const disposing = vi.fn()
    const disposed = vi.fn()
    server.events.on('disposing', disposing)
    server.events.on('disposed', disposed)

    await server.disposed

    expect(disposing).toHaveBeenCalledTimes(1)
    expect(disposed).toHaveBeenCalledTimes(1)

    await transports.server.disposed

    await transports.dispose()
  })
})
