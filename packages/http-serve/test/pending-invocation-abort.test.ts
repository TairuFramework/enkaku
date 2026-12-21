import type { ProtocolDefinition } from '@enkaku/protocol'
import type { InvocationContext } from '@enkaku/server'
import { Server } from '@enkaku/server'
import { randomIdentity } from '@kokuin/token'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { createServerBridge, ServerTransport } from '../src/index.js'

const protocol = {
  ping: { type: 'request', result: { type: 'string' } },
  probe: { type: 'request', result: { type: 'string' } },
  watch: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
} as const satisfies ProtocolDefinition

test.each([false, true])('unary disconnect cancels a pending hook (auth=%s)', async (auth) => {
  await checkCancellation('request', auth)
})

test.each([false, true])('SSE session drop cancels a pending hook (auth=%s)', async (auth) => {
  await checkCancellation('stream', auth)
})

async function checkCancellation(typ: 'request' | 'stream', auth: boolean) {
  const gate = defer<void>()
  const entered = defer<InvocationContext>()
  const identity = randomIdentity()
  const caller = randomIdentity()
  const handler = vi.fn(() => 'done')
  const transport = new ServerTransport<typeof protocol>({ maxSessionBufferBytes: 256 })
  const server = new Server<typeof protocol>({
    protocol,
    handlers: { ping: handler, watch: handler, probe: () => 'ready' },
    onInvocation: async (ctx) => {
      if (ctx.rid === 'pending') {
        entered.resolve(ctx)
        await gate.promise
      }
    },
    ...(auth ? { identity, accessRules: { '*': { allow: true } } } : { requireAuth: false }),
  })
  server.handle(transport)
  const abort = new AbortController()
  const message = await caller.signToken({
    payload: {
      typ,
      rid: 'pending',
      prc: typ === 'request' ? 'ping' : 'watch',
      aud: identity.id,
      iat: Math.floor(Date.now() / 1000),
    },
  })
  const pending = transport.fetch(
    new Request('http://localhost/', {
      method: 'POST',
      body: JSON.stringify(message),
      signal: abort.signal,
    }),
  )
  try {
    const ctx = await entered.promise
    expect(ctx.signal.aborted).toBe(false)
    if (typ === 'request') {
      abort.abort()
      expect((await pending).status).toBe(499)
    } else {
      expect((await pending).status).toBe(200)
      await transport.write({
        header: { typ: 'JWT', alg: 'none' },
        payload: { typ: 'receive', rid: 'pending', val: 'x'.repeat(300) },
      })
    }
    expect(ctx.signal.aborted).toBe(true)
    expect(ctx.signal.reason).toBe(typ === 'request' ? 'ClientDisconnected' : 'SessionClosed')
    gate.resolve()
    const probe = await caller.signToken({
      payload: {
        typ: 'request',
        rid: 'probe',
        prc: 'probe',
        aud: identity.id,
        iat: Math.floor(Date.now() / 1000),
      },
    })
    const response = await transport.fetch(
      new Request('http://localhost/', {
        method: 'POST',
        body: JSON.stringify(probe),
      }),
    )
    expect((await response.json()).payload).toMatchObject({ typ: 'result', val: 'ready' })
    expect(handler).not.toHaveBeenCalled()
  } finally {
    gate.resolve()
    await server.dispose()
    await transport.dispose()
    await pending
  }
}

function post(rid = 'a', signal?: AbortSignal) {
  return new Request('http://localhost/', {
    method: 'POST',
    signal,
    body: JSON.stringify({
      header: { typ: 'JWT', alg: 'none' },
      payload: { typ: 'request', prc: 'ping', rid },
    }),
  })
}

test.each(['timeout', 'disconnect', 'drop'] as const)('reserves held ID after %s', async (mode) => {
  const transport = new ServerTransport<typeof protocol>({
    requestTimeoutMs: mode === 'timeout' ? 100 : undefined,
    maxInflightRequests: 1,
    maxSessionBufferBytes: 256,
  })
  const gate = Promise.withResolvers<string>()
  const started = Promise.withResolvers<AbortSignal>()
  const handler = vi.fn(({ signal }: { signal: AbortSignal }) => {
    started.resolve(signal)
    return gate.promise
  })
  const server = new Server<typeof protocol>({
    protocol,
    requireAuth: false,
    handlers: { ping: handler, watch: handler, probe: handler },
  })
  server.handle(transport)
  const abort = new AbortController()
  const first = transport.fetch(
    mode === 'drop'
      ? new Request('http://localhost/', {
          method: 'POST',
          body: JSON.stringify({
            header: { typ: 'JWT', alg: 'none' },
            payload: { typ: 'stream', rid: 'a', prc: 'watch' },
          }),
        })
      : post('a', abort.signal),
  )
  try {
    const signal = await started.promise
    if (mode === 'disconnect') abort.abort()
    expect((await first).status).toBe(mode === 'timeout' ? 504 : mode === 'drop' ? 200 : 499)
    if (mode === 'drop')
      await transport.write({
        header: { typ: 'JWT', alg: 'none' },
        payload: { typ: 'receive', rid: 'a', val: 'x'.repeat(300) },
      })
    expect(signal.aborted).toBe(mode !== 'timeout')
    expect((await transport.fetch(post())).status).toBe(409)
    expect((await transport.fetch(post('b'))).status).toBe(503)
    expect(handler).toHaveBeenCalledTimes(1)
    const end = server.events.once('handlerEnd')
    handler.mockImplementation(() => Promise.resolve('new'))
    gate.resolve('old')
    await end
    for (const rid of ['a', 'b'])
      expect((await (await transport.fetch(post(rid))).json()).payload).toMatchObject({
        val: 'new',
      })
  } finally {
    gate.resolve('old')
    await server.dispose()
    await transport.dispose()
  }
})

