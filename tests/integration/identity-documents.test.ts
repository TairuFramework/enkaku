import { Client } from '@enkaku/client'
import { ClientTransport, type FetchFunction } from '@enkaku/http-fetch'
import { ServerTransport } from '@enkaku/http-serve'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { type ProcedureHandlers, Server } from '@enkaku/server'
import { DirectTransports, type TransportType } from '@enkaku/transport'
import { createCapability } from '@kokuin/capability'
import {
  createIdentity,
  createUnsignedToken,
  type DIDCache,
  type DIDDoc,
  isShortPeer4DID,
  normalizeDID,
  stringifyToken,
  type Token,
} from '@kokuin/token'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

const protocol = {
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const
type Protocol = typeof protocol
type ClientMessage = AnyClientMessageOf<Protocol>
type ServerMessage = AnyServerMessageOf<Protocol>
type Kind = 'direct' | 'HTTP'

function createPeer() {
  return createIdentity({
    keys: [
      { purpose: 'write', alg: 'EdDSA' },
      { purpose: 'kem', alg: 'X-Wing' },
      { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
    ],
  })
}

function createClearableCache() {
  const docs = new Map<string, DIDDoc>()
  const cache: DIDCache = {
    get: (id) => docs.get(id),
    set: ({ shortForm, doc }) => {
      docs.set(shortForm, doc)
    },
  }
  return { cache, clear: () => docs.clear() }
}

type Options = {
  handlers?: Partial<ProcedureHandlers<Protocol>>
  delegate?: boolean
  adaptRequest?: (request: Request) => Request
}

async function setup(kind: Kind, options: Options = {}) {
  const [caller, identity] = await Promise.all([createPeer(), createPeer()])
  const { cache, clear } = createClearableCache()
  const requests: Array<ClientMessage> = []
  const replies: Array<Token> = []
  const direct =
    kind === 'direct' ? new DirectTransports<ServerMessage, ClientMessage>() : undefined
  const http = kind === 'HTTP' ? new ServerTransport<Protocol>() : undefined
  const transport = direct?.server ?? http
  if (transport == null) throw new Error('Missing server transport')
  const reply = transport.write.bind(transport)
  transport.write = async (message) => {
    replies.push(message)
    await reply(message)
  }
  const fetch: FetchFunction = (input, init) => {
    if (http == null) throw new Error('Missing HTTP transport')
    const request = new Request(input, init)
    return http.fetch(options.adaptRequest?.(request) ?? request)
  }
  const wire: TransportType<ServerMessage, ClientMessage> =
    direct?.client ?? new ClientTransport<Protocol>({ url: 'https://rpc.example.test/', fetch })
  const write = wire.write.bind(wire)
  let subject = normalizeDID(caller.id)
  if (options.delegate) {
    const issuer = await createPeer()
    subject = normalizeDID(issuer.id)
    const capability = await createCapability({
      signer: issuer,
      embedLongForm: false,
      payload: { aud: normalizeDID(caller.id), sub: subject, act: 'echo', res: identity.id },
    })
    const sign = caller.signToken.bind(caller)
    caller.signToken = (params) =>
      sign({
        ...params,
        payload: { ...params.payload, sub: subject, cap: stringifyToken(capability) },
      })
  }
  wire.write = async (message) => {
    requests.push(message)
    await write(message)
  }
  const calls: Array<string> = []
  const server = new Server<Protocol>({
    protocol,
    identity,
    cache,
    signReply: (procedure) => procedure === 'echo',
    accessRules: { '*': { allow: [subject] } },
    handlers: {
      echo: (input) => {
        calls.push(input.param)
        return options.handlers?.echo?.(input) ?? input.param
      },
      chat: options.handlers?.chat ?? (() => 'done'),
    },
  })
  server.handle(transport)
  const client = new Client<Protocol>({
    transport: wire,
    identity: caller,
    serverID: identity.id,
    verifyReply: (procedure) => procedure === 'echo',
  })
  onTestFinished(async () => {
    await client.dispose()
    await server.dispose()
    await Promise.all([wire.dispose(), transport.dispose()])
  })
  const echo = (param: string) => client.request('echo', { param })
  async function warm() {
    await echo('first')
    await echo('second')
  }
  return {
    client,
    server,
    wire,
    write,
    reply,
    caller,
    identity,
    cache,
    clear,
    requests,
    replies,
    calls,
    subject,
    echo,
    warm,
  }
}

function short(message: Token) {
  const issuer = message.payload.iss
  if (typeof issuer !== 'string') throw new Error('Expected signed message')
  return isShortPeer4DID(issuer)
}

function refusal(rid: string): ServerMessage {
  return createUnsignedToken({
    payload: {
      typ: 'error',
      rid,
      code: 'EK06',
      data: { reason: 'DOCUMENT_MISSING' },
      msg: 'Missing document',
    },
  })
}

function pendingHandler() {
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<string>()
  function wait(signal: AbortSignal) {
    started.resolve(signal)
    signal.addEventListener('abort', () => release.resolve('aborted'), { once: true })
    return release.promise
  }
  return { started: started.promise, release, wait }
}

describe.each(['direct', 'HTTP'] as const)('identity documents over %s', (kind) => {
  test('uses short issuers in both directions from the third request on', async () => {
    const { warm, echo, requests, replies } = await setup(kind)
    await warm()
    await echo('third')
    await echo('fourth')
    expect(requests.slice(2).map(short)).toEqual([true, true])
    expect(replies.slice(2).map(short)).toEqual([true, true])
  })

  test('recovers a dropped document on the second request without reporting errors', async () => {
    const { caller, identity, client, server, echo, clear, calls, requests, replies } =
      await setup(kind)
    const error = vi.fn()
    client.events.on('requestError', error)
    client.events.on('transportError', error)
    server.events.on('handlerError', error)
    await caller.signToken({ payload: { aud: identity.id } })
    await echo('first')
    clear()
    await expect(echo('second')).resolves.toBe('second')
    expect(requests.map(short)).toEqual([false, true, false])
    expect(replies[1].payload.code).toBe('EK06')
    expect(calls).toEqual(['first', 'second'])
    expect(error).not.toHaveBeenCalled()
  })

  test.each(['channel', 'request'] as const)(
    'authenticates later messages of an open %s after eviction',
    async (type) => {
      const pending = pendingHandler()
      const received = Promise.withResolvers<string>()
      const { client, warm, clear, echo, requests } = await setup(kind, {
        handlers: {
          echo: ({ param, signal }) => (param === 'pending' ? pending.wait(signal) : param),
          chat: async ({ readable, signal }) => {
            const result = pending.wait(signal)
            const next = await readable.getReader().read()
            if (!next.done) received.resolve(next.value)
            return result
          },
        },
      })
      await warm()
      const channel = type === 'channel' ? client.createChannel('chat') : undefined
      const call = channel ?? echo('pending')
      const rejected = expect(call).rejects.toBe('cancel')
      const signal = await pending.started
      clear()
      if (channel) {
        await channel.send('later')
        expect(await received.promise).toBe('later')
      }
      call.abort('cancel')
      await rejected
      expect(await pending.release.promise).toBe('aborted')
      expect(signal.aborted).toBe(true)
      expect(requests.slice(3).map(short)).toEqual(type === 'channel' ? [true, true] : [true])
    },
  )

  test.each(['forged refusal', 'replayed request'] as const)(
    'prevents a second execution after a %s',
    async (mode) => {
      const { warm, echo, wire, requests, replies, calls, clear, write } = await setup(kind)
      const read = wire.read.bind(wire)
      wire.read = async () => {
        const next = await read()
        if (
          !next.done &&
          next.value.payload.typ === 'result' &&
          next.value.payload.val === 'target'
        ) {
          if (mode === 'forged refusal')
            return { done: false, value: refusal(next.value.payload.rid) }
          clear()
          await write(requests[2])
          return read()
        }
        return next
      }
      await warm()
      await expect(echo('target')).rejects.toMatchObject({
        code: 'EK09',
        reason: 'REPLAY_DETECTED',
      })
      expect(requests.slice(2).map(short)).toEqual([true, false])
      if (mode === 'replayed request') expect(replies[3].payload.code).toBe('EK06')
      expect(calls).toEqual(['first', 'second', 'target'])
    },
  )

  test('settles once when a forged refusal arrives during execution', async () => {
    const pending = pendingHandler()
    const { warm, echo, client, wire, calls, requests, server, replies } = await setup(kind, {
      handlers: {
        echo: ({ param, signal }) => (param === 'target' ? pending.wait(signal) : param),
      },
    })
    const injected = Promise.withResolvers<ServerMessage>()
    const read = wire.read.bind(wire)
    wire.read = async () => {
      const next = await read()
      if (
        !next.done &&
        next.value.payload.typ === 'result' &&
        next.value.payload.val === 'second'
      ) {
        wire.read = async () => {
          wire.read = read
          return { done: false, value: await injected.promise }
        }
      }
      return next
    }
    await warm()
    const end = vi.fn()
    client.events.on('requestEnd', end)
    const call = echo('target')
    await pending.started
    const late = client.events.once('lateReply')
    const failure = server.events.once('handlerError')
    injected.resolve(refusal(call.id))
    try {
      if (kind === 'HTTP') {
        await expect(call).rejects.toMatchObject({
          name: 'RequestError',
          code: 'EK09',
          data: { reason: 'HTTP_OUTCOME_UNKNOWN', status: 409 },
        })
      } else {
        expect(await failure).toMatchObject({
          error: { code: 'EK09', data: { reason: 'REPLAY_DETECTED' } },
          payload: { rid: call.id },
        })
      }
      expect(requests.slice(2).map(short)).toEqual([true, false])
    } finally {
      pending.release.resolve('target')
    }
    if (kind === 'HTTP') await expect(late).resolves.toMatchObject({ rid: call.id })
    else await expect(call).resolves.toBe('target')
    expect(
      replies
        .filter((message) => message.payload.rid === call.id)
        .map((message) => message.payload.typ),
    ).toEqual(['result'])
    expect(end.mock.calls.filter(([event]) => event.rid === call.id)).toHaveLength(1)
    expect(calls).toEqual(['first', 'second', 'target'])
  })

  test.each(['channel', 'send'] as const)(
    'delivers in order with the first %s signature held',
    async (held) => {
      const received: Array<string> = []
      const { caller, client, echo, requests } = await setup(kind, {
        handlers: {
          chat: async ({ readable }) => {
            for await (const value of readable) {
              received.push(value)
              if (received.length === 2) return 'done'
            }
            return 'closed'
          },
        },
      })
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const sign = caller.signToken.bind(caller)
      caller.signToken = async (params) => {
        if (params.payload.typ === held && params.payload.val !== 'two') {
          entered.resolve()
          await gate.promise
        }
        return sign(params)
      }
      const channel = client.createChannel('chat')
      const sends = [channel.send('one'), channel.send('two')]
      await entered.promise
      try {
        await expect(echo('independent')).resolves.toBe('independent')
      } finally {
        gate.resolve()
      }
      await Promise.all(sends)
      const order = requests.flatMap(({ payload }) => {
        if (payload.typ === 'send') return [payload.val]
        return payload.typ === 'channel' ? [payload.typ] : []
      })
      expect(order).toEqual(['channel', 'one', 'two'])
      await expect(channel).resolves.toBe('done')
      expect(received).toEqual(['one', 'two'])
    },
  )

  test('delivers immediate sends in order while the opener is waiting for cache.set', async () => {
    const values = ['one', 'two', 'three']
    const received: Array<string> = []
    const { cache, client, requests } = await setup(kind, {
      handlers: {
        chat: async ({ readable }) => {
          const reader = readable.getReader()
          while (received.length < values.length) {
            const next = await reader.read()
            if (next.done) break
            received.push(next.value)
          }
          return 'done'
        },
      },
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const set = cache.set
    cache.set = async (entry) => {
      entered.resolve()
      await release.promise
      await set(entry)
    }
    const channel = client.createChannel('chat')
    const sends = values.map((value) => channel.send(value))
    await entered.promise
    await Promise.all(sends)
    release.resolve()
    await expect(channel).resolves.toBe('done')
    expect(requests.map(short)).toEqual([false, true, true, true])
    expect(received).toEqual(values)
  })
})

test('a missing capability issuer is denied without resending', async () => {
  const { echo, cache, subject, requests, replies, calls } = await setup('direct', {
    delegate: true,
  })
  const get = vi.spyOn(cache, 'get')
  await expect(echo('delegated')).rejects.toMatchObject({ code: 'EK04', reason: 'ACCESS_DENIED' })
  expect(get).toHaveBeenCalledWith(subject)
  expect(replies[0].payload.code).toBe('EK04')
  expect(requests).toHaveLength(1)
  expect(calls).toEqual([])
})

test('a late abort of the refused HTTP request leaves its resend intact', async () => {
  const original = new AbortController()
  const pending = pendingHandler()
  let attempts = 0
  const { warm, echo, clear, replies } = await setup('HTTP', {
    adaptRequest: (request) =>
      ++attempts === 3 ? new Request(request, { signal: original.signal }) : request,
    handlers: { echo: ({ param, signal }) => (param === 'target' ? pending.wait(signal) : param) },
  })
  await warm()
  clear()
  const call = echo('target')
  await pending.started
  original.abort()
  pending.release.resolve('completed')
  await expect(call).resolves.toBe('completed')
  expect(replies[2].payload.code).toBe('EK06')
  expect(attempts).toBe(4)
})

test('recovers 20 concurrent HTTP requests independently after eviction', async () => {
  const { warm, echo, clear, calls, replies } = await setup('HTTP')
  await warm()
  clear()
  const values = Array.from({ length: 20 }, (_, i) => String(i))
  expect(await Promise.all(values.map(echo))).toEqual(values)
  expect(calls.slice(2).sort()).toEqual([...values].sort())
  expect(replies.filter(({ payload }) => payload.code === 'EK06')).toHaveLength(20)
})
