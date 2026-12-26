import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { markTransportFailure } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity, type SigningIdentity } from '@kokuin/token'
import { defer } from '@sozai/async'
import { getLogger } from '@sozai/log'
import type { Tracer } from '@sozai/otel'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { Client, type ClientParams, type StreamCall } from '../src/index.js'
import { createReplyChecks } from '../src/reply-values.js'

const treeResult: { type: 'object'; [key: string]: unknown } = {
  type: 'object',
  properties: { root: { $ref: '#/$defs/node' } },
  required: ['root'],
  $defs: {
    node: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        children: { type: 'array', items: { $ref: '#/$defs/node' } },
      },
      required: ['name'],
    },
  },
}

const protocol = {
  echo: { type: 'request', result: { type: 'string' } },
  count: { type: 'request', result: { type: 'integer' } },
  find: { type: 'request', result: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
  clear: { type: 'request', result: { type: 'null' } },
  ping: { type: 'request' },
  tree: { type: 'request', result: treeResult },
  profile: {
    type: 'request',
    result: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  watch: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  tail: { type: 'stream', receive: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const SECRET = 'private-reply-text'
const INVALID_REPLY = {
  code: 'EK09',
  reason: 'INVALID_REPLY',
  message: 'Invalid reply',
  data: { reason: 'INVALID_REPLY' },
}

type StreamKind = 'stream' | 'channel'
const STREAM_KINDS: Array<StreamKind> = ['stream', 'channel']

type SignedAnswer = {
  request: AnyClientMessageOf<Protocol>
  val: unknown
  by?: SigningIdentity
}

function setup(params: Partial<ClientParams<Protocol>> = {}) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const client = new Client<Protocol>({ transport: transports.client, protocol, ...params })
  onTestFinished(async () => {
    await client.dispose()
    await transports.dispose()
  })
  async function read() {
    const next = await transports.server.read()
    if (next.value == null) throw new Error('Missing message')
    return next.value
  }
  async function write(message: unknown) {
    await transports.server.write(message as AnyServerMessageOf<Protocol>)
  }
  function reply(payload: Record<string, unknown>) {
    return write({ payload })
  }
  function open(kind: StreamKind) {
    return kind === 'stream' ? client.createStream('watch') : client.createChannel('chat')
  }
  async function openOther() {
    const call = client.request('echo')
    await read()
    return async () => {
      await reply({ typ: 'result', rid: call.id, val: 'ok' })
      await expect(call).resolves.toBe('ok')
    }
  }
  return { client, transports, read, write, reply, open, openOther }
}

function spyLogger() {
  const logger = getLogger(['enkaku', 'test', 'reply-values'])
  const spies = (['trace', 'debug', 'info', 'warn', 'error'] as const).map((level) => {
    return vi.spyOn(logger, level)
  })
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore()
  })
  return { logger, calls: () => spies.flatMap((spy) => spy.mock.calls as Array<Array<unknown>>) }
}

function readableText(value: unknown): string {
  const seen = new Set<unknown>()
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item instanceof Error) {
      if (seen.has(item)) return undefined
      seen.add(item)
      return {
        ...item,
        text: `${item}`,
        message: item.message,
        stack: item.stack,
        cause: item.cause,
      }
    }
    return item
  })
}

