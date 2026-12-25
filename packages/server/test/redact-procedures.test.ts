import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, randomIdentity } from '@kokuin/token'
import type { Logger } from '@sozai/log'
import type { Span, Tracer } from '@sozai/otel'
import { describe, expect, test, vi } from 'vitest'

import * as requests from '../src/handlers/request.js'
import {
  type AllowContext,
  HandlerError,
  type InvocationHook,
  InvocationRejectedError,
  type ProcedureHandlers,
  type ServerEvents,
  type ServerParams,
  serve,
} from '../src/index.js'
import { TestErrors } from './error-registry.js'

const SECRET = 'sk-top-secret-value'

const param = {
  type: 'object',
  properties: { secret: { type: 'string' }, fail: { type: 'boolean' } },
  required: ['secret', 'fail'],
  additionalProperties: false,
} as const

function procedures<Prefix extends string>(prefix: Prefix) {
  return {
    [`${prefix}Event`]: { type: 'event', data: param },
    [`${prefix}Request`]: { type: 'request', param, result: { type: 'string' } },
    [`${prefix}Stream`]: {
      type: 'stream',
      param,
      receive: { type: 'string' },
      result: { type: 'string' },
    },
    [`${prefix}Channel`]: {
      type: 'channel',
      param,
      send: { type: 'string' },
      receive: { type: 'string' },
      result: { type: 'string' },
    },
  } as unknown as Record<
    `${Prefix}${'Event' | 'Request' | 'Stream' | 'Channel'}`,
    ProtocolDefinition[string]
  >
}

