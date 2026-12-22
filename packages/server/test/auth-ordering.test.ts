import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import * as calls from '../src/call-message.js'
import { type AllowContext, type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('auth-mode message ordering', () => {
  test('a send arriving behind its channel open is not dropped', async () => {
    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    const receivedValues: Array<unknown> = []
    const handler = vi.fn(async (ctx: { readable: ReadableStream<unknown> }) => {
      const reader = ctx.readable.getReader()
      while (true) {
        const next = await reader.read()
        if (next.done) {
          break
        }
        receivedValues.push(next.value)
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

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

    const channelMsg = await clientSigner.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'c1',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    const sendMsg = await clientSigner.signToken({
      payload: {
        typ: 'send',
        prc: 'chat',
        rid: 'c1',
        val: 'hello',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })

    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
    await transports.client.write(sendMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 20))
    gate.resolve()

    await vi.waitFor(() => expect(receivedValues).toEqual(['hello']), { timeout: 2000 })

    await server.dispose()
    await transports.dispose()
  })

  test('multiple sends for one rid queue in arrival order behind auth', async () => {
    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    const received: Array<unknown> = []
    const handler = vi.fn(async (ctx: { readable: ReadableStream<unknown> }) => {
      const reader = ctx.readable.getReader()
      while (true) {
        const next = await reader.read()
        if (next.done) {
          break
        }
        received.push(next.value)
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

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

    const channelMsg = await clientSigner.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'c1',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    const sendMsgs = await Promise.all(
      ['one', 'two', 'three'].map((val) =>
        clientSigner.signToken({
          payload: {
            typ: 'send',
            prc: 'chat',
            rid: 'c1',
            val,
            aud: serverSigner.id,
            iat: Math.floor(Date.now() / 1000),
          } as const,
        }),
      ),
    )

    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
    for (const sendMsg of sendMsgs) {
      await transports.client.write(sendMsg as unknown as AnyClientMessageOf<Protocol>)
    }

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(received).toEqual([])

    gate.resolve()

    await vi.waitFor(() => expect(received).toEqual(['one', 'two', 'three']), { timeout: 2000 })

    await server.dispose()
    await transports.dispose()
  })

  test('a blocked channel auth does not stall messages for other rids', async () => {
    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    const receivedByRID: Record<string, Array<unknown>> = { c1: [], c2: [] }
    const handler = vi.fn(
      async (ctx: { readable: ReadableStream<unknown>; message: { payload: { rid: string } } }) => {
        const rid = ctx.message.payload.rid
        const reader = ctx.readable.getReader()
        while (true) {
          const next = await reader.read()
          if (next.done) {
            break
          }
          receivedByRID[rid]?.push(next.value)
        }
        return 'done'
      },
    )
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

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
          allow: async ({ payload }: AllowContext) => {
            if ((payload as { rid?: string }).rid === 'c1') {
              await gate.promise
            }
            return true
          },
        },
      },
      transport: transports.server,
    })

    const write = async (payload: Record<string, unknown>) => {
      const message = await clientSigner.signToken({
        payload: {
          ...payload,
          aud: serverSigner.id,
          iat: Math.floor(Date.now() / 1000),
        } as {
          typ: string
          aud: string
          iat: number
        },
      })
      await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
    }

    await write({ typ: 'channel', prc: 'chat', rid: 'c1' })
    await write({ typ: 'send', prc: 'chat', rid: 'c1', val: 'blocked' })
    await write({ typ: 'channel', prc: 'chat', rid: 'c2' })
    await write({ typ: 'send', prc: 'chat', rid: 'c2', val: 'free' })

    await vi.waitFor(() => expect(receivedByRID.c2).toEqual(['free']), { timeout: 2000 })
    expect(receivedByRID.c1).toEqual([])

    gate.resolve()
    await vi.waitFor(() => expect(receivedByRID.c1).toEqual(['blocked']), { timeout: 2000 })

    await server.dispose()
    await transports.dispose()
  })

  test('a send for a channel whose auth failed is still dropped', async () => {
    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    const receivedValues: Array<unknown> = []
    const handler = vi.fn(async (ctx: { readable: ReadableStream<unknown> }) => {
      const reader = ctx.readable.getReader()
      while (true) {
        const next = await reader.read()
        if (next.done) {
          break
        }
        receivedValues.push(next.value)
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
      identity: serverSigner,
      accessRules: { '*': { allow: async () => false } },
      transport: transports.server,
    })

    const channelMsg = await clientSigner.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'c1',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })
    const sendMsg = await clientSigner.signToken({
      payload: {
        typ: 'send',
        prc: 'chat',
        rid: 'c1',
        val: 'hello',
        aud: serverSigner.id,
        iat: Math.floor(Date.now() / 1000),
      } as const,
    })

    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)
    await transports.client.write(sendMsg as unknown as AnyClientMessageOf<Protocol>)
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(receivedValues).toEqual([])
    expect(handler).not.toHaveBeenCalled()

    const reply = await transports.client.read()
    expect(reply.done).toBe(false)
    expect(reply.value?.payload).toMatchObject({
      typ: 'error',
      rid: 'c1',
      code: 'EK04',
      data: { reason: 'ACCESS_DENIED' },
      msg: 'Access denied',
    })

    await server.dispose()
    await transports.dispose()
  })

  test('distinct rids still verify concurrently', async () => {
    const serverSigner = randomIdentity()
    const clientSigner = randomIdentity()

    let concurrent = 0
    let maxConcurrent = 0
    const gate = defer<void>()

    const handlers = {
      chat: vi.fn(async () => 'done'),
    } as unknown as ProcedureHandlers<Protocol>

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
            concurrent += 1
            maxConcurrent = Math.max(maxConcurrent, concurrent)
            await gate.promise
            concurrent -= 1
            return true
          },
        },
      },
      transport: transports.server,
    })

    for (const rid of ['c1', 'c2', 'c3']) {
      const msg = await clientSigner.signToken({
        payload: {
          typ: 'channel',
          prc: 'chat',
          rid,
          aud: serverSigner.id,
          iat: Math.floor(Date.now() / 1000),
        } as const,
      })
      await transports.client.write(msg as unknown as AnyClientMessageOf<Protocol>)
    }

    try {
      await vi.waitFor(() => expect(maxConcurrent).toBe(3), { timeout: 2000 })
    } finally {
      gate.resolve()
    }

    await server.dispose()
    await transports.dispose()
  })
})

test.each(['send', 'abort'] as const)('hides verification details for a later %s', async (typ) => {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const identity = randomIdentity()
  const server = serve<Protocol>({
    identity,
    handlers: { chat: async () => 'done' },
    transport: transports.server,
  })
  const payload =
    typ === 'send'
      ? { typ, rid: 'c1', prc: 'chat', val: 'hello' }
      : { typ, rid: 'c1', rsn: 'Close' }
  const message = await identity.signToken({ payload })
  const verify = vi
    .spyOn(calls, 'verifyCallMessage')
    .mockRejectedValueOnce(new Error('private verification detail'))

  const failure = server.events.once('handlerError')
  const writes = vi.spyOn(transports.server, 'write')
  try {
    await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
    const { error } = await failure

    expect(verify).toHaveBeenCalledOnce()
    expect(writes).not.toHaveBeenCalled()
    expect(error).toMatchObject({
      code: 'EK04',
      message: 'Access denied',
      data: { reason: 'ACCESS_DENIED' },
    })
  } finally {
    verify.mockRestore()
    await server.dispose()
    await transports.dispose()
  }
})
