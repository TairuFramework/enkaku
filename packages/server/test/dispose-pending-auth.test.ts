import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  'test/request': { type: 'request', result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('dispose with an in-flight auth check', () => {
  test('an auth-mode handler is not left running un-aborted after dispose() resolves', async () => {
    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    let handlerStarted = false
    let handlerSignal: AbortSignal | undefined
    const handler = vi.fn((ctx: { signal: AbortSignal }) => {
      handlerStarted = true
      handlerSignal = ctx.signal
      return new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
      })
    })
    const handlers = { 'test/request': handler } as unknown as ProcedureHandlers<Protocol>

    const gate = defer<void>()
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: serverSigner,
      accessRules: {
        '*': {
          allow: async () => {
            await gate.promise
            return true
          },
        },
      },
      transport: transports.server,
    })

    const requestMsg = await clientSigner.signToken({
      payload: {
        typ: 'request',
        prc: 'test/request',
        rid: 'r1',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(requestMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handlerStarted).toBe(false)

    const disposed = server.dispose()
    await new Promise((resolve) => setTimeout(resolve, 10))
    gate.resolve()
    await disposed

    await new Promise((resolve) => setTimeout(resolve, 50))

    expect({ started: handlerStarted, aborted: handlerSignal?.aborted ?? false }).toEqual({
      started: true,
      aborted: true,
    })

    await transports.dispose()
  })
})
