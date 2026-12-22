import { Client, type ClientParams, RequestError, ServerAuthenticationError } from '@enkaku/client'
import { ClientTransport, type FetchFunction } from '@enkaku/http-fetch'
import { ServerTransport } from '@enkaku/http-serve'
import {
  type AnyClientMessageOf,
  type AnyServerMessageOf,
  createServerMessageSchema,
  EnkakuErrors,
} from '@enkaku/protocol'
import {
  HandlerError,
  InvocationRejectedError,
  MemoryReplayCache,
  type ProcedureHandlers,
  Server,
  type ServerBaseParams,
  type ServerEmitter,
} from '@enkaku/server'
import { DirectTransports, type TransportType } from '@enkaku/transport'
import { createCapability } from '@kokuin/capability'
import {
  createIdentity,
  createUnsignedToken,
  getPeer4ShortForm,
  isSignedToken,
  normalizeDID,
  randomIdentity,
  type SigningIdentity,
  stringifyToken,
  type Token,
  verifyToken,
} from '@kokuin/token'
import { createValidator, isType } from '@sozai/schema'
import { describe, expect, test, vi } from 'vitest'

const protocol = {
  notice: {
    type: 'event',
    data: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  },
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
  empty: { type: 'request' },
  legacy: { type: 'request', result: { type: 'string' } },
  watch: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const

type Protocol = typeof protocol
type TransportKind = 'direct' | 'HTTP'
type ClientMessage = AnyClientMessageOf<Protocol>
type ServerMessage = AnyServerMessageOf<Protocol>
type FetchAdapter = (
  request: Request,
  next: (request: Request) => Promise<Response>,
) => Promise<Response>
type SignedReplyContextParams = {
  transportKind: TransportKind
  identity?: SigningIdentity
  caller?: SigningIdentity
  server?: Partial<Omit<ServerBaseParams<Protocol>, 'handlers'>> & {
    handlers?: Partial<ProcedureHandlers<Protocol>>
  }
  missingHandler?: boolean
  client?: Partial<Omit<ClientParams<Protocol>, 'transport'>>
  rewrite?: (message: ClientMessage, caller: SigningIdentity) => Promise<Token>
  fetchAdapter?: FetchAdapter
  onReply?: (message: Token) => void
  denied?: boolean
}
type SignedReplyContext = {
  client: Client<Protocol>
  events: ServerEmitter
  requests: Array<Token>
  replies: Array<Token>
  bodies: Array<string>
  statuses: Array<number>
  identity: SigningIdentity
  caller: SigningIdentity
  write: (message: Token) => Promise<void>
  dispose: () => Promise<void>
}

async function createSignedReplyContext({
  transportKind,
  identity = randomIdentity(),
  caller = randomIdentity(),
  server: serverOptions = {},
  client: clientOptions = {},
  rewrite,
  fetchAdapter,
  onReply,
  denied = false,
  missingHandler = false,
}: SignedReplyContextParams): Promise<SignedReplyContext> {
  const requests: Array<Token> = []
  const replies: Array<Token> = []
  const bodies: Array<string> = []
  const statuses: Array<number> = []
  const direct =
    transportKind === 'direct' ? new DirectTransports<ServerMessage, ClientMessage>() : undefined
  const http =
    transportKind === 'HTTP'
      ? new ServerTransport<Protocol>({
          maxRequestBodySize: 4_194_304,
          maxSessionBufferBytes: 4_194_304,
        })
      : undefined
  const serverTransport = direct?.server ?? http
  if (serverTransport == null) throw new Error('Missing server transport')
  const serverWrite = serverTransport.write.bind(serverTransport)
  serverTransport.write = async (message) => {
    replies.push(message)
    onReply?.(message)
    await serverWrite(message)
  }
  const handlers: ProcedureHandlers<Protocol> = {
    notice: () => {},
    echo: ({ param }) => param,
    empty: () => {},
    legacy: () => 'legacy',
    watch: async ({ writable }) => {
      await writable.getWriter().write('stream value')
      return 'stream end'
    },
    chat: async ({ readable, writable }) => {
      const next = await readable.getReader().read()
      if (!next.done) await writable.getWriter().write(next.value)
      return 'channel end'
    },
  }
  const server = new Server<Protocol>({
    protocol,
    identity,
    accessRules: denied
      ? {}
      : { '*': { allow: [normalizeDID(caller.id), normalizeDID(identity.id)] } },
    signReply: true,
    ...serverOptions,
    handlers: missingHandler
      ? ({} as ProcedureHandlers<Protocol>)
      : { ...handlers, ...serverOptions.handlers },
  })
  server.handle(serverTransport)
  const fetch: FetchFunction = async (input, init) => {
    if (http == null) throw new Error('Missing HTTP transport')
    const request = new Request(input, init)
    bodies.push(await request.clone().text())
    const response = await (fetchAdapter?.(request, http.fetch) ?? http.fetch(request))
    statuses.push(response.status)
    return response
  }
  const clientTransport: TransportType<ServerMessage, ClientMessage> =
    direct?.client ?? new ClientTransport<Protocol>({ url: 'https://rpc.example.test/', fetch })
  const originalWrite = clientTransport.write.bind(clientTransport)
  clientTransport.write = async (message) => {
    const outgoing = rewrite == null ? message : await rewrite(message, caller)
    requests.push(outgoing)
    await originalWrite(outgoing as ClientMessage)
  }
  const client = new Client<Protocol>({
    transport: clientTransport,
    identity: caller,
    serverID: identity.id,
    verifyReply: true,
    ...clientOptions,
  })
  return {
    client,
    events: server.events,
    requests,
    replies,
    bodies,
    statuses,
    identity,
    caller,
    write: (message) => originalWrite(message as ClientMessage),
    dispose: async () => {
      await client.dispose()
      await server.dispose()
      await Promise.all([clientTransport.dispose(), serverTransport.dispose()])
    },
  }
}

test('rebuilds canonical signed text for built-in key and peer identities', async () => {
  const peer = await createIdentity({
    keys: [
      { purpose: 'write', alg: 'EdDSA' },
      { purpose: 'kem', alg: 'X-Wing' },
      { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
    ],
  })
  const grantor = await createIdentity({
    keys: [
      { purpose: 'write', alg: 'EdDSA' },
      { purpose: 'kem', alg: 'X-Wing' },
      { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
    ],
  })
  for (const identity of [randomIdentity(), peer]) {
    for (const embedLongForm of [false, true]) {
      const capability = await createCapability({
        signer: grantor,
        payload: { sub: grantor.id, aud: randomIdentity().id, act: '*', res: grantor.id },
      })
      const token = await identity.signToken({
        embedLongForm,
        header: { cap: capability, missing: undefined, '10': 'ten', '2': 'two' },
        payload: {
          cap: stringifyToken(capability),
          missing: undefined,
          nested: { z: undefined, a: [undefined, -0, 1e-7, 1e21, 0.000001, 1.2345678901234567] },
          '10': 'ten',
          '2': 'two',
          text: '日本語 é 🐈',
        },
      })
      const { data: _data, ...outgoing } = token
      const wire: Token = JSON.parse(JSON.stringify(outgoing))
      wire.payload = Object.fromEntries(Object.entries(wire.payload).reverse())
      await expect(
        verifyToken({
          keyPurpose: 'write',
          token: wire,
          resolver: (did) => (did === normalizeDID(peer.id) ? peer.doc : undefined),
        }),
      ).resolves.toHaveProperty('signature', token.signature)
      expect(capability).toHaveProperty('data', expect.any(String))
    }
  }
})

test('sends a one MiB payload over HTTP once with or without signed data', async () => {
  const sizes: Array<number> = []
  for (const omitSignedData of [false, true]) {
    const context = await createSignedReplyContext({
      transportKind: 'HTTP',
      client: { omitSignedData },
      server: { omitSignedData },
    })
    try {
      const param = 'x'.repeat(1_048_576)
      await expect(context.client.request('echo', { param })).resolves.toBe(param)
      sizes.push(new TextEncoder().encode(context.bodies[0]).byteLength)
    } finally {
      await context.dispose()
    }
  }
  for (const size of sizes) {
    expect(size).toBeGreaterThan(1_398_101)
    expect(size).toBeLessThan(1_400_000)
  }
})

async function assertHTTPFailure(call: PromiseLike<unknown>, status: number) {
  const error = await Promise.resolve(call).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(RequestError)
  expect(error).toMatchObject({ code: 'EK09', data: { reason: 'HTTP_OUTCOME_UNKNOWN', status } })
}

async function assertUnsignedFailure(call: PromiseLike<unknown>) {
  const error = await Promise.resolve(call).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(ServerAuthenticationError)
  expect(error).toMatchObject({ code: 'EK09', reason: 'REPLY_UNSIGNED' })
}

const failures = [
  ['denied authorisation', 'ACCESS_DENIED', 'Access denied'],
  ['wrong audience', 'ACCESS_DENIED', 'Invalid audience'],
  ['replay', 'REPLAY_DETECTED', 'Replay detected'],
  ['encryption', 'ENCRYPTION_REQUIRED', 'Encryption required but message is not encrypted'],
  ['invocation rejection', 'ACCESS_DENIED', 'Custom denial'],
  ['unexpected invocation throw', 'HANDLER_FAILED', 'Invocation hook failed'],
  ['controller limit', 'CONTROLLER_LIMIT', 'Server controller limit reached'],
  ['handler limit', 'HANDLER_LIMIT', 'Server handler limit reached'],
  ['missing handler', 'NO_HANDLER', 'No handler for procedure: echo'],
  ['handler throw', 'HANDLER_FAILED', 'Original handler failure'],
  ['timeout', 'HANDLER_TIMEOUT', 'Request timeout'],
] as const

describe.each(['direct', 'HTTP'] as const)('signed replies over %s', (transportKind) => {
  test.each([
    [undefined, undefined],
    [false, false],
    [true, undefined],
    [undefined, true],
    [true, false],
    [false, true],
    [true, true],
  ])('omits only outgoing signed data: client %s server %s', async (clientOmit, serverOmit) => {
    const signed: Array<Token> = []
    const signer = randomIdentity()
    const identity = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const capability = await createCapability({
      signer: identity,
      payload: { sub: identity.id, aud: signer.id, act: '*', res: identity.id },
    })
    const caller: SigningIdentity = {
      ...signer,
      signToken: async (params) => {
        const token = await signer.signToken({
          ...params,
          payload: { ...params.payload, sub: identity.id, cap: stringifyToken(capability) },
        })
        signed.push(token)
        return token
      },
    }
    const noticed = Promise.withResolvers<string>()
    const context = await createSignedReplyContext({
      transportKind,
      identity,
      caller,
      client: {
        omitSignedData: clientOmit,
        verifyReply: (procedure) => procedure === 'echo',
      },
      server: {
        omitSignedData: serverOmit,
        handlers: {
          notice: ({ data }) => {
            noticed.resolve(data.value)
          },
        },
      },
    })
    try {
      await expect(context.client.request('echo', { param: '日本語 é' })).resolves.toBe('日本語 é')
      await context.client.sendEvent('notice', { data: { value: 'event' } })
      expect(await noticed.promise).toBe('event')
      const stream = context.client.createStream('watch')
      expect(await stream.readable.getReader().read()).toMatchObject({ value: 'stream value' })
      await expect(stream).resolves.toBe('stream end')
      const channel = context.client.createChannel('chat')
      await channel.send('channel value')
      expect(await channel.readable.getReader().read()).toMatchObject({ value: 'channel value' })
      await expect(channel).resolves.toBe('channel end')
      expect(context.requests.map((message) => message.payload.typ)).toEqual([
        'request',
        'event',
        'stream',
        'channel',
        'send',
      ])
      for (const [index, message] of context.requests.entries()) {
        expect(message.payload.cap).toBe(stringifyToken(capability))
        const original = signed[index]
        expect(original).toHaveProperty('data', expect.any(String))
        if (clientOmit) {
          expect(message).not.toHaveProperty('data')
          expect({ ...message, data: original?.data }).toEqual(original)
        } else {
          expect(message).toBe(original)
          expect(JSON.stringify(message)).toBe(JSON.stringify(original))
        }
        await expect(verifyToken({ keyPurpose: 'write', token: message })).resolves.toHaveProperty(
          'signature',
        )
      }
      const reply = context.replies[0]
      if (serverOmit) expect(reply).not.toHaveProperty('data')
      else expect(reply).toHaveProperty('data', expect.any(String))
      expect(context.client.verifiedServerID).toBe(normalizeDID(context.identity.id))
      if (transportKind === 'HTTP') {
        const original = signed[0]
        if (original == null) throw new Error('Missing signed request')
        expect(JSON.parse(context.bodies[0] ?? '')).toBe(stringifyToken(original))
      }
    } finally {
      await context.dispose()
    }
  })

  test('authenticates delegated messages and preserves nested tokens', async () => {
    const identity = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const signer = randomIdentity()
    const capability = await createCapability({
      signer: identity,
      payload: { sub: identity.id, aud: signer.id, act: '*', res: identity.id },
    })
    const signed: Array<Token> = []
    const caller: SigningIdentity = {
      ...signer,
      signToken: async (params) => {
        const token = await signer.signToken({
          ...params,
          payload: { ...params.payload, sub: identity.id, cap: stringifyToken(capability) },
          header: { ...params.header, cap: capability },
        })
        signed.push(token)
        return token
      },
    }
    const hookMessages: Array<Token> = []
    const context = await createSignedReplyContext({
      transportKind,
      identity,
      caller,
      client: { omitSignedData: true },
      server: {
        omitSignedData: true,
        replay: { cache: new MemoryReplayCache() },
        onInvocation: ({ message }) => {
          hookMessages.push(message)
        },
      },
    })
    try {
      await expect(context.client.request('echo', { param: 'delegated' })).resolves.toBe(
        'delegated',
      )
      expect(context.requests[0]).not.toHaveProperty('data')
      expect(context.requests[0]?.payload.cap).toBe(stringifyToken(capability))
      expect(context.requests[0]?.header.cap).toBe(capability)
      expect(capability).toHaveProperty('data', expect.any(String))
      expect(signed[0]).toHaveProperty('data', expect.any(String))
      expect(hookMessages).toHaveLength(1)
      expect(hookMessages[0]?.payload.cap).toBe(stringifyToken(capability))
      const replayed = context.events.once('handlerError')
      const request = context.requests[0]
      if (request == null) throw new Error('Missing request')
      await context.write(request)
      expect(await replayed).toMatchObject({
        category: 'auth',
        error: { code: 'EK09', data: { reason: 'REPLAY_DETECTED' } },
      })
      expect(hookMessages).toHaveLength(1)
    } finally {
      await context.dispose()
    }
  })

  test('omits signed data on abort and authenticates cancellation', async () => {
    const started = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const context = await createSignedReplyContext({
      transportKind,
      client: { omitSignedData: true, verifyReply: false },
      server: {
        handlers: {
          watch: ({ signal }) => {
            started.resolve()
            signal.addEventListener(
              'abort',
              () => {
                aborted.resolve()
              },
              { once: true },
            )
            return aborted.promise.then(() => 'aborted')
          },
        },
      },
    })
    try {
      const stream = context.client.createStream('watch')
      const rejection = expect(stream).rejects.toBe('cancel')
      await started.promise
      stream.abort('cancel')
      await rejection
      await aborted.promise
      expect(context.requests.map((message) => message.payload.typ)).toEqual(['stream', 'abort'])
      for (const message of context.requests) {
        expect(message).not.toHaveProperty('data')
        await expect(verifyToken({ keyPurpose: 'write', token: message })).resolves.toHaveProperty(
          'signature',
        )
      }
    } finally {
      await context.dispose()
    }
  })

  test.each([false, true])('rejects tampered payloads with omission %s', async (omitSignedData) => {
    const writerRejects = transportKind === 'HTTP' && !omitSignedData
    const requestContext = await createSignedReplyContext({
      transportKind,
      client: { omitSignedData },
      server: { omitSignedData },
      rewrite: async (message) => {
        if (!isSignedToken(message)) throw new Error('Expected signed request')
        return { ...message, payload: { ...message.payload, prm: 'changed' } }
      },
    })
    try {
      const call = requestContext.client.request('echo', { param: 'original' })
      if (writerRejects) {
        await expect(call).rejects.toMatchObject({
          message: 'Transport write failed',
          reason: 'CONNECTION_LOST',
          cause: { cause: { message: 'Invalid token: data does not match header and payload' } },
        })
        expect(requestContext.bodies).toEqual([])
      } else {
        await assertUnsignedFailure(call)
      }
    } finally {
      await requestContext.dispose()
    }
    const replyContext = await createSignedReplyContext({
      transportKind,
      client: { omitSignedData },
      server: { omitSignedData },
      onReply: (message) => {
        message.payload.val = 'changed'
      },
    })
    try {
      const call = replyContext.client.request('echo', { param: 'original' })
      if (writerRejects) await assertHTTPFailure(call, 500)
      else
        await expect(call).rejects.toMatchObject({
          name: 'ServerAuthenticationError',
          code: 'EK09',
          reason: 'REPLY_INVALID_SIGNATURE',
        })
    } finally {
      await replyContext.dispose()
    }
  })

  test('accepts a signed bound valueless request reply', async () => {
    const context = await createSignedReplyContext({ transportKind })
    try {
      await expect(context.client.request('empty')).resolves.toBeUndefined()
      expect(context.replies).toHaveLength(1)
      const reply = context.replies[0] as Token
      expect(isSignedToken(reply)).toBe(true)
      const validator = createValidator(createServerMessageSchema(protocol))
      expect(isType(validator, JSON.parse(JSON.stringify(reply)))).toBe(true)
      expect(reply.payload.val).toBeUndefined()
      expect(context.requests[0]?.payload.jti).toEqual(expect.any(String))
      expect(reply.payload.req).toBe(context.requests[0]?.payload.jti)
      expect(context.client.verifiedServerID).toBe(normalizeDID(context.identity.id))
    } finally {
      await context.dispose()
    }
  })

  test('authenticates the same round trip over direct and HTTP transports', async () => {
    const identity = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    for (const serverID of [identity.id, getPeer4ShortForm(identity.id)]) {
      const context = await createSignedReplyContext({
        transportKind,
        identity,
        client: { serverID },
      })
      try {
        expect(context.client.verifiedServerID).toBeUndefined()
        await context.client.request('echo', { param: 'selected value' }).then((value) => {
          expect(value).toBe('selected value')
          expect(context.client.verifiedServerID).toBe(getPeer4ShortForm(identity.id))
        })
        await context.client.request('empty').then((value) => {
          expect(value).toBeUndefined()
          expect(context.client.verifiedServerID).toBe(getPeer4ShortForm(identity.id))
        })
        for (const [index, reply] of context.replies.entries()) {
          expect(isSignedToken(reply)).toBe(true)
          expect(reply.payload.req).toBe(context.requests[index]?.payload.jti)
        }
      } finally {
        await context.dispose()
      }
    }
  })

  test.each(failures)(
    'preserves signed server failures through client verification: %s',
    async (trigger, reason, msg) => {
      const release = Promise.withResolvers<string>()
      const started = Promise.withResolvers<void>()
      if (trigger === 'timeout') vi.useFakeTimers()
      const signer = randomIdentity()
      const replayCache = new MemoryReplayCache()
      const caller: SigningIdentity =
        trigger === 'replay'
          ? {
              id: signer.id,
              alg: signer.alg,
              signToken: (params) => {
                replayCache.checkAndRecord(
                  `${normalizeDID(signer.id)}:${params.payload.jti}`,
                  Date.now() + 60_000,
                )
                return signer.signToken(params)
              },
            }
          : signer
      const context = await createSignedReplyContext({
        transportKind,
        denied: trigger === 'denied authorisation',
        caller,
        missingHandler: trigger === 'missing handler',
        rewrite:
          trigger === 'wrong audience'
            ? (message, caller) => {
                return caller.signToken({
                  payload: { ...message.payload, aud: randomIdentity().id },
                })
              }
            : undefined,
        server: {
          ...(trigger === 'replay' ? { replay: { cache: replayCache } } : {}),
          ...(trigger === 'encryption' ? { encryptionPolicy: 'required' } : {}),
          ...(trigger === 'controller limit' ? { limits: { maxControllers: 0 } } : {}),
          ...(trigger === 'handler limit' ? { limits: { maxConcurrentHandlers: 0 } } : {}),
          ...(trigger === 'timeout'
            ? {
                limits: { controllerTimeoutMs: 100 },
                handlers: {
                  echo: () => {
                    started.resolve()
                    return release.promise
                  },
                },
              }
            : {}),
          ...(trigger === 'handler throw'
            ? {
                handlers: {
                  echo: () => {
                    throw new HandlerError(
                      EnkakuErrors.params(reason, { message: msg, data: { original: true } }),
                    )
                  },
                },
              }
            : {}),
          ...(trigger.includes('invocation')
            ? {
                onInvocation: () => {
                  throw trigger === 'invocation rejection'
                    ? new InvocationRejectedError({
                        error: EnkakuErrors.create(reason, { message: msg }),
                      })
                    : new Error('Private details')
                },
              }
            : {}),
        },
      })
      try {
        const outcome = context.client
          .request('echo', { param: 'failure' })
          .catch((error: unknown) => {
            expect(context.client.verifiedServerID).toBe(normalizeDID(context.identity.id))
            return error
          })
        if (trigger === 'timeout') {
          await started.promise
          await vi.advanceTimersByTimeAsync(200)
        }
        const error = await outcome
        expect(error).toBeInstanceOf(RequestError)
        expect(error).not.toBeInstanceOf(ServerAuthenticationError)
        expect(error).toMatchObject({
          code: EnkakuErrors.params(reason).code,
          reason,
          message: msg,
          data: trigger === 'handler throw' ? { original: true } : {},
        })
      } finally {
        release.resolve('released')
        if (trigger === 'timeout') vi.useRealTimers()
        await context.dispose()
      }
    },
  )

  test.each(['schema', 'signature', 'MESSAGE_TOO_LARGE'] as const)(
    'rejects pre-verification server failures as unsigned: %s',
    async (trigger) => {
      const context = await createSignedReplyContext({
        transportKind,
        server: trigger === 'MESSAGE_TOO_LARGE' ? { limits: { maxMessageSize: 1 } } : {},
        rewrite: async (message, caller) => {
          const token =
            trigger === 'schema'
              ? await caller.signToken({ payload: { ...message.payload, prm: 42 } })
              : message
          if (trigger === 'signature' && isSignedToken(token)) token.signature = 'A'.repeat(86)
          return token
        },
      })
      try {
        await assertUnsignedFailure(context.client.request('echo', { param: 'input' }))
        expect(context.replies[0]?.payload.data).toMatchObject({
          reason:
            trigger === 'schema'
              ? 'INVALID_MESSAGE'
              : trigger === 'signature'
                ? 'ACCESS_DENIED'
                : 'MESSAGE_TOO_LARGE',
        })
        expect(context.client.verifiedServerID).toBeUndefined()
      } finally {
        await context.dispose()
      }
    },
  )

  test('rejects replies to signed requests lacking jti', async () => {
    const context = await createSignedReplyContext({
      transportKind,
      rewrite: async (message, caller) => {
        const { jti: _jti, ...payload } = message.payload as Record<string, unknown>
        return caller.signToken({ payload })
      },
    })
    try {
      await assertUnsignedFailure(context.client.request('echo', { param: 'input' }))
      expect(context.requests[0]?.payload.jti).toBeUndefined()
      expect(isSignedToken(context.replies[0] as Token)).toBe(false)
    } finally {
      await context.dispose()
    }
  })

  test('authenticates delegated callers using the outer binding', async () => {
    const identity = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const caller = randomIdentity()
    const capability = await createCapability({
      signer: identity,
      payload: {
        sub: identity.id,
        aud: caller.id,
        act: 'echo',
        res: identity.id,
        jti: 'different-capability-challenge',
      },
    })
    const context = await createSignedReplyContext({
      transportKind,
      identity,
      caller,
      rewrite: (message) => {
        return caller.signToken({
          payload: { ...message.payload, sub: identity.id, cap: stringifyToken(capability) },
        })
      },
    })
    try {
      await expect(context.client.request('echo', { param: 'delegated' })).resolves.toBe(
        'delegated',
      )
      expect(context.replies[0]?.payload.req).toBe(context.requests[0]?.payload.jti)
      expect(context.replies[0]?.payload.req).not.toBe(capability.payload.jti)
    } finally {
      await context.dispose()
    }
  })

  test.each([true, false])(
    'keeps predicate exclusions compatible over both transports: sign all %s',
    async (signAll) => {
      for (const failure of [false, true]) {
        const context = await createSignedReplyContext({
          transportKind,
          client: { verifyReply: (procedure) => procedure === 'echo' || procedure === 'empty' },
          server: {
            signReply: signAll
              ? true
              : (procedure) => procedure === 'echo' || procedure === 'empty',
            ...(failure
              ? ({
                  onInvocation: ({ type }) => {
                    if (type !== 'request')
                      throw new InvocationRejectedError({
                        error: EnkakuErrors.create('ACCESS_DENIED', { message: 'Denied' }),
                      })
                  },
                } satisfies Partial<ServerBaseParams<Protocol>>)
              : {}),
          },
        })
        try {
          await expect(context.client.request('legacy')).resolves.toBe('legacy')
          expect(isSignedToken(context.replies[0] as Token)).toBe(signAll)
          expect(context.client.verifiedServerID).toBeUndefined()
          const stream = context.client.createStream('watch')
          if (failure)
            await expect(stream).rejects.toMatchObject({ code: 'EK04', reason: 'ACCESS_DENIED' })
          else {
            expect(await stream.readable.getReader().read()).toMatchObject({
              value: 'stream value',
            })
            await expect(stream).resolves.toBe('stream end')
          }
          const channel = context.client.createChannel('chat')
          if (failure)
            await expect(channel).rejects.toMatchObject({ code: 'EK04', reason: 'ACCESS_DENIED' })
          else {
            await channel.send('channel value')
            expect(await channel.readable.getReader().read()).toMatchObject({
              value: 'channel value',
            })
            await expect(channel).resolves.toBe('channel end')
          }
          const terminals = context.replies
            .filter((reply) => reply.payload.rid === stream.id || reply.payload.rid === channel.id)
            .filter((reply) => reply.payload.typ === 'result' || reply.payload.typ === 'error')
          expect(terminals).toHaveLength(2)
          for (const reply of terminals) {
            expect(isSignedToken(reply)).toBe(false)
            expect(reply.payload.req).toBeUndefined()
          }
        } finally {
          await context.dispose()
        }
      }
    },
  )
})

describe('signed HTTP failure and retry behaviour', () => {
  test.each([503, 204])('settles HTTP failures and no-content replies: %s', async (status) => {
    for (const verifyReply of [true, false]) {
      const context = await createSignedReplyContext({
        transportKind: 'HTTP',
        client: { verifyReply },
        fetchAdapter: async () => new Response(null, { status }),
      })
      try {
        const call = context.client.request('echo', { param: 'input' })
        await assertHTTPFailure(call, status)
        expect(context.client.verifiedServerID).toBeUndefined()
      } finally {
        await context.dispose()
      }
    }
  })

  test('returns a bound replay error after a lost HTTP response', async () => {
    let calls = 0
    let attempts = 0
    const context = await createSignedReplyContext({
      transportKind: 'HTTP',
      server: {
        handlers: {
          echo: () => {
            calls++
            return 'completed'
          },
        },
      },
      fetchAdapter: async (request, next) => {
        const response = await next(request)
        if (attempts++ === 0) {
          await response.text()
          throw Object.assign(new Error('Peer reset'), { code: 'ECONNRESET' })
        }
        return response
      },
    })
    try {
      await expect(context.client.request('echo', { param: 'input' })).rejects.toMatchObject({
        code: 'EK09',
        data: { reason: 'REPLAY_DETECTED' },
        message: 'Replay detected',
      })
      expect(context.client.verifiedServerID).toBe(normalizeDID(context.identity.id))
      expect(calls).toBe(1)
      expect(context.bodies).toHaveLength(2)
      expect(context.bodies[1]).toBe(context.bodies[0])
      expect(context.replies[1]?.payload.req).toBe(context.requests[0]?.payload.jti)
    } finally {
      await context.dispose()
    }
  })

  test('surfaces an in-flight peer-reset retry as an HTTP failure', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    let pending: Promise<Response> | undefined
    let calls = 0
    let attempts = 0
    const context = await createSignedReplyContext({
      transportKind: 'HTTP',
      server: {
        handlers: {
          echo: () => {
            calls++
            started.resolve()
            return release.promise
          },
        },
      },
      fetchAdapter: async (request, next) => {
        if (attempts++ === 0) {
          pending = next(request)
          await started.promise
          throw Object.assign(new Error('Peer reset'), { code: 'ECONNRESET' })
        }
        return next(request)
      },
    })
    try {
      await assertHTTPFailure(context.client.request('echo', { param: 'input' }), 409)
      expect(context.statuses).toEqual([409])
      expect(context.bodies).toHaveLength(2)
      expect(context.bodies[1]).toBe(context.bodies[0])
      expect(calls).toBe(1)
      expect(context.client.verifiedServerID).toBeUndefined()
    } finally {
      release.resolve('released')
      await pending
      await context.dispose()
    }
  })
})

describe.each(['direct', 'HTTP'] as const)(
  'abort-message reply bindings over %s',
  (transportKind) => {
    test('keeps abort-message errors distinct from execution acknowledgement', async () => {
      const release = Promise.withResolvers<string>()
      const acknowledgementReady = Promise.withResolvers<void>()
      const context = await createSignedReplyContext({
        transportKind,
        onReply: (message) => {
          if (EnkakuErrors.is(message.payload, 'REQUEST_ABORTED')) acknowledgementReady.resolve()
        },
        server: { handlers: { echo: () => release.promise } },
      })
      try {
        const started = context.events.once('handlerStart')
        const call = context.client.request('echo', { param: 'pending' })
        const rejected = expect(call).rejects.toMatchObject({
          code: 'EK10',
          reason: 'REQUEST_ABORTED',
        })
        const failed = context.events.once('handlerError')
        await started
        await context.write(
          createUnsignedToken({
            payload: { typ: 'abort', rid: call.id, rsn: 'forged', jti: 'abort-challenge' },
          }),
        )
        expect(await failed).toMatchObject({
          payload: { rid: call.id },
          error: { code: 'EK04', data: { reason: 'ACCESS_DENIED' } },
        })
        const aborted = context.events.once('handlerAbort')
        await context.write(
          await context.caller.signToken({
            payload: {
              typ: 'abort',
              rid: call.id,
              rsn: 'cancel',
              jti: 'legitimate-abort-challenge',
              iat: Math.floor(Date.now() / 1000),
              aud: context.identity.id,
            },
          }),
        )
        await aborted
        release.resolve('released')
        await acknowledgementReady.promise
        await rejected
        expect(context.replies).toHaveLength(1)
        const [acknowledgement] = context.replies
        expect(isSignedToken(acknowledgement as Token)).toBe(true)
        const verified = await verifyToken({ keyPurpose: 'write', token: acknowledgement as Token })
        expect(verified.payload).toMatchObject({
          typ: 'error',
          rid: call.id,
          code: 'EK10',
          data: { reason: 'REQUEST_ABORTED' },
          req: context.requests[0]?.payload.jti,
        })
        expect(verified.payload.req).not.toBe('legitimate-abort-challenge')
      } finally {
        release.resolve('released')
        await context.dispose()
      }
    })
  },
)