describe('results', () => {
  test('a wrong result rejects its call with INVALID_REPLY', async () => {
    const { client, read, reply, openOther } = setup()
    const settleOther = await openOther()
    const call = client.request('echo')
    await read()
    await reply({ typ: 'result', rid: call.id, val: 42 })
    await expect(call).rejects.toMatchObject(INVALID_REPLY)
    await settleOther()
  })

  test('a result that fits another procedure is refused', async () => {
    const { client, read, reply, openOther } = setup()
    const settleOther = await openOther()
    const call = client.request('count')
    await read()
    await reply({ typ: 'result', rid: call.id, val: 'fits echo' })
    await expect(call).rejects.toMatchObject(INVALID_REPLY)
    await settleOther()
  })

  test.each(['request', ...STREAM_KINDS] as const)(
    'a missing value is refused if the procedure declares a result: %s',
    async (kind) => {
      const { client, read, reply, open, openOther } = setup()
      const settleOther = await openOther()
      const call = kind === 'request' ? client.request('echo') : open(kind)
      await read()
      await reply({ typ: 'result', rid: call.id })
      await expect(call).rejects.toMatchObject(INVALID_REPLY)
      await settleOther()
    },
  )

  test('null passes a nullable result', async () => {
    const { client, read, reply } = setup()
    for (const procedure of ['find', 'clear'] as const) {
      const call = client.request(procedure)
      await read()
      await reply({ typ: 'result', rid: call.id, val: null })
      await expect(call).resolves.toBeNull()
    }
  })

  test('a missing value does not count as null', async () => {
    const { client, read, reply, openOther } = setup()
    const settleOther = await openOther()
    for (const procedure of ['find', 'clear'] as const) {
      const call = client.request(procedure)
      await read()
      await reply({ typ: 'result', rid: call.id, val: undefined })
      await expect(call).rejects.toMatchObject(INVALID_REPLY)
    }
    await settleOther()
  })

  test('a missing value passes without a result schema', async () => {
    const { client, read, reply } = setup()
    const call = client.request('ping')
    await read()
    await reply({ typ: 'result', rid: call.id })
    await expect(call).resolves.toBeUndefined()

    const stream = client.createStream('tail')
    await read()
    await reply({ typ: 'result', rid: stream.id })
    await expect(stream).resolves.toBeUndefined()
    await expect(stream.readable.getReader().read()).resolves.toEqual({
      done: true,
      value: undefined,
    })
  })

  test('a recursive result schema with its own definitions is checked', async () => {
    const { client, read, reply, openOther } = setup()
    const settleOther = await openOther()
    const value = { root: { name: 'a', children: [{ name: 'b' }] } }
    const good = client.request('tree')
    await read()
    await reply({ typ: 'result', rid: good.id, val: value })
    await expect(good).resolves.toEqual(value)

    const wrong = client.request('tree')
    await read()
    await reply({
      typ: 'result',
      rid: wrong.id,
      val: { root: { name: 'a', children: [{ name: 1 }] } },
    })
    await expect(wrong).rejects.toMatchObject(INVALID_REPLY)
    await settleOther()
  })

  test.each(['missing', 'constructor'])(
    'a value for a procedure that the protocol does not have is refused: %s',
    async (procedure) => {
      const { client, read, reply, openOther } = setup()
      const settleOther = await openOther()
      const call = client.request(procedure as 'echo')
      await read()
      await reply({ typ: 'result', rid: call.id, val: 'ok' })
      await expect(call).rejects.toMatchObject(INVALID_REPLY)

      const refused = client.request(procedure as 'echo')
      await read()
      await reply({
        typ: 'error',
        rid: refused.id,
        code: 'EK11',
        msg: 'No handler',
        data: { reason: 'NO_HANDLER' },
      })
      await expect(refused).rejects.toMatchObject({ reason: 'NO_HANDLER' })
      await settleOther()
    },
  )

  test('a schema that cannot be compiled fails its call and names the cause', async () => {
    const broken = {
      ...protocol,
      echo: { type: 'request', result: { type: 'string', $ref: '#/$defs/missing' } },
    } as unknown as Protocol
    const { client, read, reply } = setup({ protocol: broken })
    const other = client.request('count')
    await read()
    const call = client.request('echo')
    await read()
    await reply({ typ: 'result', rid: call.id, val: SECRET })
    const error = await call.catch((cause: unknown) => cause)
    expect(error).toMatchObject({ ...INVALID_REPLY, cause: expect.any(Error) })
    expect(readableText(error)).not.toContain(SECRET)
    await reply({ typ: 'result', rid: other.id, val: 1 })
    await expect(other).resolves.toBe(1)
  })

  test('a value nested too deeply to check is refused', async () => {
    const { client, read, reply, openOther } = setup()
    const settleOther = await openOther()
    let node: Record<string, unknown> = { name: 'leaf' }
    for (let depth = 0; depth < 100_000; depth++) node = { name: 'node', children: [node] }
    const call = client.request('tree')
    await read()
    await reply({ typ: 'result', rid: call.id, val: { root: node } })
    const error = await call.catch((cause: unknown) => cause)
    expect(error).toMatchObject(INVALID_REPLY)
    await settleOther()
  })
})

test('an error thrown while checking a value fails only its call, without its text', async () => {
  const { logger, calls } = spyLogger()
  const { client, read, reply, openOther } = setup({ logger })
  const settleOther = await openOther()
  const call = client.request('profile')
  await read()
  await reply({
    typ: 'result',
    rid: call.id,
    val: {
      get name() {
        throw new TypeError(SECRET)
      },
    },
  })
  const error = await call.catch((cause: unknown) => cause)
  expect(error).toMatchObject({ ...INVALID_REPLY, cause: { message: 'Reply check failed' } })
  expect(readableText([error, calls()])).not.toContain(SECRET)
  await settleOther()
})