const protocol = {
  ...procedures('secret'),
  ...procedures('plain'),
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

type Input = { secret: string; fail: boolean }

function fail(input: Input): never {
  throw new Error(`handler failed with ${input.secret}`, { cause: new Error(input.secret) })
}

function createHandlers(): ProcedureHandlers<Protocol> {
  const handlers: Record<string, unknown> = {}
  for (const prefix of ['secret', 'plain']) {
    handlers[`${prefix}Event`] = (ctx: { data: Input }) => {
      if (ctx.data.fail) fail(ctx.data)
    }
    handlers[`${prefix}Request`] = (ctx: { param: Input }) => {
      if (ctx.param.fail) fail(ctx.param)
      return ctx.param.secret
    }
    handlers[`${prefix}Stream`] = async (ctx: {
      param: Input
      writable: WritableStream<string>
    }) => {
      const writer = ctx.writable.getWriter()
      await writer.write(ctx.param.secret)
      writer.releaseLock()
      if (ctx.param.fail) fail(ctx.param)
      return ctx.param.secret
    }
    handlers[`${prefix}Channel`] = async (ctx: {
      param: Input
      readable: ReadableStream<string>
      writable: WritableStream<string>
    }) => {
      const reader = ctx.readable.getReader()
      const received = await reader.read()
      reader.releaseLock()
      const writer = ctx.writable.getWriter()
      await writer.write(received.value as string)
      writer.releaseLock()
      if (ctx.param.fail) fail(ctx.param)
      return ctx.param.secret
    }
  }
  return handlers as unknown as ProcedureHandlers<Protocol>
}

type LogRecord = { level: string; message: string; properties: unknown }

function createRecordingLogger(records: Array<LogRecord>): Logger {
  const logger: Record<string, unknown> = {}
  for (const level of ['trace', 'debug', 'info', 'warn', 'warning', 'error', 'fatal']) {
    logger[level] = (message: string, properties?: unknown) => {
      records.push({ level, message, properties })
    }
  }
  logger.getChild = () => logger
  logger.with = () => logger
  return logger as unknown as Logger
}

function createRecordingTracer(records: Array<LogRecord>): Tracer {
  return {
    startSpan(name: string, options?: unknown) {
      records.push({ level: 'span', message: `${name}.startSpan`, properties: options })
      const span: Record<string, unknown> = {
        isRecording: () => true,
        spanContext: () => {
          return { traceId: '1'.repeat(32), spanId: '1'.repeat(16), traceFlags: 1 }
        },
      }
      for (const method of [
        'addEvent',
        'addLink',
        'addLinks',
        'end',
        'recordException',
        'setAttribute',
        'setAttributes',
        'setStatus',
        'updateName',
      ]) {
        span[method] = (...args: Array<unknown>) => {
          records.push({ level: 'span', message: `${name}.${method}`, properties: args })
          return span
        }
      }
      return span as unknown as Span
    },
  } as unknown as Tracer
}

function serialise(value: unknown, seen = new WeakSet<object>()): string {
  if (value == null || typeof value !== 'object') {
    return String(value)
  }
  if (seen.has(value)) {
    return '[circular]'
  }
  seen.add(value)
  const parts: Array<string> = []
  if (value instanceof Error) {
    parts.push(value.name, value.message, serialise(value.cause, seen))
    const extra = value as unknown as Record<string, unknown>
    for (const key of ['value', 'errors', 'data']) {
      if (key in extra) {
        parts.push(serialise(extra[key], seen))
      }
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    parts.push(key, serialise(entry, seen))
  }
  return parts.join(' ')
}

function recordsWithSecret(records: Array<LogRecord>): Array<LogRecord> {
  return records.filter((record) => {
    return `${record.message} ${serialise(record.properties)}`.includes(SECRET)
  })
}

type Message = AnyClientMessageOf<Protocol>

function token(payload: Record<string, unknown>): Message {
  return createUnsignedToken({ payload }) as unknown as Message
}

async function run(
  prefix: 'secret' | 'plain',
  options: Pick<ServerParams<Protocol>, 'redactProcedures'>,
): Promise<Array<LogRecord>> {
  const records: Array<LogRecord> = []
  const transports = new DirectTransports<AnyServerMessageOf<Protocol>, Message>()
  const server = serve<Protocol>({
    ...options,
    requireAuth: false,
    handlers: createHandlers(),
    logger: createRecordingLogger(records),
    tracer: createRecordingTracer(records),
    protocol,
    transport: transports.server,
  })

  const ended: Array<string> = []
  server.events.on('handlerEnd', ({ procedure }) => {
    ended.push(procedure)
  })

  const replies: Array<Record<string, unknown>> = []
  const reading = (async () => {
    while (true) {
      const next = await transports.client.read()
      if (next.done) return
      replies.push(next.value.payload as Record<string, unknown>)
    }
  })()

  let expectedEnds = 0
  for (const failing of [false, true]) {
    const prm = { secret: SECRET, fail: failing }
    const suffix = failing ? 'fail' : 'ok'
    await transports.client.write(token({ typ: 'event', prc: `${prefix}Event`, data: prm }))
    await transports.client.write(
      token({ typ: 'request', prc: `${prefix}Request`, rid: `r-${suffix}`, prm }),
    )
    await transports.client.write(
      token({ typ: 'stream', prc: `${prefix}Stream`, rid: `s-${suffix}`, prm }),
    )
    await transports.client.write(
      token({ typ: 'channel', prc: `${prefix}Channel`, rid: `c-${suffix}`, prm }),
    )
    await transports.client.write(
      token({ typ: 'send', prc: `${prefix}Channel`, rid: `c-${suffix}`, val: SECRET }),
    )
    expectedEnds += 4
  }

  await transports.client.write(
    token({
      typ: 'request',
      prc: `${prefix}Request`,
      rid: 'r-invalid',
      prm: { secret: SECRET, fail: false, extra: SECRET },
    }),
  )
  await transports.client.write(
    token({
      typ: 'channel',
      prc: `${prefix}Channel`,
      rid: 'c-invalid',
      prm: { secret: 'x', fail: false },
    }),
  )
  await transports.client.write(
    token({ typ: 'send', prc: `${prefix}Channel`, rid: 'c-invalid', val: { leak: SECRET } }),
  )
  await transports.client.write(
    token({ typ: 'send', prc: `${prefix}Channel`, rid: 'c-invalid', val: 'x' }),
  )
  expectedEnds += 1

  await expect.poll(() => ended.length, { timeout: 2000 }).toBe(expectedEnds)

  await server.dispose()
  await transports.dispose()
  await reading

  const byRID = (rid: string) => replies.filter((reply) => reply.rid === rid)
  expect(byRID('r-ok')).toEqual([{ typ: 'result', rid: 'r-ok', val: SECRET }])
  expect(byRID('r-fail')).toEqual([
    expect.objectContaining({
      typ: 'error',
      rid: 'r-fail',
      code: 'EK01',
      data: { reason: 'HANDLER_FAILED' },
    }),
  ])
  expect(byRID('s-ok').map((reply) => reply.typ)).toEqual(['receive', 'result'])
  expect(byRID('c-fail').map((reply) => reply.typ)).toEqual(['receive', 'error'])
  expect(byRID('r-invalid')).toEqual([
    expect.objectContaining({ typ: 'error', code: 'EK02', data: { reason: 'INVALID_MESSAGE' } }),
  ])

  return records
}

describe('redactProcedures', () => {
  test('logs payloads of procedures not redacted', async () => {
    const records = await run('plain', { redactProcedures: ['secretRequest'] })
    const leaked = recordsWithSecret(records).map((record) => record.message)
    expect(leaked).toEqual(
      expect.arrayContaining([
        'handle event {procedure} with data: {data}',
        'handler error for event {procedure} with data {data}: {error}',
        'handle request {procedure} with ID {rid} and param: {param}',
        'send result to {type} {procedure} with ID {rid}: {result}',
        'handler {procedure} (rid={rid}) threw: {message}',
        'send error to {type} {procedure} with ID {rid}: {error}',
        'send value to stream {procedure} with ID {rid}: {val}',
        'send value to channel {procedure} with ID {rid}: {val}',
        'received value from channel {procedure} with ID {rid}: {value}',
        'received invalid message',
      ]),
    )
  })

  test('never logs payloads of procedures in the list', async () => {
    const records = await run('secret', {
      redactProcedures: ['secretEvent', 'secretRequest', 'secretStream', 'secretChannel'],
    })
    expect(recordsWithSecret(records)).toEqual([])
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'warn',
          properties: expect.objectContaining({
            procedure: 'secretRequest',
            rid: 'r-fail',
            code: 'EK01',
            reason: 'HANDLER_FAILED',
            name: 'Error',
          }),
        }),
        expect.objectContaining({
          properties: expect.objectContaining({ procedure: 'secretChannel', rid: 'c-ok' }),
        }),
        expect.objectContaining({
          level: 'span',
          properties: [
            'enkaku.validation',
            {
              'enkaku.validation.success': false,
              'enkaku.validation.error': 'Error details redacted',
            },
          ],
        }),
      ]),
    )
  })

  test('never logs payloads of procedures matched by a predicate', async () => {
    const records = await run('secret', {
      redactProcedures: (procedure) => procedure.startsWith('secret'),
    })
    expect(recordsWithSecret(records)).toEqual([])
  })
})

