import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import {
  createIdentity,
  createInMemoryDIDCache,
  type DIDDoc,
  type DIDResolver,
  getPeer4ShortForm,
  type MultiKeyIdentity,
  type OwnIdentity,
  randomIdentity,
} from '@kokuin/token'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'

const protocol = {
  ping: {
    type: 'request',
    param: { type: 'string' },
    result: { type: 'string' },
  },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
  stream: {
    type: 'stream',
    param: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const expiresAt = () => Math.floor(Date.now() / 1000) + 300

function toB64U(bytes: Uint8Array): string {
  const bin = Array.from(bytes, (b) => String.fromCodePoint(b)).join('')
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

describe('peer4 handshake integration', () => {
  let serverIdentity: OwnIdentity
  let clientIdentity: MultiKeyIdentity
  let clientShortForm: string

  beforeEach(async () => {
    serverIdentity = randomIdentity()
    clientIdentity = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    clientShortForm = getPeer4ShortForm(clientIdentity.id)
  })

  it('Scenario A: first request long-form populates cache; second request short-form succeeds', async () => {
    const cache = createInMemoryDIDCache()
    const handler = vi.fn(async () => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverIdentity,
      accessRules: { ping: { allow: [clientShortForm] } },
      cache,
      transport: transports.server,
    })

    const msg1 = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-a-1',
        prm: 'hello',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })

    await transports.client.write(msg1 as unknown as AnyClientMessageOf<Protocol>)
    const response1 = await transports.client.read()
    expect(response1.value?.payload.typ).toBe('result')

    const cached = await cache.get(clientShortForm)
    expect(cached).toBeDefined()

    const msg2 = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-a-2',
        prm: 'hello again',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: false,
    })

    await transports.client.write(msg2 as unknown as AnyClientMessageOf<Protocol>)
    const response2 = await transports.client.read()
    expect(response2.value?.payload.typ).toBe('result')

    expect(handler).toHaveBeenCalledTimes(2)

    await server.dispose()
    await transports.dispose()
  })

  it('Scenario B: forged signature with peer4 long-form iss is rejected; cache not populated', async () => {
    const cache = createInMemoryDIDCache()
    const handler = vi.fn(async () => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverIdentity,
      accessRules: { ping: { allow: [clientShortForm] } },
      cache,
      transport: transports.server,
    })

    const realToken = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-b-1',
        prm: 'tampered',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })

    const forgedSignature = toB64U(crypto.getRandomValues(new Uint8Array(64)))
    const forgedMessage = {
      header: realToken.header,
      payload: realToken.payload,
      data: realToken.data,
      signature: forgedSignature,
    }

    const handlerErrorEvent = server.events.once('handlerError')
    await transports.client.write(forgedMessage as unknown as AnyClientMessageOf<Protocol>)

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
        category: 'auth',
      }),
    )

    const cached = await cache.get(clientShortForm)
    expect(cached).toBeUndefined()

    expect(handler).not.toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  })

  it('Scenario C: access rule with short-form; client signs with long-form; normalizeDID folds to match', async () => {
    const cache = createInMemoryDIDCache()
    const handler = vi.fn(async () => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverIdentity,
      accessRules: { ping: { allow: [clientShortForm] } },
      cache,
      transport: transports.server,
    })

    const msg = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-c-1',
        prm: 'mixed-form',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })

    await transports.client.write(msg as unknown as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()

    expect(response.value?.payload.typ).toBe('result')
    expect(handler).toHaveBeenCalledTimes(1)

    await server.dispose()
    await transports.dispose()
  })

  it('Scenario D: short-form without cache or resolver receives EK06', async () => {
    const handler = vi.fn(async () => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverIdentity,
      accessRules: { ping: { allow: [clientShortForm] } },
      transport: transports.server,
    })

    const msg = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-d-1',
        prm: 'short-only',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: false,
    })

    await transports.client.write(msg as AnyClientMessageOf<Protocol>)
    const response = await transports.client.read()
    expect(response.value?.payload).toMatchObject({
      typ: 'error',
      code: 'EK06',
      data: { reason: 'DOCUMENT_MISSING' },
      rid: 'r-d-1',
    })
    expect(handler).not.toHaveBeenCalled()

    await server.dispose()
    await transports.dispose()
  })

  it('Scenario F: peer4 client opens channel (long-form), subsequent send messages (short-form) all deliver', async () => {
    const cache = createInMemoryDIDCache()
    const receivedValues: Array<unknown> = []
    const handler = vi.fn(async (ctx: { readable: AsyncIterable<string> }) => {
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
      identity: serverIdentity,
      accessRules: { chat: { allow: [clientShortForm] } },
      cache,
      transport: transports.server,
    })

    const channelMsg = await clientIdentity.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'ch-f-1',
        prm: undefined,
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)

    await vi.waitFor(async () => expect(await cache.get(clientShortForm)).toBeDefined())

    const send1 = await clientIdentity.signToken({
      payload: {
        typ: 'send',
        prc: 'chat',
        rid: 'ch-f-1',
        val: 'hello-1',
        iat: Math.floor(Date.now() / 1000),
      },
      embedLongForm: false,
    })
    await transports.client.write(send1 as unknown as AnyClientMessageOf<Protocol>)

    const send2 = await clientIdentity.signToken({
      payload: {
        typ: 'send',
        prc: 'chat',
        rid: 'ch-f-1',
        val: 'hello-2',
        iat: Math.floor(Date.now() / 1000),
      },
      embedLongForm: false,
    })
    await transports.client.write(send2 as unknown as AnyClientMessageOf<Protocol>)

    await vi.waitFor(() => expect(receivedValues).toEqual(['hello-1', 'hello-2']))

    await server.dispose()
    await transports.dispose()
  })

  it('Scenario G: forged send with random signature on peer4 channel is rejected', async () => {
    const cache = createInMemoryDIDCache()
    const receivedValues: Array<unknown> = []
    const handler = vi.fn(async (ctx: { readable: AsyncIterable<string> }) => {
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
      identity: serverIdentity,
      accessRules: { chat: { allow: [clientShortForm] } },
      cache,
      transport: transports.server,
    })

    const channelMsg = await clientIdentity.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'ch-g-1',
        prm: undefined,
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    const realSend = await clientIdentity.signToken({
      payload: {
        typ: 'send',
        prc: 'chat',
        rid: 'ch-g-1',
        val: 'forged-value',
        iat: Math.floor(Date.now() / 1000),
      },
      embedLongForm: false,
    })
    const forgedSend = {
      header: realSend.header,
      payload: realSend.payload,
      data: realSend.data,
      signature: toB64U(crypto.getRandomValues(new Uint8Array(64))),
    }

    const handlerErrorEvent = server.events.once('handlerError')
    await transports.client.write(forgedSend as unknown as AnyClientMessageOf<Protocol>)

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
        category: 'auth',
      }),
    )
    expect(receivedValues).toEqual([])

    const close = await clientIdentity.signToken({
      payload: {
        typ: 'abort',
        rid: 'ch-g-1',
        rsn: 'Close',
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomUUID(),
      },
    })
    await transports.client.write(close as AnyClientMessageOf<Protocol>)
    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'ch-g-1',
      typ: 'result',
      val: 'done',
    })
    await server.dispose()
    await transports.dispose()
  })

  it('Scenario E: resolver provides fallback for short-form; subsequent request skips resolver', async () => {
    const cache = createInMemoryDIDCache()
    const resolverFn = vi.fn<DIDResolver>(async (did: string) => {
      if (did === clientShortForm) return clientIdentity.doc as DIDDoc
      return undefined
    })
    const handler = vi.fn(async () => 'pong')
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverIdentity,
      accessRules: { ping: { allow: [clientShortForm] } },
      cache,
      resolver: resolverFn,
      transport: transports.server,
    })

    const msg1 = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-e-1',
        prm: 'first',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: false,
    })

    await transports.client.write(msg1 as unknown as AnyClientMessageOf<Protocol>)
    const response1 = await transports.client.read()
    expect(response1.value?.payload.typ).toBe('result')

    expect(resolverFn).toHaveBeenCalledTimes(1)
    expect(resolverFn).toHaveBeenCalledWith(clientShortForm)

    const cached = await cache.get(clientShortForm)
    expect(cached).toBeDefined()

    const msg2 = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-e-2',
        prm: 'second',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: false,
    })

    await transports.client.write(msg2 as unknown as AnyClientMessageOf<Protocol>)
    const response2 = await transports.client.read()
    expect(response2.value?.payload.typ).toBe('result')

    expect(resolverFn).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(2)

    await server.dispose()
    await transports.dispose()
  })

  it('Scenario H: forged abort is rejected in requireAuth mode', async () => {
    const cache = createInMemoryDIDCache()
    const handlerAborted: Array<string> = []
    const handler = vi.fn(async (ctx: { readable: AsyncIterable<string> }) => {
      for await (const value of ctx.readable) {
        handlerAborted.push(value)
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
      identity: serverIdentity,
      accessRules: { chat: { allow: [clientShortForm] } },
      cache,
      transport: transports.server,
    })

    const channelMsg = await clientIdentity.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'ch-h-1',
        prm: undefined,
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    const attackerIdentity = await createIdentity({
      keys: [{ purpose: 'write', alg: 'EdDSA' }],
    })
    const forgedAbort = await attackerIdentity.signToken({
      payload: {
        typ: 'abort',
        rid: 'ch-h-1',
        rsn: 'forged',
        aud: serverIdentity.id,
        exp: expiresAt(),
      } as unknown as Parameters<typeof attackerIdentity.signToken>[0],
      embedLongForm: true,
    })

    const handlerErrorEvent = server.events.once('handlerError')
    await transports.client.write(forgedAbort as unknown as AnyClientMessageOf<Protocol>)

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
        category: 'auth',
      }),
    )

    const abortEvent = server.events.once('handlerAbort')
    const abortRace = await Promise.race([
      abortEvent.then(() => 'aborted'),
      new Promise((resolve) => setTimeout(resolve, 80)).then(() => 'not-aborted'),
    ])
    expect(abortRace).toBe('not-aborted')

    const close = await clientIdentity.signToken({
      payload: {
        typ: 'abort',
        rid: 'ch-h-1',
        rsn: 'Close',
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomUUID(),
      },
    })
    await transports.client.write(close as AnyClientMessageOf<Protocol>)
    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'ch-h-1',
      typ: 'result',
      val: 'done',
    })
    await server.dispose()
    await transports.dispose()
  })

  it('Scenario I: legitimate abort from same issuer succeeds', async () => {
    const cache = createInMemoryDIDCache()
    const handler = vi.fn(async (ctx: { readable: AsyncIterable<string> }) => {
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
      handlers,
      identity: serverIdentity,
      accessRules: { chat: { allow: [clientShortForm] } },
      cache,
      transport: transports.server,
    })

    const channelMsg = await clientIdentity.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'ch-i-1',
        prm: undefined,
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(channelMsg as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    const abortMsg = await clientIdentity.signToken({
      payload: {
        typ: 'abort',
        rid: 'ch-i-1',
        rsn: 'client-cancel',
        aud: serverIdentity.id,
        exp: expiresAt(),
      } as unknown as Parameters<typeof clientIdentity.signToken>[0],
      embedLongForm: false,
    })

    const handlerAbortEvent = server.events.once('handlerAbort')
    await transports.client.write(abortMsg as unknown as AnyClientMessageOf<Protocol>)

    const abortEmitted = await handlerAbortEvent
    expect(abortEmitted).toEqual(
      expect.objectContaining({
        rid: 'ch-i-1',
        reason: 'client-cancel',
      }),
    )

    await server.dispose()
    await transports.dispose()
  })

  it('Scenario K: forged abort of a request from a different signed identity is rejected', async () => {
    const cache = createInMemoryDIDCache()

    const clientBIdentity = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const clientBShortForm = getPeer4ShortForm(clientBIdentity.id)

    const finish = Promise.withResolvers<void>()
    const handlerState = { signal: null as AbortSignal | null }
    let resolveHandlerStarted!: () => void
    const handlerStartedPromise = new Promise<void>((resolve) => {
      resolveHandlerStarted = resolve
    })

    let handlerCallCount = 0
    const handler = vi.fn(async (ctx: { param: string; signal: AbortSignal }): Promise<string> => {
      handlerCallCount++
      if (handlerCallCount === 1) {
        handlerState.signal = ctx.signal
        resolveHandlerStarted()
        await finish.promise
      }
      return 'done'
    })
    const handlers = { ping: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const server = serve<Protocol>({
      handlers,
      identity: serverIdentity,
      accessRules: {
        ping: { allow: [clientShortForm, clientBShortForm] },
      },
      cache,
      transport: transports.server,
    })

    const requestMsg = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-k-1',
        prm: 'slow-request',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(requestMsg as unknown as AnyClientMessageOf<Protocol>)

    await handlerStartedPromise

    const requestBMsg = await clientBIdentity.signToken({
      payload: {
        typ: 'request',
        prc: 'ping',
        rid: 'r-k-b',
        prm: 'hello-b',
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(requestBMsg as unknown as AnyClientMessageOf<Protocol>)

    const handlerBResult = server.events.once('handlerEnd')
    await handlerBResult

    const forgedAbort = await clientBIdentity.signToken({
      payload: {
        typ: 'abort',
        rid: 'r-k-1',
        rsn: 'hijack',
        aud: serverIdentity.id,
        exp: expiresAt(),
      } as unknown as Parameters<typeof clientBIdentity.signToken>[0],
      embedLongForm: false,
    })

    const handlerErrorEvent = server.events.once('handlerError')
    await transports.client.write(forgedAbort as unknown as AnyClientMessageOf<Protocol>)

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
        category: 'auth',
      }),
    )

    expect(handlerState.signal?.aborted).toBe(false)

    const abortRace = await Promise.race([
      server.events.once('handlerAbort').then((evt) => (evt.rid === 'r-k-1' ? 'aborted' : 'other')),
      new Promise((resolve) => setTimeout(resolve, 80)).then(() => 'not-aborted'),
    ])
    expect(abortRace).toBe('not-aborted')

    finish.resolve()
    const results = [
      (await transports.client.read()).value?.payload,
      (await transports.client.read()).value?.payload,
    ]
    expect(results).toContainEqual(
      expect.objectContaining({ rid: 'r-k-1', typ: 'result', val: 'done' }),
    )
    expect(results).toContainEqual(
      expect.objectContaining({ rid: 'r-k-b', typ: 'result', val: 'done' }),
    )
    await server.dispose()
    await transports.dispose()
  })

  it('Scenario J: abort with wrong issuer on shared transport is rejected', async () => {
    const cache = createInMemoryDIDCache()
    const handler = vi.fn(async (ctx: { readable: AsyncIterable<string> }) => {
      for await (const _value of ctx.readable) {
      }
      return 'done'
    })
    const handlers = { chat: handler } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()

    const clientBIdentity = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const clientBShortForm = getPeer4ShortForm(clientBIdentity.id)

    const server = serve<Protocol>({
      handlers,
      identity: serverIdentity,
      accessRules: {
        chat: { allow: [clientShortForm, clientBShortForm] },
      },
      cache,
      transport: transports.server,
    })

    const channelMsgA = await clientIdentity.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'ch-j-1',
        prm: undefined,
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(channelMsgA as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    const channelMsgB = await clientBIdentity.signToken({
      payload: {
        typ: 'channel',
        prc: 'chat',
        rid: 'ch-j-2',
        prm: undefined,
        aud: serverIdentity.id,
        exp: expiresAt(),
      },
      embedLongForm: true,
    })
    await transports.client.write(channelMsgB as unknown as AnyClientMessageOf<Protocol>)

    await new Promise((resolve) => setTimeout(resolve, 50))

    const wrongAbort = await clientBIdentity.signToken({
      payload: {
        typ: 'abort',
        rid: 'ch-j-1',
        rsn: 'hijack',
        aud: serverIdentity.id,
        exp: expiresAt(),
      } as unknown as Parameters<typeof clientBIdentity.signToken>[0],
      embedLongForm: false,
    })

    const handlerErrorEvent = server.events.once('handlerError')
    await transports.client.write(wrongAbort as unknown as AnyClientMessageOf<Protocol>)

    const emitted = await handlerErrorEvent
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
        category: 'auth',
      }),
    )

    const abortRace = await Promise.race([
      server.events.once('handlerAbort').then((evt) => evt),
      new Promise((resolve) => setTimeout(resolve, 80)).then(() => 'not-aborted'),
    ])
    expect(abortRace).toBe('not-aborted')

    const close = await clientIdentity.signToken({
      payload: {
        typ: 'abort',
        rid: 'ch-j-1',
        rsn: 'Close',
        iat: Math.floor(Date.now() / 1000),
        jti: crypto.randomUUID(),
      },
    })
    await transports.client.write(close as AnyClientMessageOf<Protocol>)
    expect((await transports.client.read()).value?.payload).toMatchObject({
      rid: 'ch-j-1',
      typ: 'result',
      val: 'done',
    })
    await server.dispose()
    await transports.dispose()
  })
})