describe('streams and channels', () => {
  test('a stream value for a plain request is refused', async () => {
    const { client, read, reply, openOther } = setup()
    const settleOther = await openOther()
    const call = client.request('echo')
    await read()
    await reply({ typ: 'receive', rid: call.id, val: 'text' })
    await expect(call).rejects.toMatchObject(INVALID_REPLY)
    await settleOther()
  })

  test("a wrong stream value ends the stream with the error and stops the server's handler", async () => {
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    let stopped = defer<unknown>()
    const unused = () => {
      throw new Error('Unexpected call')
    }
    const server = serve<Protocol>({
      requireAuth: false,
      transport: transports.server,
      limits: { maxControllers: 2 },
      handlers: {
        echo: () => 'ok',
        count: unused,
        find: unused,
        clear: unused,
        ping: unused,
        tree: unused,
        profile: unused,
        tail: unused,
        chat: unused,
        watch: async ({ signal, writable }) => {
          const writer = writable.getWriter()
          await writer.write('good')
          await writer.write(42 as unknown as string)
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
          stopped.resolve(signal.reason)
          return 'done'
        },
      },
    })
    const client = new Client<Protocol>({ transport: transports.client, protocol })
    onTestFinished(async () => {
      await client.dispose()
      await server.dispose()
      await transports.dispose()
    })

    for (let i = 0; i < 4; i++) {
      stopped = defer<unknown>()
      const stream = client.createStream('watch')
      const reader = stream.readable.getReader()
      await expect(reader.read()).resolves.toEqual({ done: false, value: 'good' })
      await expect(reader.read()).rejects.toMatchObject(INVALID_REPLY)
      await expect(stream).rejects.toMatchObject(INVALID_REPLY)
      await expect(stopped.promise).resolves.toBe('INVALID_REPLY')
      await expect(client.request('echo')).resolves.toBe('ok')
    }
  })

  test.each(STREAM_KINDS)(
    'values before a wrong one stay readable by a slow reader: %s',
    async (kind) => {
      const { read, reply, open, openOther } = setup()
      const settleOther = await openOther()
      const call = open(kind)
      await read()
      for (const val of ['one', 'two', 'three', 4, 'five']) {
        await reply({ typ: 'receive', rid: call.id, val })
      }
      await expect(call).rejects.toMatchObject(INVALID_REPLY)
      expect((await read()).payload).toEqual({ typ: 'abort', rid: call.id, rsn: 'INVALID_REPLY' })

      const reader = call.readable.getReader()
      for (const value of ['one', 'two', 'three']) {
        await expect(reader.read()).resolves.toEqual({ done: false, value })
      }
      await expect(reader.read()).rejects.toMatchObject(INVALID_REPLY)
      await settleOther()
    },
  )

  test.each(STREAM_KINDS)('a wrong final result ends the call with the error: %s', async (kind) => {
    const { read, reply, open, openOther } = setup()
    const settleOther = await openOther()
    const call = open(kind)
    await read()
    await reply({ typ: 'receive', rid: call.id, val: 'one' })
    await reply({ typ: 'result', rid: call.id, val: 2 })
    await expect(call).rejects.toMatchObject(INVALID_REPLY)
    const reader = call.readable.getReader()
    await expect(reader.read()).resolves.toEqual({ done: false, value: 'one' })
    await expect(reader.read()).rejects.toMatchObject(INVALID_REPLY)
    await settleOther()
  })

  const refusedReplies = [
    ['a wrong final result', { typ: 'result', val: 2 }, 0],
    ['a missing final result', { typ: 'result' }, 0],
    ['a malformed error reply', { typ: 'error', code: SECRET, msg: SECRET }, 0],
    ['a wrong value', { typ: 'receive', val: 2 }, 1],
  ] as const

  test.each(
    STREAM_KINDS.flatMap((kind) => {
      return refusedReplies.map(([name, payload, count]) => ({ kind, name, payload, count }))
    }),
  )('$name of a $kind sends $count aborts', async ({ kind, payload, count }) => {
    const { transports, read, reply, open, openOther } = setup()
    const writes = vi.spyOn(transports.client, 'write')
    const settleOther = await openOther()
    const call = open(kind)
    await read()
    await reply({ ...payload, rid: call.id })
    await expect(call).rejects.toMatchObject(INVALID_REPLY)
    await expect(call.readable.getReader().read()).rejects.toMatchObject(INVALID_REPLY)
    await new Promise((resolve) => setImmediate(resolve))
    const aborts = writes.mock.calls.filter(([{ payload }]) => payload.typ === 'abort')
    expect(aborts).toHaveLength(count)
    await settleOther()
  })

  test('good values and a good result pass through a checked stream', async () => {
    const { read, reply, open } = setup()
    const call = open('stream')
    await read()
    await reply({ typ: 'receive', rid: call.id, val: 'one' })
    await reply({ typ: 'receive', rid: call.id, val: 'two' })
    await reply({ typ: 'result', rid: call.id, val: 'done' })
    await expect(call).resolves.toBe('done')
    const values: Array<string> = []
    for await (const value of call.readable) values.push(value)
    expect(values).toEqual(['one', 'two'])
  })

  test.each(STREAM_KINDS)(
    'a wrong value before the open message is sent ends the call and never opens it: %s',
    async (kind) => {
      const identity = defer<SigningIdentity>()
      const { transports, read, reply, open } = setup({ identity: identity.promise })
      const writes = vi.spyOn(transports.client, 'write')
      const call = open(kind)
      await reply({ typ: 'receive', rid: call.id, val: 42 })
      await expect(call).rejects.toMatchObject(INVALID_REPLY)
      await expect(call.readable.getReader().read()).rejects.toMatchObject(INVALID_REPLY)
      expect(writes).not.toHaveBeenCalled()

      identity.resolve(randomIdentity())
      expect((await read()).payload).toMatchObject({ typ: 'abort', rid: call.id })
      await new Promise((resolve) => setImmediate(resolve))
      expect(writes).toHaveBeenCalledTimes(1)
    },
  )

  test('replies after a refused one are late while a read is pending', async () => {
    const { client, read, reply, open, openOther } = setup()
    const settleOther = await openOther()
    const call = open('stream')
    await read()
    const late: Array<string> = []
    client.events.on('lateReply', ({ rid }) => {
      late.push(rid)
    })
    const reader = call.readable.getReader()
    const pending = expect(reader.read()).rejects.toMatchObject(INVALID_REPLY)
    await Promise.all([
      reply({ typ: 'receive', rid: call.id, val: 1 }),
      reply({ typ: 'receive', rid: call.id, val: 'good' }),
      reply({ typ: 'receive', rid: call.id, val: 2 }),
      reply({ typ: 'result', rid: call.id, val: 'done' }),
    ])
    await pending
    await expect(call).rejects.toMatchObject(INVALID_REPLY)
    await settleOther()
    expect(late).toEqual([call.id, call.id, call.id])
    await expect(reader.read()).rejects.toMatchObject(INVALID_REPLY)
  })

  test('a wrong value after the reader cancelled still rejects only its call', async () => {
    const { read, reply, open, openOther } = setup()
    const settleOther = await openOther()
    const call = open('stream')
    await read()
    await call.readable.cancel('enough')
    await reply({ typ: 'receive', rid: call.id, val: 1 })
    await expect(call).rejects.toMatchObject(INVALID_REPLY)
    expect((await read()).payload).toMatchObject({ typ: 'abort', rid: call.id })
    await settleOther()
  })
})