describe('redactProcedures with an invocation hook', () => {
  const hooks = {
    'a failing hook': () => {
      throw new Error(`hook failed with ${SECRET}`)
    },
    'a rejecting hook': () => {
      throw new InvocationRejectedError({
        error: TestErrors.create('SECRET', { message: `denied ${SECRET}` }),
      })
    },
  } satisfies Record<string, InvocationHook>

  async function invoke(
    redactProcedures: Array<string>,
    onInvocation: InvocationHook,
  ): Promise<Array<LogRecord>> {
    const records: Array<LogRecord> = []
    const transports = new DirectTransports<AnyServerMessageOf<Protocol>, Message>()
    const server = serve<Protocol>({
      redactProcedures,
      requireAuth: false,
      handlers: createHandlers(),
      logger: createRecordingLogger(records),
      tracer: createRecordingTracer(records),
      protocol,
      transport: transports.server,
      onInvocation,
    })
    await transports.client.write(
      token({
        typ: 'request',
        prc: 'secretRequest',
        rid: 'r1',
        prm: { secret: SECRET, fail: false },
      }),
    )
    const reply = await transports.client.read()
    expect(reply.value?.payload).toEqual(expect.objectContaining({ typ: 'error', rid: 'r1' }))
    await server.dispose()
    await transports.dispose()
    return records
  }

  test('logs the hook failure cause of procedures not redacted', async () => {
    const records = await invoke([], hooks['a failing hook'])
    expect(recordsWithSecret(records).map((record) => record.message)).toEqual(
      expect.arrayContaining(['invocation hook failed', 'enkaku.server.handle.recordException']),
    )
  })

  test('records the rejection message in spans of procedures not redacted', async () => {
    const records = await invoke([], hooks['a rejecting hook'])
    expect(recordsWithSecret(records).map((record) => record.message)).toEqual(
      expect.arrayContaining([
        'enkaku.server.handle.setAttribute',
        'enkaku.server.handle.recordException',
      ]),
    )
  })

  test.each(Object.keys(hooks) as Array<keyof typeof hooks>)(
    'never logs or traces details of %s',
    async (hook) => {
      const records = await invoke(['secretRequest'], hooks[hook])
      expect(recordsWithSecret(records)).toEqual([])
      const code = hook === 'a failing hook' ? 'EK01:HANDLER_FAILED' : 'KB04:SECRET'
      expect(records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: 'enkaku.server.handle.setStatus',
            properties: [{ code: 2, message: 'Error details redacted' }],
          }),
          expect.objectContaining({
            message: 'enkaku.server.handle.setAttribute',
            properties: ['enkaku.error.code', code],
          }),
          expect.objectContaining({
            message: 'enkaku.server.handle.recordException',
            properties: [{ name: 'Error', code }],
          }),
        ]),
      )
    },
  )

  test('keeps logging metadata of a failing hook for redacted procedures', async () => {
    const records = await invoke(['secretRequest'], hooks['a failing hook'])
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'warn',
          properties: {
            procedure: 'secretRequest',
            rid: 'r1',
            name: 'Error',
            code: 'EK01',
            reason: 'HANDLER_FAILED',
          },
        }),
      ]),
    )
  })
})

