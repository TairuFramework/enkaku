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

import { type ProcedureHandlers, Server, serve } from '../src/index.js'

const protocol = {
  test: {
    type: 'event',
    data: { type: 'object' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function settlesWithin<T>(promise: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function hostileTransport(settle: 'never' | 'immediate'): {
  transport: ServerTransportOf<Protocol>
  disposeCalls: () => number
} {
  let calls = 0
  let shared: Promise<void> | undefined
  const transport = {
    read: () => new Promise(() => {}),
    write: () => Promise.resolve(),
    dispose: () => {
      calls += 1
      shared ??= settle === 'never' ? new Promise<void>(() => {}) : Promise.resolve()
      return shared
    },
    events: new EventEmitter<TransportEvents>(),
  } as unknown as ServerTransportOf<Protocol>
  return { transport, disposeCalls: () => calls }
}

function observeTimers() {
  const timeout = vi.spyOn(globalThis, 'setTimeout')
  const interval = vi.spyOn(globalThis, 'setInterval')
  const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
  const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
  return {
    expectCleared(timeouts: number, intervals: number) {
      expect(timeout).toHaveBeenCalledTimes(timeouts)
      expect(interval).toHaveBeenCalledTimes(intervals)
      for (const result of timeout.mock.results) {
        expect(result.type).toBe('return')
        expect(clearTimeoutSpy).toHaveBeenCalledWith(result.value)
      }
      for (const result of interval.mock.results) {
        expect(result.type).toBe('return')
        expect(clearIntervalSpy).toHaveBeenCalledWith(result.value)
      }
    },
    restore() {
      timeout.mockRestore()
      interval.mockRestore()
      clearTimeoutSpy.mockRestore()
      clearIntervalSpy.mockRestore()
    },
  }
}

describe('a transport whose dispose() never settles cannot hang the server', () => {
  test('handle() AND dispose() both settle against a never-settling transport.dispose()', async () => {
    const { transport, disposeCalls } = hostileTransport('never')

    const server = new Server<Protocol>({
      handlers: { test: vi.fn() } as unknown as ProcedureHandlers<Protocol>,
      protocol,
      requireAuth: false,
      limits: { cleanupTimeoutMs: 100 },
    })

    const handling = server.handle(transport)
    let handleSettled = false
    void handling.then(() => {
      handleSettled = true
    })
    expect(server.activeTransportsCount).toBe(1)

    const disposeOutcome = await settlesWithin(
      server.dispose().then(() => 'disposed' as const),
      2000,
      'still-hanging' as const,
    )
    expect(disposeOutcome).toBe('disposed')

    await settlesWithin(handling, 500, undefined)
    expect(handleSettled).toBe(true)

    expect(disposeCalls()).toBeGreaterThan(0)
  })

  test('force disposal reaches every handled transport, even behind a hostile one', async () => {
    const hostile = hostileTransport('never')
    const healthy = hostileTransport('immediate')

    const server = new Server<Protocol>({
      handlers: { test: vi.fn() } as unknown as ProcedureHandlers<Protocol>,
      protocol,
      requireAuth: false,
      limits: { cleanupTimeoutMs: 100 },
    })

    server.handle(hostile.transport)
    server.handle(healthy.transport)
    expect(server.activeTransportsCount).toBe(2)

    const disposeOutcome = await settlesWithin(
      server.dispose().then(() => 'disposed' as const),
      2000,
      'still-hanging' as const,
    )
    expect(disposeOutcome).toBe('disposed')

    expect(healthy.disposeCalls()).toBeGreaterThan(0)
    expect(hostile.disposeCalls()).toBeGreaterThan(0)
  })
})

describe('no cleanup timer outlives the disposal that armed it', () => {
  test('a client hang-up leaves no armed timer behind', async () => {
    const Clients = 5
    const timers = observeTimers()
    const server = new Server<Protocol>({
      handlers: { test: vi.fn() } as unknown as ProcedureHandlers<Protocol>,
      protocol,
      requireAuth: false,
      limits: { cleanupTimeoutMs: 30_000 },
    })
    const all: Array<DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>> =
      []
    const handling: Array<Promise<void>> = []
    try {
      for (let i = 0; i < Clients; i++) {
        const transports = new DirectTransports<
          AnyServerMessageOf<Protocol>,
          AnyClientMessageOf<Protocol>
        >()
        all.push(transports)
        handling.push(server.handle(transports.server))
        await transports.client.write(
          createUnsignedToken({
            payload: {
              typ: 'event',
              prc: 'test',
              data: {},
            },
          }) as AnyClientMessageOf<Protocol>,
        )
      }
      expect(server.activeTransportsCount).toBe(Clients)

      for (const transports of all) {
        await transports.client.dispose()
      }
      await Promise.all(handling)

      expect(server.activeTransportsCount).toBe(0)
      timers.expectCleared(Clients, Clients)
    } finally {
      try {
        await server.dispose()
        for (const transports of all) {
          await transports.dispose()
        }
      } finally {
        timers.restore()
      }
    }
  })

  test('Server.dispose() leaves no armed timer behind', async () => {
    const timers = observeTimers()
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      requireAuth: false,
      handlers: { test: vi.fn() } as unknown as ProcedureHandlers<Protocol>,
      protocol,
      transport: transports.server,
      limits: { cleanupTimeoutMs: 30_000 },
    })
    try {
      await server.dispose()

      expect(server.activeTransportsCount).toBe(0)
      timers.expectCleared(2, 1)
    } finally {
      try {
        await server.dispose()
        await transports.dispose()
      } finally {
        timers.restore()
      }
    }
  })
})

describe('the disposal drain covers an event whose access check is still in flight', () => {
  test('dispose() does not resolve before an event access check completes', async () => {
    const eventProtocol = {
      'test/event': { type: 'event', data: { type: 'object' } },
    } as const satisfies ProtocolDefinition
    type EventProtocol = typeof eventProtocol

    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    let handlerStarted = false
    const handler = vi.fn(() => {
      handlerStarted = true
    })

    const gate = defer<void>()
    const transports = new DirectTransports<
      AnyServerMessageOf<EventProtocol>,
      AnyClientMessageOf<EventProtocol>
    >()
    const server = serve<EventProtocol>({
      handlers: { 'test/event': handler } as unknown as ProcedureHandlers<EventProtocol>,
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

    const eventMsg = await clientSigner.signToken({
      payload: {
        typ: 'event',
        prc: 'test/event',
        data: {},
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(eventMsg as unknown as AnyClientMessageOf<EventProtocol>)

    await sleep(20)
    expect(handlerStarted).toBe(false)

    const disposed = server.dispose()
    await sleep(10)
    gate.resolve()
    await disposed

    expect(handlerStarted).toBe(true)

    await transports.dispose()
  })
})
