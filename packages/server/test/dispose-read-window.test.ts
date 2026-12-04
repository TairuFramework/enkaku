import type {
  AnyClientMessageOf,
  AnyServerMessageOf,
  ProtocolDefinition,
  ServerTransportOf,
} from '@enkaku/protocol'
import { DirectTransports, type TransportEvents } from '@enkaku/transport'
import { createUnsignedToken, randomIdentity } from '@kokuin/token'
import { defer } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
import { describe, expect, test, vi } from 'vitest'

import type { AllowContext } from '../src/access-control.js'
import { type ProcedureHandlers, Server, serve } from '../src/index.js'

const protocol = {
  'test/slow': { type: 'request', result: { type: 'string' } },
  'test/second': { type: 'request', result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('messages arriving while dispose() is draining', () => {
  test('a message read mid-drain does not start a handler', async () => {
    const slowGate = defer<void>()
    const secondHandler = vi.fn(() => 'should never run')

    const handlers = {
      'test/slow': () => slowGate.promise,
      'test/second': secondHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({ handlers, requireAuth: false, transport: transports.server })

    const r1Started = server.events.once('handlerStart', {
      filter: (data) => data.rid === 'r1',
    })
    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          rid: 'r1',
          prc: 'test/slow',
        },
      }) as AnyClientMessageOf<Protocol>,
    )
    await r1Started

    const r1Aborted = server.events.once('handlerAbort', { filter: (data) => data.rid === 'r1' })
    const disposed = server.dispose()
    await r1Aborted

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          rid: 'r2',
          prc: 'test/second',
        },
      }) as AnyClientMessageOf<Protocol>,
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    slowGate.resolve()
    await disposed

    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(secondHandler).not.toHaveBeenCalled()

    await transports.dispose()
  })

  test('a message read after a replay-cache failure does not start a handler', async () => {
    const signer = randomIdentity()
    const secondHandler = vi.fn(() => 'should never run')
    const handlers = {
      'test/slow': () => 'first',
      'test/second': secondHandler,
    } as unknown as ProcedureHandlers<Protocol>

    let calls = 0
    const cache = {
      checkAndRecord: () => {
        calls += 1
        if (calls === 1) {
          throw new Error('replay cache exploded')
        }
        return true
      },
    }

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { '*': { allow: true } },
      transport: transports.server,
      replay: { cache },
      limits: { cleanupTimeoutMs: 500 },
    })

    const m1 = await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test/slow',
        rid: 'r1',
        aud: signer.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })

    const replayCacheFailed = server.events.once('transportError')
    await transports.client.write(m1 as unknown as AnyClientMessageOf<Protocol>)
    await replayCacheFailed
    expect(calls).toBe(1)

    const m2 = await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test/second',
        rid: 'r2',
        aud: signer.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(m2 as unknown as AnyClientMessageOf<Protocol>)
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(secondHandler).not.toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  })

  test('dispose() does not deadlock when the replay cache throws', async () => {
    const signer = randomIdentity()
    const handlers = {
      'test/slow': () => 'first',
      'test/second': () => 'second',
    } as unknown as ProcedureHandlers<Protocol>

    const cache = {
      checkAndRecord: () => {
        throw new Error('replay cache exploded')
      },
    }

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { '*': { allow: true } },
      transport: transports.server,
      replay: { cache },
      limits: { cleanupTimeoutMs: 30_000 },
    })

    const message = await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test/slow',
        rid: 'r1',
        aud: signer.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
    await new Promise((resolve) => setTimeout(resolve, 50))

    const outcome = await Promise.race([
      server.dispose().then(() => 'resolved'),
      new Promise((resolve) => setTimeout(() => resolve('deadlocked'), 2_000)),
    ])

    expect(outcome).toBe('resolved')

    await transports.dispose()
  }, 40_000)
})