const sinkChannel = {
  type: 'channel',
  send: { type: 'string' },
  receive: { type: 'string' },
  result: { type: 'string' },
} as const

const edgeProtocol = {
  secretNoParam: { type: 'request', result: { type: 'string' } },
  secretPing: { type: 'event' },
  secretRequest: { type: 'request', param, result: { type: 'string' } },
  secretSink: sinkChannel,
  plainSink: sinkChannel,
  secretEcho: sinkChannel,
  slowRequest: { type: 'request', result: { type: 'string' } },
  plainEcho: sinkChannel,
} as const satisfies ProtocolDefinition
type EdgeProtocol = typeof edgeProtocol
type EdgeMessage = AnyClientMessageOf<EdgeProtocol>

function createEdgeHandlers(): ProcedureHandlers<EdgeProtocol> {
  const sink = async (ctx: { readable: ReadableStream<string> }) => {
    await ctx.readable.cancel(new Error(`cancelled with ${SECRET}`))
    await new Promise((resolve) => setTimeout(resolve, 100))
    return 'done'
  }
  const echo = async (ctx: {
    readable: ReadableStream<string>
    writable: WritableStream<string>
  }) => {
    const reader = ctx.readable.getReader()
    const received = await reader.read()
    reader.releaseLock()
    const writer = ctx.writable.getWriter()
    await writer.write(received.value as string)
    writer.releaseLock()
    return 'done'
  }
  return {
    secretNoParam: () => SECRET,
    secretPing: () => {
      throw new Error(SECRET)
    },
    secretRequest: (ctx: { param: Input }) => ctx.param.secret,
    secretSink: sink,
    plainSink: sink,
    secretEcho: echo,
    slowRequest: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return 'slow'
    },
    plainEcho: echo,
  } as unknown as ProcedureHandlers<EdgeProtocol>
}

