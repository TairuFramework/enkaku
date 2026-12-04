import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

describe('Server dispose timeout', () => {
  test('dispose completes within cleanup timeout even with stuck handlers', async () => {
    const protocol = {
      stuck: {
        type: 'request',
        result: { type: 'string' },
      },
    } as const satisfies ProtocolDefinition
    type Protocol = typeof protocol

    const handler = vi.fn(() => new Promise<string>(() => {}))
    const handlers = { stuck: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      requireAuth: false,
      handlers,
      transport: transports.server,
      limits: { cleanupTimeoutMs: 100 },
    })

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          prc: 'stuck',
          rid: 'r1',
        },
      }) as AnyClientMessageOf<Protocol>,
    )

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handler).toHaveBeenCalled()

    const start = Date.now()
    await server.dispose()
    const elapsed = Date.now() - start

    expect(elapsed).toBeLessThan(500)

    await transports.dispose()
  })
})
