import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, randomIdentity } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('Channel send authorization', () => {
  test('send to non-existent channel is ignored', async () => {
    const receivedValues: Array<unknown> = []
    const handler = vi.fn(async (ctx) => {
      for await (const value of ctx.readable) {
        receivedValues.push(value)
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      requireAuth: false,
      handlers,
      transport: transports.server,
    })

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'send',
          prc: 'chat',
          rid: 'unknown',
          val: 'hello',
        },
      }) as unknown as AnyClientMessageOf<Protocol>,
    )

    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(receivedValues).toEqual([])

    await server.dispose()
    await transports.dispose()
  })

  test('send messages require signing in non-public mode', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 300
    const signer = randomIdentity()
    const receivedValues: Array<unknown> = []

    const handler = vi.fn(async (ctx) => {
      for await (const value of ctx.readable) {
        receivedValues.push(value)
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { chat: { allow: true } },
      transport: transports.server,
    })
    const handlerErrorEvent = server.events.once('handlerError')

    const channelMsg = await signer.signToken({
      payload: {
        typ: 'channel',
        aud: signer.id,
        prc: 'chat',
        rid: 'ch1',
        prm: undefined,
        exp: expiresAt,
      } as const,
    })
    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'send',
          prc: 'chat',
          rid: 'ch1',
          val: 'unauthorized',
        },
      }) as unknown as AnyClientMessageOf<Protocol>,
    )

    const errorMsg = await transports.client.read()
    expect(errorMsg.value?.payload.typ).toBe('error')
    expect(errorMsg.value?.payload.rid).toBe('ch1')
    expect((errorMsg.value?.payload as Record<string, unknown> | undefined)?.msg).toContain(
      'signed',
    )

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
        category: 'auth',
        messageType: 'send',
      }),
    )

    expect(receivedValues).toEqual([])

    await server.dispose()
    await transports.dispose()
  })

  test('signed send from channel owner succeeds in non-public mode', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 300
    const signer = randomIdentity()
    const receivedValues: Array<unknown> = []

    const handler = vi.fn(async (ctx) => {
      for await (const value of ctx.readable) {
        receivedValues.push(value)
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { chat: { allow: true } },
      transport: transports.server,
    })

    const channelMsg = await signer.signToken({
      payload: {
        typ: 'channel',
        aud: signer.id,
        prc: 'chat',
        rid: 'ch1',
        prm: undefined,
        exp: expiresAt,
      } as const,
    })
    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    const sendMsg = await signer.signToken({
      payload: {
        typ: 'send',
        prc: 'chat',
        rid: 'ch1',
        val: 'hello from owner',
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(sendMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(receivedValues).toContain('hello from owner')

    await server.dispose()
    await transports.dispose()
  })

  test('signed send from different identity is rejected in non-public mode', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 300
    const signer = randomIdentity()
    const otherIdentity = randomIdentity()
    const receivedValues: Array<unknown> = []

    const handler = vi.fn(async (ctx) => {
      for await (const value of ctx.readable) {
        receivedValues.push(value)
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      handlers,
      identity: signer,
      accessRules: { chat: { allow: true } },
      transport: transports.server,
    })
    const handlerErrorEvent = server.events.once('handlerError')

    const channelMsg = await signer.signToken({
      payload: {
        typ: 'channel',
        aud: signer.id,
        prc: 'chat',
        rid: 'ch1',
        prm: undefined,
        exp: expiresAt,
      } as const,
    })
    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    const sendMsg = await otherIdentity.signToken({
      payload: {
        typ: 'send',
        prc: 'chat',
        rid: 'ch1',
        val: 'hello from intruder',
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    await transports.client.write(sendMsg as unknown as AnyClientMessageOf<Protocol>)

    const errorMsg = await transports.client.read()
    expect(errorMsg.value?.payload.typ).toBe('error')
    expect(errorMsg.value?.payload.rid).toBe('ch1')

    expect(receivedValues).toEqual([])

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
        category: 'auth',
        messageType: 'send',
      }),
    )

    await server.dispose()
    await transports.dispose()
  })

  test('send messages work without auth check in public mode', async () => {
    const receivedValues: Array<unknown> = []

    const handler = vi.fn(async (ctx) => {
      for await (const value of ctx.readable) {
        receivedValues.push(value)
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const server = serve<Protocol>({
      requireAuth: false,
      handlers,
      transport: transports.server,
    })

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'channel',
          prc: 'chat',
          rid: 'ch1',
          prm: undefined,
        },
      }) as unknown as AnyClientMessageOf<Protocol>,
    )

    await new Promise((resolve) => setTimeout(resolve, 50))

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'send',
          prc: 'chat',
          rid: 'ch1',
          val: 'hello public',
        },
      }) as unknown as AnyClientMessageOf<Protocol>,
    )

    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(receivedValues).toContain('hello public')

    await server.dispose()
    await transports.dispose()
  })
})

test.each<['send' | 'abort', string, string]>([
  ['send', 'valid', 'EK03'],
  ['abort', 'valid', 'EK03'],
  ['send', 'altered', 'EK04'],
  ['abort', 'altered', 'EK04'],
])('expired %s with %s signature returns %s', async (typ, signature, code) => {
  const signer = randomIdentity()
  const handler = vi.fn()
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const server = serve<Protocol>({
    identity: signer,
    handlers: { chat: handler },
    transport: transports.server,
  })
  const claims = { rid: 'expired', aud: signer.id, exp: Math.floor(Date.now() / 1000) - 60 }
  const payload =
    typ === 'send' ? ({ ...claims, typ, prc: 'chat', val: 'hello' } as const) : { ...claims, typ }
  const message = await signer.signToken({ payload })

  if (signature === 'altered') {
    message.signature = (message.signature.startsWith('A') ? 'B' : 'A') + message.signature.slice(1)
  }

  const event = server.events.once('handlerError')

  await transports.client.write(message)
  const response = await transports.client.read()

  const expected =
    signature === 'altered'
      ? { code, data: { reason: 'ACCESS_DENIED' } }
      : { code, msg: 'Token expired', data: { reason: 'TOKEN_EXPIRED' } }

  expect(response.value?.payload).toMatchObject(expected)
  expect(response.value?.payload).not.toHaveProperty('cause')
  expect(await event).toMatchObject({ category: 'auth', messageType: typ, error: { code } })
  expect(handler).not.toHaveBeenCalled()

  await server.dispose()
  await transports.dispose()
})