function startEdge(options: Partial<ServerParams<EdgeProtocol>>) {
  const records: Array<LogRecord> = []
  const transports = new DirectTransports<AnyServerMessageOf<EdgeProtocol>, EdgeMessage>()
  const server = serve<EdgeProtocol>({
    requireAuth: false,
    handlers: createEdgeHandlers(),
    logger: createRecordingLogger(records),
    tracer: createRecordingTracer(records),
    protocol: edgeProtocol,
    transport: transports.server,
    ...options,
  } as ServerParams<EdgeProtocol> & { transport: typeof transports.server })
  const write = (payload: Record<string, unknown>) => {
    return transports.client.write(createUnsignedToken({ payload }) as unknown as EdgeMessage)
  }
  const stop = async () => {
    await server.dispose()
    await transports.dispose()
  }
  return { records, server, transports, write, stop }
}

describe('redactProcedures edge cases', () => {
  async function sendToSink(redactProcedures?: Array<string>): Promise<Array<LogRecord>> {
    const edge = startEdge({ redactProcedures })
    const writeFailed = edge.server.events.once('writeFailed')
    await edge.write({ typ: 'channel', prc: 'secretSink', rid: 'k1' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await edge.write({ typ: 'send', prc: 'plainSink', rid: 'k1', val: { leak: SECRET } })
    await edge.write({ typ: 'send', rid: 'k1', val: { leak: SECRET } })
    await edge.write({ typ: 'send', prc: 'secretSink', rid: 'k1', val: SECRET })
    await writeFailed
    await edge.stop()
    return edge.records
  }

  test('logs channel send failures of channels not redacted', async () => {
    const records = await sendToSink()
    expect(recordsWithSecret(records).map((record) => record.message)).toEqual(
      expect.arrayContaining([
        'received invalid message',
        'failed to write send value to channel {rid}',
      ]),
    )
  })

  test('keys channel sends on the live channel, not the client procedure', async () => {
    const records = await sendToSink(['secretSink'])
    expect(recordsWithSecret(records)).toEqual([])
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: 'failed to write send value to channel {rid}: {name}',
          properties: { rid: 'k1', name: 'Error' },
        }),
      ]),
    )
  })

  test('fails closed on invalid messages naming no known procedure', async () => {
    const edge = startEdge({ redactProcedures: ['secretRequest'] })
    await edge.write({ typ: 'request', prc: 'secretRequst', rid: 'm1', prm: { secret: SECRET } })
    await edge.write({ typ: 'request', prc: 42, rid: 'm2', prm: { secret: SECRET } })
    await edge.write({ typ: 'request', rid: 'm3', prm: { secret: SECRET } })
    for (let i = 0; i < 3; i++) {
      await edge.transports.client.read()
    }
    await edge.stop()
    expect(recordsWithSecret(edge.records)).toEqual([])
    expect(edge.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: 'received invalid {type} message with ID {rid}',
          properties: { type: 'request', rid: 'm1' },
        }),
      ]),
    )
  })

  test.each([
    ['request', { prc: 'secretRequest', prm: { secret: SECRET } }],
    ['channel', { prc: 'secretSink', prm: SECRET, extra: SECRET }],
    ['request', { prc: 42, prm: SECRET }],
    ['send', { prc: 'secretSink', val: { leak: SECRET } }],
  ])('redacts an invalid %s that reuses the ID of another call', async (typ, fields) => {
    const edge = startEdge({ redactProcedures: ['secretRequest', 'secretSink'] })
    const invalid = edge.server.events.once('invalidMessage')
    const started = edge.server.events.once('handlerStart')
    await edge.write({ typ: 'channel', prc: 'plainEcho', rid: 'k1' })
    await started
    await edge.write({ typ, rid: 'k1', ...fields })
    await invalid
    await edge.stop()
    expect(recordsWithSecret(edge.records)).toEqual([])
  })

  test('logs invalid messages naming no known procedure without the option', async () => {
    const edge = startEdge({})
    await edge.write({ typ: 'request', prc: 'secretRequst', rid: 'm1', prm: { secret: SECRET } })
    await edge.transports.client.read()
    await edge.stop()
    expect(recordsWithSecret(edge.records).map((record) => record.message)).toEqual([
      'received invalid message',
    ])
  })

  test('treats a throwing predicate as redacted', async () => {
    const edge = startEdge({
      redactProcedures: () => {
        throw new Error('predicate failed')
      },
    })
    await edge.write({
      typ: 'request',
      prc: 'secretRequest',
      rid: 'p1',
      prm: { secret: SECRET, fail: false },
    })
    const reply = await edge.transports.client.read()
    expect(reply.value?.payload).toEqual({ typ: 'result', rid: 'p1', val: SECRET })
    await edge.stop()
    expect(recordsWithSecret(edge.records)).toEqual([])
  })

  test('redacts procedures without param or event data', async () => {
    const edge = startEdge({ redactProcedures: ['secretNoParam', 'secretPing'] })
    const ended: Array<string> = []
    edge.server.events.on('handlerEnd', ({ procedure }) => {
      ended.push(procedure)
    })
    await edge.write({ typ: 'request', prc: 'secretNoParam', rid: 'n1' })
    await edge.write({ typ: 'event', prc: 'secretPing' })
    const reply = await edge.transports.client.read()
    expect(reply.value?.payload).toEqual({ typ: 'result', rid: 'n1', val: SECRET })
    await expect.poll(() => ended.length).toBe(2)
    await edge.stop()
    expect(recordsWithSecret(edge.records)).toEqual([])
    expect(edge.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: 'handler error for event {procedure}: {name} with code {code}',
        }),
      ]),
    )
  })

  async function authenticated(redactProcedures?: Array<string>): Promise<Array<LogRecord>> {
    const serverIdentity = randomIdentity()
    const allowed = randomIdentity()
    const denied = randomIdentity()
    const refused = Promise.withResolvers<void>()
    const handlers = createEdgeHandlers()
    const secretRequest: ProcedureHandlers<EdgeProtocol>['secretRequest'] = async (ctx) => {
      await refused.promise
      return await handlers.secretRequest(ctx)
    }
    const edge = startEdge({
      handlers: { ...handlers, secretRequest },
      redactProcedures,
      requireAuth: undefined,
      identity: serverIdentity,
      accessRules: {
        secretRequest: {
          allow: (ctx: AllowContext) => {
            if (ctx.payload.iss !== allowed.id) {
              throw new Error(`denied ${JSON.stringify(ctx.payload)}`)
            }
            return true
          },
        },
      },
    } as unknown as Partial<ServerParams<EdgeProtocol>>)
    const now = Math.floor(Date.now() / 1000)
    const payload = (rid: string, time: { exp: number } | { iat: number } = { exp: now + 60 }) => {
      return {
        typ: 'request',
        aud: serverIdentity.id,
        prc: 'secretRequest',
        rid,
        prm: { secret: SECRET, fail: false },
        ...time,
      } as const
    }
    const deniedMessage = await denied.signToken({ payload: payload('a1') })
    await edge.transports.client.write(deniedMessage as unknown as EdgeMessage)
    const replayed = await allowed.signToken({ payload: payload('a2') })
    const errors = vi.fn(({ error }: ServerEvents['handlerError']) => {
      if (error.reason === 'REPLAY_DETECTED') refused.resolve()
    })
    edge.server.events.on('handlerError', errors)
    await edge.transports.client.write(replayed as unknown as EdgeMessage)
    await edge.transports.client.write(replayed as unknown as EdgeMessage)
    const stale = await allowed.signToken({ payload: payload('a3', { iat: now - 120 }) })
    await edge.transports.client.write(stale as unknown as EdgeMessage)
    const codes: Array<unknown> = []
    for (let i = 0; i < 3; i++) {
      const reply = await edge.transports.client.read()
      const replyPayload = reply.value?.payload
      codes.push(
        replyPayload?.typ === 'error'
          ? `${replyPayload.code}:${replyPayload.data.reason}`
          : replyPayload?.typ,
      )
    }
    expect(codes.sort()).toEqual(
      ['EK02:INVALID_MESSAGE_TIME', 'EK04:ACCESS_DENIED', 'result'].sort(),
    )
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ code: 'EK09', data: { reason: 'REPLAY_DETECTED' } }),
        }),
      ),
    )
    await edge.stop()
    return edge.records
  }

  test('records auth failure reasons in spans of procedures not redacted', async () => {
    const records = await authenticated()
    expect(recordsWithSecret(records).map((record) => record.message)).toEqual(
      expect.arrayContaining(['enkaku.server.handle.setAttribute']),
    )
  })

  test('never traces auth or replay failure details of redacted procedures', async () => {
    const records = await authenticated(['secretRequest'])
    expect(recordsWithSecret(records)).toEqual([])
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: 'enkaku.server.handle.setAttribute',
          properties: ['enkaku.error.code', 'EK04:ACCESS_DENIED'],
        }),
        expect.objectContaining({
          message: 'enkaku.server.handle.setAttribute',
          properties: ['enkaku.error.code', 'EK09:REPLAY_DETECTED'],
        }),
        expect.objectContaining({
          message: 'enkaku.server.handle.setAttribute',
          properties: ['enkaku.error.code', 'EK02:INVALID_MESSAGE_TIME'],
        }),
        expect.objectContaining({
          message: 'enkaku.server.handle.setAttribute',
          properties: ['enkaku.auth.reason', 'replay_stale'],
        }),
        expect.objectContaining({
          message: 'enkaku.server.handle.setStatus',
          properties: [{ code: 2, message: 'Error details redacted' }],
        }),
      ]),
    )
  })
})