describe('signed replies', () => {
  function setupSigned() {
    const signer = randomIdentity()
    const fixture = setup({
      serverID: signer.id,
      identity: randomIdentity(),
      verifyReply: true,
    })
    async function answer({ request, val, by = signer }: SignedAnswer) {
      const { payload } = request
      if (payload.typ !== 'request' || !('jti' in payload)) {
        throw new Error('Expected signed request')
      }
      const { rid, jti: req } = payload
      await fixture.write(
        await by.signToken({ payload: { typ: 'result' as const, rid, req, iss: by.id, val } }),
      )
    }
    return { ...fixture, signer, answer }
  }

  test.each([
    ['wrong then good', 42, 'ok'],
    ['good then wrong', 'ok', 42],
  ])('a second verified reply for the same call changes nothing: %s', async (_name, ...values) => {
    const { client, read, answer } = setupSigned()
    const other = client.request('echo')
    const otherRequest = await read()
    const call = client.request('echo')
    const outcome = call.catch((error: unknown) => error)
    const request = await read()
    await Promise.all(values.map((val) => answer({ request, val })))
    const expected =
      values[0] === 'ok' ? 'ok' : expect.objectContaining({ reason: 'INVALID_REPLY' })
    expect(await outcome).toEqual(expected)
    await answer({ request: otherRequest, val: 'ok' })
    await expect(other).resolves.toBe('ok')
  })

  test('a verified reply is checked after its signature', async () => {
    const { client, read, answer, signer } = setupSigned()
    const other = client.request('echo')
    const otherRequest = await read()

    const forged = client.request('echo')
    const forgedOutcome = expect(forged).rejects.toMatchObject({
      reason: 'REPLY_IDENTITY_MISMATCH',
    })
    await answer({ request: await read(), val: 1, by: randomIdentity() })
    await forgedOutcome
    expect(client.verifiedServerID).toBeUndefined()

    const wrong = client.request('echo')
    const wrongOutcome = expect(wrong).rejects.toMatchObject(INVALID_REPLY)
    await answer({ request: await read(), val: 1 })
    await wrongOutcome
    expect(client.verifiedServerID).toBe(signer.id)

    await answer({ request: otherRequest, val: 'ok' })
    await expect(other).resolves.toBe('ok')
  })

  test('a verified error reply with a malformed code becomes INVALID_REPLY', async () => {
    const signer = randomIdentity()
    const { client, read, write } = setup({
      serverID: signer.id,
      identity: randomIdentity(),
      verifyReply: true,
    })
    const call = client.request('echo')
    const rejected = expect(call).rejects.toMatchObject(INVALID_REPLY)
    const { payload } = await read()
    await write(
      await signer.signToken({
        payload: {
          typ: 'error' as const,
          rid: call.id,
          req: 'jti' in payload ? payload.jti : undefined,
          iss: signer.id,
          code: SECRET,
          msg: SECRET,
        },
      }),
    )
    await rejected
  })
})

