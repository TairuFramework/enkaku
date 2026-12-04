import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

describe('Server resource limits', () => {
  test('rejects requests when controller limit reached', async () => {
    const protocol = {
      slow: {
        type: 'request',
        result: { type: 'string' },
      },
    } as const satisfies ProtocolDefinition
    type Protocol = typeof protocol

    const handlerCalls: Array<string> = []
    const resolvers = new Map<string, () => void>()

    const handler = vi.fn((ctx) => {
      const rid = ctx.message.payload.rid
      handlerCalls.push(rid)
      return new Promise<string>((resolve) => {
        resolvers.set(rid, () => resolve('done'))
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
      limits: { maxControllers: 2 },
    })

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          prc: 'slow',
          rid: 'r1',
        },
      }) as AnyClientMessageOf<Protocol>,
    )
    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          prc: 'slow',
          rid: 'r2',
        },
      }) as AnyClientMessageOf<Protocol>,
    )
    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          prc: 'slow',
          rid: 'r3',
        },
      }) as AnyClientMessageOf<Protocol>,
    )

    const r3Error = await transports.client.read()
    expect(r3Error.value?.payload.typ).toBe('error')
    expect(r3Error.value?.payload.rid).toBe('r3')
    expect((r3Error.value?.payload as Record<string, unknown> | undefined)?.msg).toContain('limit')

    expect(handlerCalls).toEqual(['r1', 'r2'])

    resolvers.get('r1')?.()
    resolvers.get('r2')?.()

    await server.dispose()
    await transports.dispose()
  })

  test('enforces concurrent handler limit', async () => {
    const protocol = {
      tracked: {
        type: 'request',
        param: { type: 'string' },
        result: { type: 'string' },
      },
    } as const satisfies ProtocolDefinition
    type Protocol = typeof protocol

    const handlerStarts: Array<string> = []
    const resolvers = new Map<string, () => void>()

    const handler = vi.fn((ctx) => {
      handlerStarts.push(ctx.param)
      return new Promise<string>((resolve) => {
        resolvers.set(ctx.param, () => resolve(ctx.param))
        ctx.signal.addEventListener('abort', () => resolve('aborted'))
      })
    })
    const handlers = { tracked: handler } as unknown as ProcedureHandlers<Protocol>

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

    await transports.client.write(
      createUnsignedToken({ payload: { typ: 'request', prc: 'tracked', rid: 'r1', prm: 'first' } }),
    )
    await transports.client.write(
      createUnsignedToken({
        payload: { typ: 'request', prc: 'tracked', rid: 'r2', prm: 'second' },
      }),
    )
    await transports.client.write(
      createUnsignedToken({ payload: { typ: 'request', prc: 'tracked', rid: 'r3', prm: 'third' } }),
    )

    const r3Error = await transports.client.read()
    expect(r3Error.value?.payload.typ).toBe('error')
    expect(r3Error.value?.payload.rid).toBe('r3')
    expect((r3Error.value?.payload as Record<string, unknown> | undefined)?.msg).toContain(
      'handler limit',
    )

    expect(handlerStarts).toEqual(['first', 'second'])

    resolvers.get('first')?.()
    resolvers.get('second')?.()

    await server.dispose()
    await transports.dispose()
  })
})