describe('channel send routing', () => {
  test.each([
    ['a channel not redacted', 'plainEcho', 'secretEcho', undefined],
    ['a redacted channel', 'secretEcho', 'plainEcho', ['secretEcho']],
  ])('delivers only sends naming the procedure of %s', async (_, channel, other, redact) => {
    const edge = startEdge({ redactProcedures: redact })
    const invalid: Array<unknown> = []
    edge.server.events.on('invalidMessage', (event) => {
      invalid.push(event)
    })
    await edge.write({ typ: 'channel', prc: channel, rid: 'e1' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await edge.write({ typ: 'send', prc: other, rid: 'e1', val: SECRET })
    await edge.write({ typ: 'send', prc: channel, rid: 'e1', val: 'right' })
    const replies: Array<Record<string, unknown>> = []
    while (replies.at(-1)?.typ !== 'result') {
      const next = await edge.transports.client.read()
      replies.push(next.value?.payload as Record<string, unknown>)
    }
    await edge.stop()
    expect(replies).toEqual([
      expect.objectContaining({
        typ: 'error',
        rid: 'e1',
        code: 'EK02',
        data: { reason: 'INVALID_MESSAGE' },
      }),
      { typ: 'receive', rid: 'e1', val: 'right' },
      { typ: 'result', rid: 'e1', val: 'done' },
    ])
    expect(invalid).toHaveLength(1)
    if (redact != null) {
      expect(recordsWithSecret(edge.records)).toEqual([])
    }
  })

  test('rejects a send to a request rid without a protocol', async () => {
    const edge = startEdge({ protocol: undefined })
    const invalid: Array<unknown> = []
    edge.server.events.on('invalidMessage', (event) => {
      invalid.push(event)
    })
    await edge.write({ typ: 'request', prc: 'slowRequest', rid: 'q1' })
    await edge.write({ typ: 'send', prc: 'slowRequest', rid: 'q1', val: 'x' })
    const replies: Array<Record<string, unknown>> = []
    while (replies.at(-1)?.typ !== 'result') {
      const next = await edge.transports.client.read()
      replies.push(next.value?.payload as Record<string, unknown>)
    }
    await edge.stop()
    expect(replies).toEqual([
      expect.objectContaining({
        typ: 'error',
        rid: 'q1',
        code: 'EK02',
        data: { reason: 'INVALID_MESSAGE' },
      }),
      { typ: 'result', rid: 'q1', val: 'slow' },
    ])
    expect(invalid).toHaveLength(1)
  })

  test('redacts invalid sends while channel auth is pending', async () => {
    const serverIdentity = randomIdentity()
    const client = randomIdentity()
    let release = () => {}
    const allowed = new Promise<void>((resolve) => {
      release = resolve
    })
    const edge = startEdge({
      redactProcedures: ['secretEcho'],
      requireAuth: undefined,
      identity: serverIdentity,
      accessRules: {
        '*': {
          allow: async () => {
            await allowed
            return true
          },
        },
      },
    } as unknown as Partial<ServerParams<EdgeProtocol>>)
    const exp = Math.floor(Date.now() / 1000) + 60
    const open = await client.signToken({
      payload: { typ: 'channel', aud: serverIdentity.id, prc: 'secretEcho', rid: 'w1', exp },
    })
    await edge.transports.client.write(open as unknown as EdgeMessage)
    const invalid = edge.server.events.once('invalidMessage')
    const failed = edge.server.events.once('handlerError')
    await edge.write({ typ: 'send', prc: 'plainEcho', rid: 'w1', val: { leak: SECRET } })
    expect((await invalid).error).toMatchObject({
      code: 'EK02',
      data: { reason: 'INVALID_MESSAGE' },
    })
    expect((await failed).error).toMatchObject({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } })
    release()
    await edge.transports.client.write(
      (await client.signToken({
        payload: { typ: 'abort', rid: 'w1', exp, jti: crypto.randomUUID() },
      })) as EdgeMessage,
    )
    expect((await edge.transports.client.read()).value?.payload).toMatchObject({ code: 'EK10' })
    await edge.stop()
    expect(recordsWithSecret(edge.records)).toEqual([])
  })
})

test.each(['handler', 'encryption', 'errno'] as const)('redacts %s failures', async (failure) => {
  const records: Array<LogRecord> = []
  const transports = new DirectTransports<AnyServerMessageOf<Protocol>, Message>()
  const error = new HandlerError({ code: 'KB04', data: { reason: SECRET } })
  const fail = () => {
    throw error
  }
  const server = serve<Protocol>({
    requireAuth: false,
    encryptionPolicy: failure === 'encryption' ? 'required' : 'none',
    redactProcedures: ['secretRequest', 'secretEvent'],
    handlers: { ...createHandlers(), secretRequest: fail, secretEvent: fail },
    logger: createRecordingLogger(records),
    tracer: createRecordingTracer(records),
    transport: transports.server,
  })
  const handle = vi.spyOn(requests, 'handleRequest')

  try {
    if (failure === 'errno') {
      handle.mockReturnValueOnce(
        Object.assign(new Error(SECRET, { cause: TestErrors.create('SECRET') }), {
          code: 'ENOENT',
        }),
      )
    }
    const input = { secret: SECRET, fail: true }
    if (failure === 'handler') {
      await transports.client.write(token({ typ: 'event', prc: 'secretEvent', data: input }))
    }
    await transports.client.write(
      token({ typ: 'request', prc: 'secretRequest', rid: 'r1', prm: input }),
    )
    const reply = await transports.client.read()

    if (failure === 'handler') {
      expect(reply.value?.payload).toMatchObject({ data: { reason: SECRET } })
      expect(recordsWithSecret(records)).toEqual([])
    } else {
      const code = failure === 'errno' ? 'ENOENT' : 'EK02:ENCRYPTION_REQUIRED'
      expect(records).toContainEqual(
        expect.objectContaining({ properties: ['enkaku.error.code', code] }),
      )
      expect(serialise(records)).not.toContain('KB04:SECRET')
    }
  } finally {
    handle.mockRestore()
    await server.dispose()
    await transports.dispose()
  }
})
