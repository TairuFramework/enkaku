import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { EventEmitter } from '@sozai/event'
import { describe, expect, test, vi } from 'vitest'

import { safeWrite } from '../src/safe-write.js'
import type { ServerEvents } from '../src/types.js'

function fakeTransport(behaviour: 'ok' | 'closed' | 'boom') {
  return {
    write: vi.fn(async () => {
      if (behaviour === 'closed') {
        throw new TypeError('Invalid state: WritableStream is closed')
      }
      if (behaviour === 'boom') {
        throw new Error('non-benign')
      }
    }),
  }
}

function fakeCtx(overrides: Partial<Record<string, unknown>> = {}) {
  const events = new EventEmitter<ServerEvents>()
  const controllers: Record<string, AbortController> = {}
  const abortController = new AbortController()
  return {
    controllers,
    events,
    logger: {
      debug: () => {},
      trace: () => {},
      warn: () => {},
    } as unknown as import('@sozai/log').Logger,
    signal: abortController.signal,
    ...overrides,
  }
}

describe('safeWrite', () => {
  test.each([true, false])('selects embedding for shortIssuer %s', async (shortIssuer) => {
    type Protocol = { echo: { type: 'request'; result: { type: 'string' } } }
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const identity = randomIdentity()
    const sign = vi.spyOn(identity, 'signToken')
    const reply = { procedure: 'echo', signatureVerified: true, jti: 'j', shortIssuer }
    const write = safeWrite<Protocol>({
      transport: transports.server,
      identity,
      signReply: true,
      reply,
      payload: { typ: 'result', rid: 'r', val: 'ok' },
      ctx: { ...fakeCtx(), controllers: {}, handlers: { echo: () => 'ok' }, send: async () => {} },
    })
    await transports.client.read()
    await write
    await transports.dispose()
    if (shortIssuer) expect(sign.mock.calls[0]?.[0]).toHaveProperty('embedLongForm', false)
    else expect(sign.mock.calls[0]?.[0]).not.toHaveProperty('embedLongForm')
  })

  test.each([
    ['writeFailed', 'boom', false, false],
    ['writeFailed', 'boom', false, true],
    ['writeDropped', 'closed', true, false],
    ['writeDropped', 'closed', true, true],
  ] as const)(
    'logs a failing %s listener and settles',
    async (name, behaviour, disposing, redacted) => {
      const ctx = fakeCtx({
        ...(disposing ? { signal: AbortSignal.abort() } : {}),
        ...(redacted ? { redact: () => false } : {}),
      })
      const warn = vi.spyOn(ctx.logger, 'warn')
      const controller = new AbortController()
      ctx.controllers.one = controller
      const cause = new Error('listener')
      ctx.events.on(name, () => {
        throw cause
      })

      await safeWrite({
        transport: fakeTransport(behaviour) as never,
        payload: { typ: 'result' } as never,
        rid: 'one',
        ctx: ctx as never,
      })

      if (redacted) {
        expect(warn).toHaveBeenCalledWith('listener for {event} failed: {name}', {
          event: name,
          name: 'Error',
        })
      } else {
        expect(warn).toHaveBeenCalledWith('listener for {event} failed', { event: name, cause })
      }
      expect(controller.signal.aborted).toBe(!disposing)
    },
  )

  test('succeeds and emits nothing on clean write', async () => {
    const transport = fakeTransport('ok') as never
    const ctx = fakeCtx()
    const dropped = vi.fn()
    ctx.events.on('writeDropped', dropped)

    await safeWrite({
      transport,
      payload: { typ: 'result' } as never,
      ctx: ctx as never,
    })

    expect(dropped).not.toHaveBeenCalled()
  })

  test('swallows benign errors when disposing and emits writeDropped', async () => {
    const transport = fakeTransport('closed') as never
    const abortController = new AbortController()
    abortController.abort()
    const ctx = fakeCtx({ signal: abortController.signal })
    const dropped = vi.fn()
    ctx.events.on('writeDropped', dropped)

    await expect(
      safeWrite({
        transport,
        payload: { typ: 'result' } as never,
        rid: 'r1',
        ctx: ctx as never,
      }),
    ).resolves.toBeUndefined()

    expect(dropped).toHaveBeenCalledWith(
      expect.objectContaining({ rid: 'r1', reason: 'disposing' }),
    )
  })

  test("swallows benign errors when controller aborted with 'Close'", async () => {
    const transport = fakeTransport('closed') as never
    const controller = new AbortController()
    controller.abort('Close')
    const ctx = fakeCtx({ controllers: { r1: controller as never } })
    const dropped = vi.fn()
    ctx.events.on('writeDropped', dropped)

    await expect(
      safeWrite({
        transport,
        payload: { typ: 'result' } as never,
        rid: 'r1',
        ctx: ctx as never,
      }),
    ).resolves.toBeUndefined()

    expect(dropped).toHaveBeenCalledWith(expect.objectContaining({ rid: 'r1', reason: 'aborted' }))
  })

  test('does not swallow when controller aborted with a non-benign reason', async () => {
    const transport = fakeTransport('closed') as never
    const controller = new AbortController()
    controller.abort('Timeout')
    const ctx = fakeCtx({ controllers: { r1: controller as never } })
    const writeFailed = vi.fn()
    const dropped = vi.fn()
    ctx.events.on('writeFailed', writeFailed)
    ctx.events.on('writeDropped', dropped)

    await safeWrite({
      transport,
      payload: { typ: 'result' } as never,
      rid: 'r1',
      ctx: ctx as never,
    })

    expect(dropped).not.toHaveBeenCalled()
    expect(writeFailed).toHaveBeenCalledWith(expect.objectContaining({ rid: 'r1' }))
  })

  test('emits writeFailed and aborts the controller on non-benign errors', async () => {
    const transport = fakeTransport('boom') as never
    const controller = new AbortController()
    const ctx = fakeCtx({ controllers: { r1: controller as never } })
    const writeFailed = vi.fn()
    ctx.events.on('writeFailed', writeFailed)

    await safeWrite({
      transport,
      payload: { typ: 'result' } as never,
      rid: 'r1',
      ctx: ctx as never,
    })

    expect(writeFailed).toHaveBeenCalledWith(expect.objectContaining({ rid: 'r1' }))
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toBe('Transport')
  })
})