describe('error replies', () => {
  test('an error reply with a malformed code becomes INVALID_REPLY without its text', async () => {
    const { client, read, reply, openOther } = setup()
    const settleOther = await openOther()
    const call = client.request('echo')
    await read()
    await reply({
      typ: 'error',
      rid: call.id,
      code: SECRET,
      msg: SECRET,
      data: { reason: SECRET, [SECRET]: SECRET },
    })
    const error = await call.catch((cause: unknown) => cause)
    expect(error).toMatchObject(INVALID_REPLY)
    expect(error).not.toHaveProperty('cause')
    expect(readableText(error)).not.toContain(SECRET)
    await settleOther()
  })

  test('a well-formed error reply keeps its code, message and data', async () => {
    const { client, read, reply } = setup()
    const call = client.request('echo')
    await read()
    const data = { reason: 'ORIGINAL', detail: 42 }
    await reply({ typ: 'error', rid: call.id, code: 'KB04', msg: 'Original failure', data })
    await expect(call).rejects.toMatchObject({ code: 'KB04', message: 'Original failure', data })
  })

  test('a transport failure keeps its own code', async () => {
    const { client, read, write } = setup()
    const call = client.request('echo')
    await read()
    const failure = { code: 'EH09', msg: 'Failed', data: { reason: 'HTTP_FAILED', status: 502 } }
    await write(
      markTransportFailure({ payload: { typ: 'error', rid: call.id, ...failure } }, failure),
    )
    await expect(call).rejects.toMatchObject({ code: 'EH09', reason: 'HTTP_FAILED' })
  })

  test.each([
    [
      'in a malformed error',
      'INVALID_REPLY',
      { code: 'nope', cause: { code: 'EK06', data: { reason: 'DOCUMENT_MISSING' } } },
    ],
    [
      'in a well-formed error',
      'HANDLER_FAILED',
      {
        code: 'EK01',
        data: { reason: 'HANDLER_FAILED' },
        cause: { code: 'EK06', data: { reason: 'DOCUMENT_MISSING' } },
      },
    ],
    [
      'with the code of another category',
      'DOCUMENT_MISSING',
      { code: 'EK01', data: { reason: 'DOCUMENT_MISSING' } },
    ],
    [
      'without a message',
      'INVALID_REPLY',
      { code: 'EK06', msg: undefined, data: { reason: 'DOCUMENT_MISSING' } },
    ],
  ])(
    'DOCUMENT_MISSING inside another error does not send the request again: %s',
    async (_name, reason, fields) => {
      const { client, transports, read, reply, openOther } = setup({ identity: randomIdentity() })
      const writes = vi.spyOn(transports.client, 'write')
      const settleOther = await openOther()
      const call = client.request('echo')
      await read()
      await reply({ typ: 'error', rid: call.id, msg: 'Failed', ...fields })
      await expect(call).rejects.toMatchObject({ reason })
      expect(writes).toHaveBeenCalledTimes(2)
      await settleOther()
    },
  )

  test('a second DOCUMENT_MISSING fails the call', async () => {
    const { client, transports, read, reply, openOther } = setup({ identity: randomIdentity() })
    const writes = vi.spyOn(transports.client, 'write')
    const settleOther = await openOther()
    const call = client.request('echo')
    const data = { reason: 'DOCUMENT_MISSING' }
    for (let i = 0; i < 2; i++) {
      await read()
      await reply({ typ: 'error', rid: call.id, code: 'EK06', msg: 'Missing document', data })
    }
    await expect(call).rejects.toMatchObject({ code: 'EK06', reason: 'DOCUMENT_MISSING' })
    expect(writes).toHaveBeenCalledTimes(3)
    await settleOther()
  })

  test('DOCUMENT_MISSING in a well-formed error sends the request again', async () => {
    const { client, read, reply } = setup({ identity: randomIdentity() })
    const call = client.request('echo')
    const first = await read()
    const data = { reason: 'DOCUMENT_MISSING' }
    await reply({ typ: 'error', rid: call.id, code: 'EK06', msg: 'Missing document', data })
    const second = await read()
    expect(second.payload).toEqual(first.payload)
    await reply({ typ: 'result', rid: call.id, val: 'ok' })
    await expect(call).resolves.toBe('ok')
  })
})

