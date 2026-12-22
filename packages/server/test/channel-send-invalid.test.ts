import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { ErrorCodes } from '@enkaku/protocol'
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

describe('Invalid channel send', () => {
  test('replies EK08 and emits invalidMessage for a send with an invalid value', async () => {
    const handler = vi.fn(async (ctx: { readable: ReadableStream<string> }) => {
      for await (const _value of ctx.readable) {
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
      protocol,
      transport: transports.server,
    })

    const invalidEvents: Array<unknown> = []
    server.events.on('invalidMessage', (event) => {
      invalidEvents.push(event)
    })

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'channel',
          prc: 'chat',
          rid: 'c1',
        },
      }) as unknown as AnyClientMessageOf<Protocol>,
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    await transports.client.write(
      createUnsignedToken({
        payload: {
          typ: 'send',
          prc: 'chat',
          rid: 'c1',
          val: 123,
        },
      }) as unknown as AnyClientMessageOf<Protocol>,
    )

    const response = await transports.client.read()
    expect(response.value?.payload.typ).toBe('error')
    expect(response.value?.payload.rid).toBe('c1')
    expect((response.value?.payload as Record<string, unknown> | undefined)?.code).toBe('EK08')
    expect(invalidEvents.length).toBe(1)

    await server.dispose()
    await transports.dispose()
  })
})

test.each(['invalid', 'oversized'] as const)('%s messages only answer the opener', async (kind) => {
  const identity = randomIdentity()
  const owner = randomIdentity()
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const gate = Promise.withResolvers<string>()
  const server = serve<Protocol>({
    protocol,
    transport: transports.server,
    identity,
    handlers: { chat: () => gate.promise },
    accessRules: { '*': { allow: true } },
    limits: { maxMessageSize: 4096 },
  })
  async function send(typ: string, signer = owner) {
    const val = kind === 'invalid' ? 42 : 'x'.repeat(5000)
    const token = await signer.signToken({
      payload: {
        typ,
        rid: 'a',
        ...(typ === 'abort'
          ? { rsn: val }
          : { prc: typ === 'request' && kind === 'invalid' ? 'missing' : 'chat' }),
        aud: identity.id,
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomUUID(),
        ...(typ === 'send' ? { val } : typ === 'request' ? { prm: val } : {}),
      },
    })
    await transports.client.write(token as AnyClientMessageOf<Protocol>)
  }
  try {
    const start = server.events.once('handlerStart')
    await send('channel')
    await start
    await send('request', randomIdentity())
    await send('abort', randomIdentity())
    await send('send', randomIdentity())
    await send('send')
    expect((await transports.client.read()).value?.payload).toMatchObject({
      code: kind === 'invalid' ? ErrorCodes.INVALID_MESSAGE : ErrorCodes.MESSAGE_TOO_LARGE,
    })
    gate.resolve('done')
    expect((await transports.client.read()).value?.payload).toMatchObject({ val: 'done' })
  } finally {
    gate.resolve('done')
    await server.dispose()
    await transports.dispose()
  }
})
