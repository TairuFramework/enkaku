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

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK02' }),
        category: 'auth',
        messageType: 'send',
      }),
    )

    expect(receivedValues).toEqual([])

    expect(emitted.error.message).toContain('signed')
    expect(emitted.payload.rid).toBe('ch1')
    await transports.client.write(
      (await signer.signToken({
        payload: {
          typ: 'abort',
          rid: 'ch1',
          iat: Math.floor(Date.now() / 1000),
          jti: crypto.randomUUID(),
        },
      })) as AnyClientMessageOf<Protocol>,
    )
    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'ch1',
      code: 'EK10',
    })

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

    expect(receivedValues).toEqual([])
    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK02' }),
        category: 'auth',
        messageType: 'send',
      }),
    )

    expect(emitted.payload.rid).toBe('ch1')
    await transports.client.write(
      (await signer.signToken({
        payload: {
          typ: 'abort',
          rid: 'ch1',
          iat: Math.floor(Date.now() / 1000),
          jti: crypto.randomUUID(),
        },
      })) as AnyClientMessageOf<Protocol>,
    )
    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'ch1',
      code: 'EK10',
    })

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
