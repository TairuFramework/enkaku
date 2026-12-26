import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, randomIdentity } from '@kokuin/token'
import { describe, expect, onTestFinished, test } from 'vitest'

import { type ProcedureHandlers, type ServerParams, serve } from '../src/index.js'
import {
  createRecordingLogger,
  createRecordingTracer,
  type LogRecord,
  serialise,
} from './recording.js'

const protocol = {
  echo: {
    type: 'request',
    param: {
      type: 'object',
      properties: { text: { type: 'string' } },
      additionalProperties: false,
    },
    result: { type: 'string' },
  },
  store: { type: 'request', param: { type: 'object' }, result: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
  log: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
  notify: { type: 'event', data: { type: 'object', additionalProperties: false } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const CONTENT = { 'secret-key': 'secret-value' }

type Payload = Record<string, unknown>

function circular(): Payload {
  const value: Payload = {}
  value['secret-key'] = value
  return value
}

type SetupParams = Pick<ServerParams<Protocol>, 'redactProcedures'> & { signed?: boolean }

function setup({ signed = false, redactProcedures }: SetupParams = {}) {
  const traces: Array<unknown> = []
  const records: Array<LogRecord> = []
  const identity = randomIdentity()
  const caller = randomIdentity()
  const gate = Promise.withResolvers<string>()
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const open = () => gate.promise
  const server = serve<Protocol>({
    protocol,
    redactProcedures,
    transport: transports.server,
    logger: createRecordingLogger(records),
    tracer: createRecordingTracer(records),
    handlers: {
      echo: () => 'ok',
      store: () => 'ok',
      chat: open,
      log: open,
      notify: () => {},
    } as ProcedureHandlers<Protocol>,
    ...(signed ? { identity, accessRules: { '*': { allow: true } } } : { requireAuth: false }),
  } as ServerParams<Protocol> & { transport: typeof transports.server })
  const refusals: Array<string | undefined> = []
  server.events.on('invalidMessage', ({ error }) => {
    refusals.push(error.message)
    traces.push(error)
  })
  server.events.on('handlerError', ({ error }) => {
    traces.push(error)
  })
  async function stop() {
    gate.resolve('done')
    await server.dispose()
    await transports.dispose()
  }
  onTestFinished(stop)
  async function write(payload: Payload) {
    const claims = {
      aud: identity.id,
      iat: Math.floor(Date.now() / 1000),
      jti: crypto.randomUUID(),
    }
    const message = signed
      ? await caller.signToken({ payload: { ...payload, ...claims } })
      : createUnsignedToken({ payload })
    await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)
  }
  async function read() {
    const payload = (await transports.client.read()).value?.payload
    traces.push(payload)
    return payload
  }
  return { gate, read, records, refusals, server, stop, traces, write }
}

const REFUSED = {
  typ: 'error',
  rid: 'r',
  code: 'EK02',
  msg: 'Invalid protocol message',
  data: { reason: 'INVALID_MESSAGE' },
}

const cases: Array<[string, Payload, open?: boolean]> = [
  ['a request param', { typ: 'request', prc: 'echo', prm: CONTENT }],
  ['an unknown procedure', { typ: 'request', prc: 'secret-procedure', prm: CONTENT }],
  ['a channel value', { typ: 'send', prc: 'chat', val: CONTENT }, true],
  ['a value for another channel', { typ: 'send', prc: 'log', val: 'secret-value' }, true],
]

describe.each([false, true])(
  'an invalid request leaves no value or key in logs, spans, replies or the event error, signed: %s',
  (signed) => {
    test.each(cases)('%s', async (_name, payload, open = false) => {
      const { read, records, refusals, server, traces, write } = setup({ signed })
      if (open) {
        const started = server.events.once('handlerStart')
        await write({ typ: 'channel', prc: 'chat', rid: 'r' })
        await started
      }
      await write({ ...payload, rid: 'r' })
      expect(await read()).toMatchObject(REFUSED)
      expect(refusals).toEqual(['Invalid protocol message'])
      expect(records.map(({ message }) => message)).toContain('received invalid message')
      expect(serialise([records, traces])).not.toContain('secret')
    })
  },
)

test('a value for another channel is refused with a fixed cause', async () => {
  const { read, server, write } = setup()
  const started = server.events.once('handlerStart')
  await write({ typ: 'channel', prc: 'chat', rid: 'r' })
  await started
  const invalid = server.events.once('invalidMessage')
  await write({ typ: 'send', prc: 'log', rid: 'r', val: 'secret-value' })
  await read()
  expect((await invalid).error.cause).toMatchObject({
    message: 'Send procedure does not match the channel procedure',
  })
})

test('an invalid event leaves no value or key in logs, spans or the event error', async () => {
  const { records, server, traces, write } = setup()
  const invalid = server.events.once('invalidMessage')
  await write({ typ: 'event', prc: 'notify', data: CONTENT })
  await invalid
  expect(serialise([records, traces])).not.toContain('secret')
})

test('a refused message records the failed validation with a fixed text', async () => {
  const { read, records, write } = setup()
  await write({ typ: 'request', prc: 'echo', rid: 'r', prm: CONTENT })
  await read()
  expect(records).toContainEqual(
    expect.objectContaining({
      level: 'span',
      properties: [
        'enkaku.validation',
        {
          'enkaku.validation.success': false,
          'enkaku.validation.error': 'Invalid protocol message',
        },
      ],
    }),
  )
})

test('a message that cannot be encoded is refused without its keys', async () => {
  const { read, records, refusals, traces, write } = setup()
  await write({ typ: 'request', prc: 'store', rid: 'r', prm: circular() })
  expect(await read()).toMatchObject(REFUSED)
  expect(refusals).toEqual(['Invalid protocol message'])
  expect(serialise([records, traces])).not.toContain('secret')
})

test('an unknown message type is not logged for redacted procedures', async () => {
  const { records, server, write } = setup({ redactProcedures: ['echo'] })
  const invalid = server.events.once('invalidMessage')
  await write({ typ: 'secret-type', prc: 'echo', rid: 'r' })
  await invalid
  expect(records).toContainEqual({
    level: 'debug',
    message: 'received invalid {type} message with ID {rid}',
    properties: { rid: 'r', procedure: 'echo' },
  })
  expect(serialise(records)).not.toContain('secret')
})

test('an unknown message type is not logged while disposing', async () => {
  const { gate, records, server, write } = setup()
  const started = server.events.once('handlerStart')
  await write({ typ: 'channel', prc: 'chat', rid: 'r' })
  await started
  const aborted = server.events.once('handlerAbort')
  const disposed = server.dispose()
  await aborted
  await write({ typ: 'secret-type', prc: 'echo', rid: 's' })
  await expect
    .poll(() => records.map(({ message }) => message))
    .toContain('dropped message received while disposing')
  gate.resolve('done')
  await disposed
  expect(serialise(records)).not.toContain('secret')
})
