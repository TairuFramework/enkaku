import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  test: {
    type: 'event',
    data: { type: 'object' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('event rid generation', () => {
  test('the limiter bookkeeping rid for an event comes from the injected getRandomID, not Math.random()', async () => {
    const generatedIDs: Array<string> = []
    const getRandomID = vi.fn(() => {
      const id = `custom-id-${generatedIDs.length}`
      generatedIDs.push(id)
      return id
    })

    const handler = vi.fn()
    const handlers = { test: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      requireAuth: false,
      transport: transports.server,
      runtime: createRuntime({ getRandomID }),
    })

    const handlerStart = vi.fn()
    const handlerEnd = vi.fn()
    server.events.on('handlerStart', handlerStart)
    server.events.on('handlerEnd', handlerEnd)

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'event',
          prc: 'test',
          data: {},
        },
      }) as unknown as AnyClientMessageOf<Protocol>,
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(handler).toHaveBeenCalled()
    expect(handlerStart).toHaveBeenCalledTimes(1)
    const [startEvent] = handlerStart.mock.calls[0] as [{ rid: string }]

    expect(generatedIDs).toContain(startEvent.rid)

    expect(handlerEnd).toHaveBeenCalledTimes(1)
    const [endEvent] = handlerEnd.mock.calls[0] as [{ rid: string }]
    expect(endEvent.rid).toBe(startEvent.rid)

    await server.dispose()
    await transports.dispose()
  })
})