describe('late replies', () => {
  test.each([
    ['result', { typ: 'result', val: 42 }],
    ['error', { typ: 'error', code: SECRET, msg: SECRET }],
  ])(
    'a wrong reply after an abort leaves the abort reason in place: %s',
    async (_name, payload) => {
      const { client, transports, read, reply, open, openOther } = setup({
        abortCleanupTimeout: 60_000,
      })
      const writes = vi.spyOn(transports.client, 'write')
      const settleOther = await openOther()
      for (const start of [() => client.request('echo'), () => open('stream')]) {
        const call = start()
        await read()
        call.abort('Stop')
        const rejected = expect(call).rejects.toBe('Stop')
        await expect(read()).resolves.toMatchObject({ payload: { typ: 'abort', rsn: 'Stop' } })
        writes.mockClear()
        await reply({ ...payload, rid: call.id })
        await rejected
        const { readable } = call as Partial<StreamCall<string, string>>
        if (readable != null) {
          await expect(readable.getReader().read()).resolves.toMatchObject({ done: true })
        }
        expect(writes).not.toHaveBeenCalled()
      }
      await settleOther()
    },
  )

  test('a wrong stream value after an abort is dropped until the server confirms', async () => {
    const { read, reply, open } = setup({ abortCleanupTimeout: 60_000 })
    const call = open('stream')
    await read()
    call.abort('Stop')
    await read()
    await reply({ typ: 'receive', rid: call.id, val: 42 })
    await new Promise((resolve) => setImmediate(resolve))
    let settled = false
    void call.catch(() => {
      settled = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    await reply({
      typ: 'error',
      rid: call.id,
      code: 'EK10',
      msg: 'Aborted',
      data: { reason: 'REQUEST_ABORTED' },
    })
    await expect(call).rejects.toBe('Stop')
  })

  test('a wrong reply after its call ended or was disposed only fires lateReply', async () => {
    const { client, read, reply, open, openOther } = setup()
    const settleOther = await openOther()
    const ended = client.request('echo')
    await read()
    await reply({ typ: 'result', rid: ended.id, val: 'ok' })
    await ended
    const disposed = open('stream')
    await read()
    await disposed.dispose()
    await read()
    for (const { id } of [ended, disposed]) {
      const late = client.events.once('lateReply')
      await reply({ typ: 'result', rid: id, val: 42 })
      expect(await late).toMatchObject({ rid: id })
    }
    await expect(ended).resolves.toBe('ok')
    await expect(disposed).rejects.toBe('Dispose')
    await settleOther()
  })

  test('disposing the client before a wrong reply keeps the dispose reason', async () => {
    const { client, read, reply, open } = setup()
    const call = open('stream')
    await read()
    const rejected = expect(call).rejects.toBe('Closing')
    const disposed = client.dispose('Closing')
    await reply({ typ: 'receive', rid: call.id, val: 42 }).catch(() => {})
    await disposed
    await rejected
  })
})

describe('a wrong reply while the client is being disposed', () => {
  const wrongReplies = [
    ['request', { typ: 'result', val: 42 }],
    ['stream', { typ: 'receive', val: 42 }],
    ['channel', { typ: 'receive', val: 42 }],
  ] as const

  test.each(wrongReplies)('leaves the dispose reason to a %s', async (kind, payload) => {
    const { client, read, reply, open } = setup()
    const gate = defer<void>()
    client.events.on('disposing', () => gate.promise)
    const call = kind === 'request' ? client.request('echo') : open(kind)
    await read()
    const rejected = expect(call).rejects.toBe('Closing')
    const disposed = client.dispose('Closing')
    try {
      await reply({ ...payload, rid: call.id })
      const late = client.events.once('lateReply')
      await reply({ typ: 'result', rid: call.id, val: 'ok' })
      await late
      await rejected
    } finally {
      gate.resolve()
      await disposed
    }
  })

  test('leaves the dispose reason to a call with a verified reply', async () => {
    const signer = randomIdentity()
    const { client, read, write } = setup({
      serverID: signer.id,
      identity: randomIdentity(),
      verifyReply: true,
    })
    const gate = defer<void>()
    client.events.on('disposing', () => gate.promise)
    const call = client.request('echo')
    const { payload } = await read()
    if (payload.typ !== 'request' || !('jti' in payload)) throw new Error('Expected signed request')
    const rejected = expect(call).rejects.toBe('Closing')
    const disposed = client.dispose('Closing')
    try {
      await write(
        await signer.signToken({
          payload: { typ: 'result', rid: call.id, req: payload.jti, iss: signer.id, val: 42 },
        }),
      )
      await rejected
    } finally {
      gate.resolve()
      await disposed
    }
  })
})

test.each(STREAM_KINDS)(
  'the abort after a wrong %s value does not go to a replacement transport',
  async (kind) => {
    const next = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
    onTestFinished(() => next.dispose())
    const signer = randomIdentity()
    const signing = defer<void>()
    const gate = defer<void>()
    const identity: SigningIdentity = {
      ...signer,
      signToken: async (params) => {
        if ('typ' in params.payload && params.payload.typ === 'abort') {
          signing.resolve()
          await gate.promise
        }
        return await signer.signToken(params)
      },
    }
    const { client, transports, read, reply, open } = setup({
      identity,
      serverID: randomIdentity().id,
      handleTransportDisposed: () => next.client,
    })
    const call = open(kind)
    await read()
    const rejected = expect(call).rejects.toMatchObject(INVALID_REPLY)
    await reply({ typ: 'receive', rid: call.id, val: 42 })
    await rejected
    await signing.promise
    const replaced = client.events.once('transportReplaced')
    await transports.client.dispose()
    await replaced
    gate.resolve()
    await new Promise((resolve) => setTimeout(resolve, 20))

    const echo = client.request('echo')
    const { value } = await next.server.read()
    expect(value?.payload).toMatchObject({ typ: 'request', rid: echo.id })
    await next.server.write({
      payload: { typ: 'result', rid: echo.id, val: 'ok' },
    } as AnyServerMessageOf<Protocol>)
    await expect(echo).resolves.toBe('ok')
  },
)

describe('a reply whose request ID is not a string', () => {
  const ids: Array<[string, string, unknown]> = [
    ['a list', SECRET, [SECRET]],
    ['a number', '17', 17],
    ['null', 'null', null],
    ['missing', 'undefined', undefined],
  ]

  test.each(
    ids.flatMap(([name, id, rid]) => [true, false].map((checked) => ({ name, id, rid, checked }))),
  )('settles no call: $name, checked replies: $checked', async ({ id, rid, checked }) => {
    const { logger, calls } = spyLogger()
    const { client, read, write, reply } = setup({
      logger,
      ...(checked ? {} : { protocol: undefined }),
    })
    const call = client.request('echo', { id })
    await read()
    const late = client.events.once('lateReply')
    await write({ payload: { typ: 'result', val: 'wrong', ...(rid === undefined ? {} : { rid }) } })
    expect(await late).toEqual({
      rid: '(invalid)',
      procedure: null,
      terminal: 'unknown',
      sinceTerminalMs: null,
    })
    const warning = calls().find(([text]) => String(text).startsWith('controller not found'))
    expect(warning?.[1]).toEqual({ rid: '(invalid)' })
    await reply({ typ: 'result', rid: id, val: 'ok' })
    await expect(call).resolves.toBe('ok')
  })
})

describe('the data of INVALID_REPLY', () => {
  test.each([
    ['a wrong type', 'echo', 42, '#/type'],
    ['a wrong nested value', 'profile', { name: 1 }, '#/properties/name/type'],
    ['an unknown key', 'profile', { name: 'a', [SECRET]: SECRET }, '#/additionalProperties'],
  ] as const)('names the procedure and the broken schema rule: %s', async (...args) => {
    const [, procedure, val, schemaPath] = args
    const { client, read, reply } = setup()
    const call = client.request(procedure)
    await read()
    await reply({ typ: 'result', rid: call.id, val })
    const error = await call.catch((cause: unknown) => cause)
    expect(error).toHaveProperty('data', { reason: 'INVALID_REPLY', procedure, schemaPath })
  })

  test('names the broken schema rule of a stream value', async () => {
    const { read, reply, open } = setup()
    const call = open('stream')
    await read()
    await reply({ typ: 'receive', rid: call.id, val: 42 })
    const data = { reason: 'INVALID_REPLY', procedure: 'watch', schemaPath: '#/type' }
    await expect(call.catch((cause: unknown) => cause)).resolves.toHaveProperty('data', data)
  })

  test.each([
    ['a kind that does not fit', 'echo', { typ: 'receive', val: 'text' }],
    ['a missing value', 'echo', { typ: 'result' }],
    ['a malformed error reply', 'echo', { typ: 'error', code: SECRET, msg: SECRET }],
    ['a procedure that the protocol does not have', 'missing', { typ: 'result', val: 'ok' }],
  ])('names only the procedure without a broken schema rule: %s', async (...args) => {
    const [, procedure, payload] = args
    const { client, read, reply } = setup()
    const call = client.request(procedure as 'echo')
    await read()
    await reply({ ...payload, rid: call.id })
    const error = await call.catch((cause: unknown) => cause)
    expect(error).toHaveProperty('data', { reason: 'INVALID_REPLY', procedure })
  })
})

test('no text of a wrong reply reaches the logger', async () => {
  const { logger, calls } = spyLogger()
  const recorded: Array<unknown> = []
  const record = (...args: Array<unknown>) => void recorded.push(args)
  const span = {
    setAttribute: record,
    setStatus: record,
    recordException: record,
    addEvent: record,
    end: () => {},
    spanContext: () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 }),
  }
  const tracer = { startSpan: () => span } as unknown as Tracer
  const { client, read, reply, open } = setup({ logger, tracer })
  for (const name of ['requestEnd', 'requestError', 'lateReply'] as const) {
    client.events.on(name, record)
  }
  const wrong = [
    { typ: 'result', val: { [SECRET]: SECRET } },
    { typ: 'result', val: { name: 'a', [SECRET]: SECRET } },
    { typ: 'result', val: { name: { [SECRET]: SECRET } } },
    { typ: 'receive', val: { [SECRET]: SECRET } },
    { typ: 'error', code: SECRET, msg: SECRET, data: { reason: SECRET } },
    { typ: 'error', code: 'EK01', msg: { [SECRET]: SECRET }, data: { reason: SECRET } },
  ]
  for (const payload of wrong) {
    for (const start of [
      () => client.request('count'),
      () => client.request('profile'),
      () => open('stream'),
      () => open('channel'),
    ]) {
      const call = start()
      await read()
      await reply({ ...payload, rid: call.id })
      const error = await call.catch((cause: unknown) => cause)
      expect(error).toMatchObject(INVALID_REPLY)
      expect(readableText(error)).not.toContain(SECRET)
      if ('readable' in call && payload.typ === 'receive') await read()
    }
  }
  const unknown = client.request('echo')
  await read()
  await reply({ typ: SECRET, rid: unknown.id })
  const error = await unknown.catch((cause: unknown) => cause)
  expect(error).toMatchObject({ reason: 'REPLY_UNKNOWN_TYPE' })

  expect(calls().length).toBeGreaterThan(0)
  expect(recorded.length).toBeGreaterThan(0)
  expect(readableText([error, calls(), recorded])).not.toContain(SECRET)
})

test('without a protocol nothing is checked', async () => {
  const { client, read, reply, open } = setup({ protocol: undefined })
  const call = client.request('echo')
  await read()
  await reply({ typ: 'receive', rid: call.id, val: 'dropped' })
  await reply({ typ: 'result', rid: call.id, val: 42 })
  await expect(call).resolves.toBe(42)

  const failed = client.request('echo')
  await read()
  await reply({ typ: 'error', rid: failed.id, code: 'BROKEN', msg: 'Failed' })
  await expect(failed).rejects.toMatchObject({
    reason: 'INVALID_ERROR_REPLY',
    message: 'Failed',
    data: { code: 'BROKEN' },
  })

  const stream = open('stream')
  await read()
  await reply({ typ: 'receive', rid: stream.id, val: 42 })
  await reply({ typ: 'result', rid: stream.id })
  await expect(stream.readable.getReader().read()).resolves.toEqual({ done: false, value: 42 })
  await expect(stream).resolves.toBeUndefined()
})

test('clients of one protocol object share their checks', () => {
  expect(createReplyChecks(protocol)).toBe(createReplyChecks(protocol))
  expect(createReplyChecks({ ...protocol })).not.toBe(createReplyChecks(protocol))
})