describe('self-dispose routes leave the transport behind', () => {
  test('a replay-cache failure disposes its own transport once server.dispose() resolves', async () => {
    const signer = randomIdentity()
    const handlers = {
      'test/slow': () => 'first',
      'test/second': () => 'second',
    } as unknown as ProcedureHandlers<Protocol>

    const cache = {
      checkAndRecord: () => {
        throw new Error('replay cache exploded')
      },
    }

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { '*': { allow: true } },
      transport: transports.server,
      replay: { cache },
      limits: { cleanupTimeoutMs: 500 },
    })

    const message = await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test/slow',
        rid: 'r1',
        aud: signer.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    await server.dispose()

    const outcome = await Promise.race([
      transports.server.disposed.then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('not-disposed'), 300)),
    ])

    expect(outcome).toBe('disposed')

    await transports.dispose()
  })

  test('a peer hanging up (transport.read() returning done) disposes its own transport', async () => {
    const handlers = {
      'test/slow': () => 'first',
      'test/second': () => 'second',
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({ handlers, requireAuth: false, transport: transports.server })

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'request',
          rid: 'r1',
          prc: 'test/slow',
        },
      }) as AnyClientMessageOf<Protocol>,
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    await transports.client.dispose()

    const outcome = await Promise.race([
      transports.server.disposed.then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('not-disposed'), 300)),
    ])

    expect(outcome).toBe('disposed')

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(server.activeTransportsCount).toBe(0)

    await server.dispose()
  })

  test('a transport read error disposes its own transport', async () => {
    const failingTransport = {
      read: vi.fn(() => Promise.reject(new Error('read boom'))),
      write: vi.fn(() => Promise.resolve()),
      dispose: vi.fn(() => Promise.resolve()),
      events: new EventEmitter<TransportEvents>(),
    } as unknown as ServerTransportOf<Protocol>

    const server = new Server<Protocol>({
      handlers: {
        'test/slow': () => 'first',
        'test/second': () => 'second',
      } as unknown as ProcedureHandlers<Protocol>,
      protocol,
      requireAuth: false,
    })

    await server.handle(failingTransport)

    expect(failingTransport.dispose).toHaveBeenCalled()

    await server.dispose()
  })
})

describe('ordering: transport disposal must wait for the running-handler drain', () => {
  test('a handler still running when dispose() is called still delivers its reply', async () => {
    const protocol = {
      'gate/hold': { type: 'request', result: { type: 'string' } },
      'gate/reply': { type: 'request', result: { type: 'string' } },
    } as const satisfies ProtocolDefinition
    type GateProtocol = typeof protocol

    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    const authGate = defer<void>()
    const replyGate = defer<void>()

    const handlers = {
      'gate/hold': () => 'unused',
      'gate/reply': () => replyGate.promise.then(() => 'reply-value'),
    } as unknown as ProcedureHandlers<GateProtocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<GateProtocol>,
      AnyClientMessageOf<GateProtocol>
    >()
    const server = serve<GateProtocol>({
      handlers,
      identity: serverSigner,
      accessRules: {
        '*': {
          allow: async (ctx: AllowContext) => {
            if (ctx.procedure === 'gate/hold') {
              await authGate.promise
            }
            return true
          },
        },
      },
      transport: transports.server,
    })

    const holdMessage = await clientSigner.signToken({
      payload: {
        typ: 'request',
        prc: 'gate/hold',
        rid: 'r1',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(holdMessage as unknown as AnyClientMessageOf<GateProtocol>)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const replyMessage = await clientSigner.signToken({
      payload: {
        typ: 'request',
        prc: 'gate/reply',
        rid: 'r2',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(replyMessage as unknown as AnyClientMessageOf<GateProtocol>)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const disposed = server.dispose()
    await new Promise((resolve) => setTimeout(resolve, 20))

    replyGate.resolve()

    const response = await Promise.race([
      transports.client.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), 300),
      ),
    ])

    expect(response.value?.payload.typ).toBe('result')
    expect(response.value?.payload.rid).toBe('r2')
    expect((response.value?.payload as Record<string, unknown> | undefined)?.val).toBe(
      'reply-value',
    )

    authGate.resolve()
    await disposed

    await transports.dispose()
  })
})