test('unheld messages free the ID on timeout', async () => {
  const bridge = createServerBridge<typeof protocol>({
    requestTimeoutMs: 10,
    maxInflightRequests: 1,
  })
  const reader = bridge.stream.readable.getReader()
  try {
    for (let i = 0; i < 2; i++) {
      const response = bridge.handleRequest(post())
      expect((await reader.read()).value?.payload).toMatchObject({ rid: 'a' })
      expect((await response).status).toBe(504)
    }
  } finally {
    bridge.dispose()
  }
})

test.each(['request', 'stream'] as const)('foreign messages leave %s intact', async (typ) => {
  const transport = new ServerTransport<typeof protocol>()
  const identity = randomIdentity()
  const gate = Promise.withResolvers<string>()
  const server = new Server<typeof protocol>({
    identity,
    accessRules: { '*': { allow: true } },
    handlers: {
      probe: () => '',
      ping: () => gate.promise,
      watch: async ({ writable }) => {
        const writer = writable.getWriter()
        await writer.write('first')
        await gate.promise
        await writer.write('later')
        writer.releaseLock()
        return 'done'
      },
    },
  })
  server.handle(transport)
  const started = server.events.once('handlerStart')
  async function send(kind: string) {
    const message = await randomIdentity().signToken({
      payload: {
        typ: kind,
        prc: kind === 'request' ? 'ping' : 'watch',
        val: 'bad',
        rid: 'a',
        aud: identity.id,
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomUUID(),
      },
    })
    return transport.fetch(
      new Request('http://localhost/', { method: 'POST', body: JSON.stringify(message) }),
    )
  }
  const response = send(typ)
  try {
    await started
    for (const kind of ['abort', 'send']) {
      const failure = server.events.once('handlerError')
      await send(kind)
      expect((await failure).error.code).toBe('EK02')
    }
    gate.resolve('done')
    if (typ === 'request')
      expect((await (await response).json()).payload).toMatchObject({ val: 'done' })
    else {
      const reader = (await response).body?.pipeThrough(new TextDecoderStream()).getReader()
      for (const val of [':', 'first', 'later', 'done'])
        expect((await reader?.read())?.value).toContain(val)
    }
  } finally {
    gate.resolve('done')
    await server.dispose()
    await transport.dispose()
  }
})

test('drops a disconnected request queued behind replay verification', async () => {
  const transport = new ServerTransport<typeof protocol>()
  const identity = randomIdentity()
  const gate = Promise.withResolvers<boolean>()
  const entered = Promise.withResolvers<void>()
  const ping = vi.fn(() => 'bad')
  const server = new Server<typeof protocol>({
    identity,
    accessRules: { '*': { allow: true } },
    handlers: { ping, watch: () => '', probe: () => 'ok' },
    replay: {
      cache: {
        checkAndRecord: () => {
          entered.resolve()
          return gate.promise
        },
      },
    },
  })
  server.handle(transport)
  async function send(prc: string, signal?: AbortSignal) {
    const token = await identity.signToken({
      payload: {
        typ: prc === 'watch' ? 'send' : 'request',
        rid: prc,
        prc,
        aud: identity.id,
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomUUID(),
      },
    })
    return transport.fetch(
      new Request('http://localhost/', { method: 'POST', signal, body: JSON.stringify(token) }),
    )
  }
  try {
    await send('watch')
    await entered.promise
    const abort = new AbortController()
    const pending = send('ping', abort.signal)
    await new Promise<void>((resolve) => setImmediate(resolve))
    abort.abort()
    expect((await pending).status).toBe(499)
    gate.resolve(true)
    expect((await (await send('probe')).json()).payload.val).toBe('ok')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(ping).not.toHaveBeenCalled()
  } finally {
    gate.resolve(true)
    await server.dispose()
    await transport.dispose()
  }
})
