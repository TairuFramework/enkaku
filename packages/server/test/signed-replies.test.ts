import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createCapability } from '@kokuin/capability'
import {
  createIdentity,
  createUnsignedToken,
  isSignedToken,
  randomIdentity,
  type SigningIdentity,
  stringifyToken,
  type Token,
  verifyToken,
} from '@kokuin/token'
import { defer } from '@sozai/async'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import {
  type AccessRules,
  HandlerError,
  InvocationRejectedError,
  type ProcedureHandlers,
  ReplySigningIdentityError,
  Server,
  type ServerBaseParams,
  serve,
} from '../src/index.js'
import { TestErrors } from './error-registry.js'

const protocol = {
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
  empty: { type: 'request' },
  watch: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const

type Protocol = typeof protocol

type SetupParams = Partial<Omit<ServerBaseParams<Protocol>, 'handlers'>> & {
  handlers?: Partial<ProcedureHandlers<Protocol>>
  missingHandler?: boolean
  accessRules?: AccessRules
  identity?: SigningIdentity
  bypass?: boolean
}

function setup(params: SetupParams = {}) {
  const identity = params.identity ?? randomIdentity()
  const caller = randomIdentity()
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const handlers: ProcedureHandlers<Protocol> = {
    echo: ({ param }) => param,
    empty: () => {},
    watch: () => 'done',
    chat: () => 'done',
  }
  const server = new Server<Protocol>({
    protocol,
    signReply: true,
    ...params,
    handlers: params.missingHandler
      ? ({} as ProcedureHandlers<Protocol>)
      : { ...handlers, ...params.handlers },
    identity,
    accessRules: params.accessRules ?? { '*': { allow: true } },
  })
  server.handle(transports.server, params.bypass ? { accessRules: false } : {})
  onTestFinished(async () => {
    await server.dispose()
    await transports.dispose()
  })
  async function message(extra: Record<string, unknown> = {}) {
    return caller.signToken({
      payload: Object.fromEntries(
        Object.entries({
          typ: 'request',
          prc: 'echo',
          prm: 'verified input',
          rid: crypto.randomUUID(),
          jti: 'outer-request-jti',
          aud: identity.id,
          iat: Math.floor(Date.now() / 1000),
          ...extra,
        }).filter(([, value]) => value !== undefined),
      ),
    })
  }
  async function write(token: Token) {
    await transports.client.write(token as AnyClientMessageOf<Protocol>)
  }
  async function read(): Promise<Token> {
    const response = await transports.client.read()
    expect(response.done).toBe(false)
    expect(response.value).toBeDefined()
    return response.value as Token
  }
  async function call(extra: Record<string, unknown> = {}) {
    await write(await message(extra))
    return read()
  }
  return { server, identity, caller, transports, message, write, read, call }
}

type AssertSignedParams = {
  token: Token
  issuer: string
  req?: string
  payload?: Record<string, unknown>
}

async function assertSigned({
  token,
  issuer,
  req = 'outer-request-jti',
  payload,
}: AssertSignedParams) {
  expect(isSignedToken(token)).toBe(true)
  const verified = await verifyToken({ keyPurpose: 'write', token })
  expect(verified.payload.req).toBe(req)
  expect(verified.payload.iss).toBe(issuer)
  expect(Number.isInteger(verified.payload.iat)).toBe(true)
  if (payload != null) expect(verified.payload).toMatchObject(payload)
  return verified.payload
}

function assertUnsigned(token: Token) {
  expect(isSignedToken(token)).toBe(false)
  expect(token.payload).not.toHaveProperty('req')
}

describe('signed request replies', () => {
  test.each(['Server', 'serve'] as const)(
    'preserves signed tokens with omission through %s',
    async (api) => {
      for (const omitSignedData of [undefined, false, true]) {
        const signer = randomIdentity()
        const signed: Array<Token> = []
        const identity: SigningIdentity = {
          ...signer,
          signToken: async (params) => {
            const token = Object.freeze(await signer.signToken(params))
            signed.push(token)
            return token
          },
        }
        const transports = new DirectTransports<
          AnyServerMessageOf<Protocol>,
          AnyClientMessageOf<Protocol>
        >()
        const params = {
          identity,
          signReply: true,
          omitSignedData,
          accessRules: { '*': { allow: true as const } },
          handlers: {
            echo: ({ param }) => param,
            empty: () => {},
            watch: () => 'done',
            chat: () => 'done',
          } satisfies ProcedureHandlers<Protocol>,
        }
        const server =
          api === 'serve'
            ? serve<Protocol>({ ...params, transport: transports.server })
            : new Server<Protocol>({ ...params, transports: [transports.server] })
        try {
          const request = await randomIdentity().signToken({
            payload: {
              typ: 'request' as const,
              prc: 'echo' as const,
              prm: 'value',
              rid: crypto.randomUUID(),
              aud: identity.id,
              jti: crypto.randomUUID(),
              iat: Math.floor(Date.now() / 1000),
            },
          })
          await transports.client.write(request)
          const { value } = await transports.client.read()
          expect(value?.payload).toMatchObject({ typ: 'result', val: 'value' })
          expect(signed).toHaveLength(1)
          expect(signed[0]).toHaveProperty('data', expect.any(String))
          if (omitSignedData) {
            expect(value).not.toHaveProperty('data')
            expect({ ...value, data: signed[0]?.data }).toEqual(signed[0])
          } else {
            expect(value).toBe(signed[0])
            expect(JSON.stringify(value)).toBe(JSON.stringify(signed[0]))
          }
          if (value == null) throw new Error('Missing reply')
          await expect(verifyToken({ keyPurpose: 'write', token: value })).resolves.toHaveProperty(
            'signature',
          )
        } finally {
          await server.dispose()
          await transports.dispose()
        }
      }
    },
  )

  test.each(['Server', 'serve'] as const)(
    'requires a signing server identity through %s',
    (api) => {
      const transports = new DirectTransports<
        AnyServerMessageOf<Protocol>,
        AnyClientMessageOf<Protocol>
      >()
      const handlers = {} as ProcedureHandlers<Protocol>
      for (const identity of [undefined, { id: randomIdentity().id }]) {
        const create = () => {
          const params = {
            handlers,
            limits: { cleanupTimeoutMs: 10 },
            signReply: true,
            ...(identity ? { identity } : { requireAuth: false as const }),
          }
          const server =
            api === 'Server'
              ? new Server<Protocol>(params)
              : serve<Protocol>({ ...params, transport: transports.server })
          onTestFinished(() => server.dispose())
        }
        expect(create).toThrow(ReplySigningIdentityError)
      }
      onTestFinished(() => transports.dispose())
    },
  )

  test.each(['echo', 'empty'] as const)(
    'signs selected results and valueless results: %s',
    async (prc) => {
      const fixture = setup({ signReply: (procedure: string) => procedure === prc })
      const payload = await assertSigned({
        token: await fixture.call({ prc, ...(prc === 'empty' ? { prm: undefined } : {}) }),
        issuer: fixture.identity.id,
      })
      expect(payload.typ).toBe('result')
      if (prc === 'empty') expect(payload.val).toBeUndefined()
      else expect(payload.val).toBe('verified input')
    },
  )

  test.each([
    ['denied authorisation', 'EK04', 'ACCESS_DENIED', 'Access denied'],
    ['wrong audience', 'EK04', 'ACCESS_DENIED', 'Invalid audience'],
    ['replay', 'EK09', 'REPLAY_DETECTED', 'Replay detected'],
    [
      'encryption',
      'EK02',
      'ENCRYPTION_REQUIRED',
      'Encryption required but message is not encrypted',
    ],
    ['invocation rejection', 'KB04', 'SECRET', 'Custom denial'],
    ['unexpected invocation throw', 'EK01', 'HANDLER_FAILED', 'Invocation hook failed'],
    ['controller limit', 'EK07', 'CONTROLLER_LIMIT', 'Server controller limit reached'],
    ['handler limit', 'EK07', 'HANDLER_LIMIT', 'Server handler limit reached'],
    ['missing handler', 'EK11', 'NO_HANDLER', 'No handler for procedure: echo'],
    ['handler throw', 'EK01', 'HANDLER_FAILED', 'Original handler failure'],
  ])('signs post-verification failures: %s', async (trigger, code, reason, msg) => {
    const fixture = setup({
      ...(trigger === 'denied authorisation' ? { accessRules: {} } : {}),
      ...(trigger === 'encryption' ? { encryptionPolicy: 'required' } : {}),
      ...(trigger === 'controller limit' ? { limits: { maxControllers: 0 } } : {}),
      ...(trigger === 'handler limit' ? { limits: { maxConcurrentHandlers: 0 } } : {}),
      ...(trigger === 'missing handler' ? { missingHandler: true } : {}),
      ...(trigger === 'handler throw'
        ? {
            handlers: {
              echo: () => {
                throw new HandlerError(
                  EnkakuErrors.params('HANDLER_FAILED', {
                    message: msg,
                    data: { original: true },
                  }),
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
                    error: TestErrors.create('SECRET', { message: msg }),
                  })
                : new Error('Private details')
            },
          }
        : {}),
    })
    const token = await fixture.message(
      trigger === 'wrong audience' ? { aud: randomIdentity().id } : {},
    )
    if (trigger === 'replay') {
      await fixture.write(token)
      await fixture.read()
    }
    await fixture.write(token)
    await assertSigned({
      token: await fixture.read(),
      issuer: fixture.identity.id,
      payload: {
        typ: 'error',
        code,
        msg,
        data: trigger === 'handler throw' ? { reason, original: true } : { reason },
      },
    })
  })

  test('signs post-verification failures: timeout', async () => {
    vi.useFakeTimers()
    const started = defer<void>()
    const release = defer<string>()
    const fixture = setup({
      limits: { controllerTimeoutMs: 100 },
      handlers: {
        echo: () => {
          started.resolve()
          return release.promise
        },
      },
    })
    try {
      await fixture.write(await fixture.message())
      await started.promise
      await vi.advanceTimersByTimeAsync(200)
      await assertSigned({
        token: await fixture.read(),
        issuer: fixture.identity.id,
        payload: {
          typ: 'error',
          code: 'EK09',
          data: { reason: 'HANDLER_TIMEOUT' },
          msg: 'Request timeout',
        },
      })
    } finally {
      release.resolve('finished')
      vi.useRealTimers()
    }
  })

  test.each(['missing flag', 'missing audience', 'other audience', 'own audience'] as const)(
    'binds capability replies to the outer token with %s',
    async (kind) => {
      const identity = await createIdentity({
        keys: [
          { purpose: 'write', alg: 'EdDSA' },
          { purpose: 'kem', alg: 'X-Wing' },
          { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
        ],
      })
      const fixture = setup({ identity })
      const capability = await createCapability({
        signer: fixture.identity,
        payload: {
          sub: fixture.identity.id,
          aud: fixture.caller.id,
          act: 'echo',
          res: fixture.identity.id,
          jti: 'inner-capability-jti',
        },
      })
      const token = await fixture.call({
        sub: fixture.identity.id,
        cap: stringifyToken(capability),
        doc: kind === 'missing flag' ? undefined : true,
        aud:
          kind === 'missing audience'
            ? undefined
            : kind === 'other audience'
              ? randomIdentity().id
              : identity.longForm,
      })
      if (kind === 'own audience') {
        expect(token.payload.iss).toBe(identity.id)
        const verified = await verifyToken({
          token,
          keyPurpose: 'write',
          resolver: () => identity.doc,
        })
        expect(verified.payload).toMatchObject({
          typ: 'result',
          req: 'outer-request-jti',
          val: 'verified input',
        })
        return
      }
      await assertSigned({
        token,
        issuer: identity.longForm,
        payload: { typ: 'result', val: 'verified input' },
      })
    },
  )

  test('uses the verified snapshot after authorisation yields', async () => {
    const entered = defer<void>()
    const release = defer<void>()
    const fixture = setup({
      accessRules: {
        echo: {
          allow: async () => {
            entered.resolve()
            await release.promise
            return true
          },
        },
      },
    })
    const token = await fixture.message()
    try {
      await fixture.write(token)
      await entered.promise
      token.payload.jti = 'mutated-jti'
      token.payload.prm = 'mutated input'
      release.resolve()
      await assertSigned({
        token: await fixture.read(),
        issuer: fixture.identity.id,
        payload: { typ: 'result', val: 'verified input' },
      })
    } finally {
      release.resolve()
    }
  })

  test('preserves transport context when hooks receive the verified snapshot', async () => {
    const transportContext = { request: new Request('https://example.com/rpc') }
    const contexts = new WeakMap<object, unknown>()
    let seen: unknown
    const fixture = setup({
      onInvocation: (context) => {
        seen = context.transport
      },
    })
    Object.assign(fixture.transports.server, {
      getMessageContext: (message: unknown) => {
        return message != null && typeof message === 'object' ? contexts.get(message) : undefined
      },
    })
    const token = await fixture.message()
    contexts.set(token, transportContext)
    await fixture.write(token)
    await assertSigned({
      token: await fixture.read(),
      issuer: fixture.identity.id,
      payload: { typ: 'result', val: 'verified input' },
    })
    expect(seen).toBe(transportContext)
  })

  test('does not inherit metadata from a colliding invalid frame', async () => {
    const entered = defer<void>()
    const release = defer<void>()
    const fixture = setup({
      accessRules: {
        echo: {
          allow: async () => {
            entered.resolve()
            await release.promise
            return true
          },
        },
      },
    })
    try {
      await fixture.write(await fixture.message({ rid: 'collision' }))
      await entered.promise
      const invalid = fixture.server.events.once('invalidMessage')
      await fixture.write(
        createUnsignedToken({
          payload: { typ: 'request', prc: 'echo', rid: 'collision', prm: 42 },
        }),
      )
      expect(await invalid).toMatchObject({
        message: { payload: { rid: 'collision' } },
        error: { code: 'EK02', data: { reason: 'INVALID_MESSAGE' } },
      })
      release.resolve()
      await assertSigned({
        token: await fixture.read(),
        issuer: fixture.identity.id,
        payload: { typ: 'result', val: 'verified input' },
      })
    } finally {
      release.resolve()
    }
  })

  test('signs the original execution abort acknowledgement', async () => {
    const started = defer<void>()
    const release = defer<string>()
    const fixture = setup({
      handlers: {
        echo: () => {
          started.resolve()
          return release.promise
        },
      },
    })
    try {
      await fixture.write(await fixture.message({ rid: 'aborted' }))
      await started.promise
      const aborted = fixture.server.events.once('handlerAbort')
      await fixture.write(
        await fixture.message({
          typ: 'abort',
          rid: 'aborted',
          rsn: 'cancel',
          jti: 'abort-message-jti',
          prc: undefined,
          prm: undefined,
        }),
      )
      await aborted
      release.resolve('finished')
      await assertSigned({
        token: await fixture.read(),
        issuer: fixture.identity.id,
        payload: {
          typ: 'error',
          code: 'EK10',
          data: { reason: 'REQUEST_ABORTED' },
          msg: 'Request aborted',
        },
      })
    } finally {
      release.resolve('finished')
    }
  })

  test('reports signing failures during disposal as write failures', async () => {
    const cause = new DOMException('Signing interrupted', 'AbortError')
    const signer = randomIdentity()
    const signing = defer<void>()
    const release = defer<void>()
    const identity: SigningIdentity = {
      id: signer.id,
      alg: signer.alg,
      signToken: async () => {
        signing.resolve()
        await release.promise
        throw cause
      },
    }
    const fixture = setup({ identity })
    const failed = fixture.server.events.once('writeFailed')
    const dropped = fixture.server.events.once('writeDropped')
    try {
      await fixture.write(await fixture.message())
      await signing.promise
      const disposing = fixture.server.dispose()
      release.resolve()
      const outcome = await Promise.race([
        failed.then((event) => ({ type: 'failed', ...event })),
        dropped.then((event) => ({ type: 'dropped', ...event })),
      ])
      expect(outcome.type).toBe('failed')
      expect(outcome.error).toBe(cause)
      await disposing
    } finally {
      release.resolve()
    }
  })

  test('reports signing failure without an unsigned fallback', async () => {
    const cause = new Error('Signing unavailable')
    const signer = randomIdentity()
    const identity: SigningIdentity = {
      id: signer.id,
      alg: signer.alg,
      signToken: async () => {
        throw cause
      },
    }
    const fixture = setup({ identity })
    let writes = 0
    const write = fixture.transports.server.write.bind(fixture.transports.server)
    fixture.transports.server.write = async (message) => {
      writes++
      await write(message)
    }
    const failed = fixture.server.events.once('writeFailed')
    await fixture.write(await fixture.message())
    const outcome = await Promise.race([
      failed,
      fixture.transports.client.read().then(() => undefined),
    ])
    expect(outcome?.error).toBe(cause)
    expect(writes).toBe(0)
  })
})

describe('unsigned reply regression guards', () => {
  test('forwards handler messages to a validating server with reply signing omitted', async () => {
    const downstream = setup({ signReply: undefined })
    const upstream = setup({
      identity: downstream.identity,
      signReply: undefined,
      handlers: {
        echo: async ({ message }) => {
          await downstream.write(message)
          const response = await downstream.read()
          if (response.payload.typ !== 'result' || typeof response.payload.val !== 'string') {
            throw new Error('Forwarded message rejected')
          }
          return response.payload.val
        },
      },
    })
    const reply = await upstream.call()
    expect(reply.payload).toMatchObject({ typ: 'result', val: 'verified input' })
    assertUnsigned(reply)
  })

  test.each(['schema', 'signature', 'size'] as const)(
    'leaves pre-verification failures unsigned: %s',
    async (trigger) => {
      const fixture = setup(trigger === 'size' ? { limits: { maxMessageSize: 1 } } : {})
      const token = await fixture.message(trigger === 'schema' ? { prm: 42 } : {})
      if (trigger === 'signature') token.signature = 'A'.repeat(86)
      await fixture.write(token)
      const reply = await fixture.read()
      assertUnsigned(reply)
      expect(reply.payload).toMatchObject(
        trigger === 'schema'
          ? { code: 'EK02', data: { reason: 'INVALID_MESSAGE' } }
          : trigger === 'size'
            ? { code: 'EK02', data: { reason: 'MESSAGE_TOO_LARGE' } }
            : { code: 'EK04', data: { reason: 'ACCESS_DENIED' } },
      )
    },
  )

  test('does not bind a signed request without jti', async () => {
    const fixture = setup()
    assertUnsigned(await fixture.call({ jti: undefined }))
  })

  test.each(['unsigned', 'invalid signature', 'replayed', 'wrong owner'] as const)(
    'never signs errors answering abort messages: %s',
    async (trigger) => {
      const started = defer<void>()
      const release = defer<string>()
      const fixture = setup({
        handlers: {
          echo: () => {
            started.resolve()
            return release.promise
          },
        },
      })
      try {
        const original = await fixture.message({ rid: 'abort-target' })
        await fixture.write(original)
        await started.promise
        const payload = {
          typ: 'abort',
          rid: 'abort-target',
          rsn: 'cancel',
          jti: 'abort-jti',
          iat: Math.floor(Date.now() / 1000),
        }
        const abort =
          trigger === 'unsigned'
            ? createUnsignedToken({
                payload: { typ: 'abort', rid: 'abort-target', rsn: 'cancel', jti: 'abort-jti' },
              })
            : await (trigger === 'wrong owner' ? randomIdentity() : fixture.caller).signToken({
                payload,
              })
        if (trigger === 'invalid signature' && isSignedToken(abort))
          abort.signature = 'A'.repeat(86)
        if (trigger === 'replayed') {
          const first = await fixture.caller.signToken({
            payload: { ...payload, rid: 'no-controller' },
          })
          await fixture.write(first)
          const barrier = await fixture.message({
            rid: 'barrier',
            jti: 'barrier-jti',
            prc: 'empty',
            prm: undefined,
          })
          await fixture.write(barrier)
          await fixture.read()
        }
        const failure = fixture.server.events.once('handlerError')
        await fixture.write(abort)
        expect((await failure).error).toMatchObject(
          trigger === 'replayed'
            ? { code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }
            : { code: 'EK04', data: { reason: 'ACCESS_DENIED' } },
        )
        release.resolve('finished')
        await assertSigned({
          token: await fixture.read(),
          issuer: fixture.identity.id,
          payload: { typ: 'result', val: 'finished' },
        })
      } finally {
        release.resolve('finished')
      }
    },
  )

  test.each([undefined, false, () => false])(
    'keeps unselected request replies unsigned: %s',
    async (signReply) => {
      const fixture = setup({ signReply })
      assertUnsigned(await fixture.call())
    },
  )

  test.each(['stream', 'channel'] as const)(
    'keeps long-lived replies unsigned: %s',
    async (typ) => {
      for (const signReply of [true, () => true]) {
        for (const failure of [false, true]) {
          const fixture = setup({
            signReply,
            ...(failure
              ? {
                  onInvocation: () => {
                    throw new InvocationRejectedError({
                      error: TestErrors.create('SECRET', { message: 'Denied' }),
                    })
                  },
                }
              : {}),
          })
          const reply = await fixture.call({
            typ,
            prc: typ === 'stream' ? 'watch' : 'chat',
            prm: undefined,
          })
          assertUnsigned(reply)
          expect(reply.payload.typ).toBe(failure ? 'error' : 'result')
        }
      }
    },
  )

  test('does not attest bypassed authentication', async () => {
    const fixture = setup({ bypass: true })
    assertUnsigned(await fixture.call())
  })
})
