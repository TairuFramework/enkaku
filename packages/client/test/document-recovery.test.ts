import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createMultiKeyIdentity, createUnsignedToken, randomIdentity } from '@kokuin/token'
import { defer } from '@sozai/async'
import { fromUTF, toB64U } from '@sozai/codec'
import { expect, onTestFinished, test, vi } from 'vitest'

import { Client, type ClientParams, RequestError, RequestTimeoutError } from '../src/index.js'

type Protocol = {
  update: {
    type: 'request'
    param: {
      type: 'object'
      properties: { nested: { type: 'object'; properties: { value: { type: 'string' } } } }
    }
    result: { type: 'string' }
  }
  notify: { type: 'event' }
  echo: { type: 'request'; result: { type: 'string' } }
  watch: { type: 'stream'; receive: { type: 'string' } }
  chat: { type: 'channel'; send: { type: 'string' }; receive: { type: 'string' } }
}

type Message = AnyClientMessageOf<Protocol>

function pair() {
  return new DirectTransports<AnyServerMessageOf<Protocol>, Message>()
}

async function setup(params: Partial<ClientParams<Protocol>> = {}) {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const server = randomIdentity()
  const transport = pair()
  const replacement = pair()
  const writes = vi.spyOn(transport.client, 'write')
  const replaced = vi.spyOn(replacement.client, 'write')
  const client = new Client<Protocol>({
    identity,
    serverID: server.id,
    transport: transport.client,
    handleTransportDisposed: () => replacement.client,
    ...params,
  })
  onTestFinished(async () => {
    vi.useRealTimers()
    await client.dispose()
    await transport.dispose()
    await replacement.dispose()
  })
  async function read() {
    const { value } = await transport.server.read()
    if (value?.payload.typ !== 'request' || !('jti' in value.payload)) {
      throw new Error('Expected signed request')
    }
    return value
  }
  function refuse(rid: string) {
    return transport.server.write(
      createUnsignedToken({
        payload: {
          typ: 'error',
          rid,
          code: 'EK06',
          data: { reason: 'DOCUMENT_MISSING' },
          msg: 'Missing document',
        },
      }),
    )
  }
  async function answer(message: Message, val = 'ok') {
    const { payload } = message
    if (payload.typ !== 'request' || !('jti' in payload)) throw new Error('Expected signed request')
    const reply = await server.signToken({
      payload: {
        typ: 'result' as const,
        rid: payload.rid,
        iss: server.id,
        req: String(payload.jti),
        val,
      },
    })
    await transport.server.write(reply)
  }
  function hold(typ = 'request') {
    const started = defer<void>()
    const release = defer<void>()
    const sign = identity.signToken.bind(identity)
    identity.signToken = async (params) => {
      const token = await sign({ ...params, yield: false })
      if (token.payload.typ === typ) {
        started.resolve()
        await release.promise
      }
      return token
    }
    return { started: started.promise, release }
  }
  return { client, identity, transport, read, refuse, answer, hold, replaced, writes }
}

test.each([false, true])(
  'a missing document resends the request once with the same identifiers (verifyReply: %s)',
  async (verifyReply) => {
    let now = 100000
    const f = await setup({ verifyReply, now: () => now })
    for (let i = 0; i < 2; i++) {
      const warm = f.client.request('echo')
      await f.answer(await f.read())
      await warm
    }
    const call = f.client.request('echo')
    const first = await f.read()
    expect(first.payload).toMatchObject({ iss: f.identity.id, jti: expect.any(String), iat: 100 })
    now += 5000
    await f.refuse(call.id)
    const second = await f.read()
    expect(second.payload).toEqual({ ...first.payload, iss: f.identity.longForm })
    const other = f.client.request('echo')
    const next = await f.read()
    expect(next.payload).toMatchObject({ iss: f.identity.longForm })
    await f.answer(next)
    await other
    await f.answer(second)
    await expect(call).resolves.toBe('ok')
  },
)

test('a second refusal is a request error', async () => {
  const f = await setup({ verifyReply: true })
  const call = f.client.request('echo')
  const rejected = expect(call).rejects.toBeInstanceOf(RequestError)
  await f.read()
  await f.refuse(call.id)
  await f.read()
  await f.refuse(call.id)
  await rejected
  await expect(call).rejects.toMatchObject({ code: 'EK06', reason: 'DOCUMENT_MISSING' })
  expect(f.writes).toHaveBeenCalledTimes(2)
})

test.each([
  ['a list as payload', '{}', '["private"]'],
  ['a payload that is not JSON', '{}', 'private'],
  ['text as header', '"private"', '{}'],
])('signed data with %s is not signed again', async (_name, header, payload) => {
  const f = await setup()
  const sign = f.identity.signToken.bind(f.identity)
  const signed = vi.fn(async (...args: Parameters<typeof sign>) => {
    const token = await sign(...args)
    return { ...token, data: [header, payload].map((text) => toB64U(fromUTF(text))).join('.') }
  })
  f.identity.signToken = signed as unknown as typeof f.identity.signToken
  const call = f.client.request('echo')
  const failed = call.catch((cause: unknown) => cause)
  await f.read()
  await f.refuse(call.id)
  const error = await failed
  expect(error).toMatchObject({ reason: 'CONNECTION_LOST', cause: { reason: 'INVALID_INPUT' } })
  expect(String((error as Error).cause)).not.toContain('private')
  expect(signed.mock.calls.filter(([{ payload }]) => payload.typ !== 'abort')).toHaveLength(1)
})

test('an abort before the resend is written sends no request again', async () => {
  const f = await setup()
  const call = f.client.request('echo')
  await f.read()
  const hold = f.hold()
  await f.refuse(call.id)
  await Promise.race([hold.started, call])
  call.abort('stop')
  hold.release.resolve()
  await expect(call).rejects.toBe('stop')
  expect((await f.transport.server.read()).value?.payload.typ).toBe('abort')
  expect(f.writes.mock.calls.filter(([m]) => m.payload.typ === 'request')).toHaveLength(1)
})

test.each(['write', 'sign'])('a resend that fails to %s rejects the call', async (mode) => {
  const f = await setup()
  const call = f.client.request('echo')
  await f.read()
  const error = new Error('failed')
  if (mode === 'write') f.writes.mockRejectedValueOnce(error)
  else vi.spyOn(f.identity, 'signToken').mockRejectedValueOnce(error)
  const rejected = expect(call).rejects.toMatchObject({ reason: 'CONNECTION_LOST', cause: error })
  await f.refuse(call.id)
  await rejected
})

test('an explicit short-form client still recovers', async () => {
  const f = await setup({ embedLongForm: false })
  const call = f.client.request('echo')
  expect((await f.read()).payload).toMatchObject({ iss: f.identity.id })
  await f.refuse(call.id)
  const second = await f.read()
  expect(second).toMatchObject({ payload: { iss: f.identity.longForm } })
  await f.answer(second)
  await expect(call).resolves.toBe('ok')
})

test('the original timeout covers the resend', async () => {
  const f = await setup()
  vi.useFakeTimers()
  const call = f.client.request('echo', { timeout: 100 })
  await f.read()
  vi.advanceTimersByTime(60)
  await f.refuse(call.id)
  await f.read()
  const rejected = expect(call).rejects.toBeInstanceOf(RequestTimeoutError)
  vi.advanceTimersByTime(40)
  await rejected
})

test('requests refused together each recover', async () => {
  const f = await setup()
  const calls = Array.from({ length: 20 }, () => f.client.request('echo'))
  const results = Promise.all(calls)
  const originals = await Promise.all(calls.map(() => f.read()))
  await Promise.all(originals.map(({ payload }) => f.refuse(payload.rid)))
  const retries = await Promise.race([
    Promise.all(calls.map(() => f.read())),
    results.then(() => {
      throw new Error('Early results')
    }),
  ])
  for (const retry of retries) await f.answer(retry, retry.payload.rid)
  expect(await results).toEqual(calls.map((call) => call.id))
  expect(f.writes).toHaveBeenCalledTimes(40)
})

test('a transport replaced before the resend gets nothing for the old call', async () => {
  const f = await setup()
  const call = f.client.request('echo')
  await f.read()
  const hold = f.hold()
  await f.refuse(call.id)
  await Promise.race([hold.started, call])
  const rejected = expect(call).rejects.toMatchObject({ code: 'EK09', reason: 'CONNECTION_LOST' })
  const replaced = f.client.events.once('transportReplaced')
  await f.transport.dispose()
  await replaced
  hold.release.resolve()
  await rejected
  await f.client.sendEvent('notify')
  expect(f.replaced.mock.calls.map(([m]) => m.payload.typ)).toEqual(['event'])
})

test.each(['stream', 'channel'])(
  'a missing document on a %s fails without a resend',
  async (kind) => {
    const f = await setup()
    const call = kind === 'stream' ? f.client.createStream('watch') : f.client.createChannel('chat')
    await f.transport.server.read()
    const rejected = expect(call).rejects.toMatchObject({
      code: 'EK06',
      reason: 'DOCUMENT_MISSING',
    })
    await f.refuse(call.id)
    await rejected
    expect(f.writes).toHaveBeenCalledTimes(1)
  },
)

test('a missing document for a settled request only fires lateReply', async () => {
  const f = await setup()
  const call = f.client.request('echo')
  await f.answer(await f.read())
  await call
  const late = f.client.events.once('lateReply')
  await f.refuse(call.id)
  expect(await late).toMatchObject({ rid: call.id, terminal: 'completed' })
  expect(f.writes).toHaveBeenCalledTimes(1)
})

test('the resend keeps the trace header and omits signed data', async () => {
  const f = await setup({ omitSignedData: true })
  const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01'
  const call = f.client.request('echo', { header: { traceparent } })
  const first = await f.read()
  await f.refuse(call.id)
  const second = await f.read()
  for (const message of [first, second]) {
    expect(message).toMatchObject({ header: { traceparent } })
    expect(message).not.toHaveProperty('data')
  }
  await f.answer(second)
  await call
})

test.each(['jti', 'iat'])('a request signed without %s cannot be resent', async (claim) => {
  const f = await setup()
  const sign = f.identity.signToken.bind(f.identity)
  f.identity.signToken = (params) => {
    const payload = { ...params.payload }
    Reflect.deleteProperty(payload, claim)
    return sign({ ...params, payload })
  }
  const call = f.client.request('echo')
  const rejected = expect(call).rejects.toMatchObject({ code: 'EK06', reason: 'DOCUMENT_MISSING' })
  const first = await f.transport.server.read()
  expect(first.value?.payload).not.toHaveProperty(claim)
  await f.refuse(call.id)
  await rejected
  expect(f.writes).toHaveBeenCalledTimes(1)
})

test.each([false, true])(
  'resends the original signed values (omitSignedData: %s)',
  async (omitSignedData) => {
    const f = await setup({ omitSignedData, embedLongForm: false })
    const param = { nested: { value: 'original' } }
    const header = { extra: { label: 'original' } }
    const call = f.client.request('update', { param, header })
    const first = structuredClone(await f.read())
    param.nested.value = 'changed'
    header.extra.label = 'changed'
    await f.refuse(call.id)
    const second = await f.read()
    await f.answer(second)
    await call
    expect(second.payload).toEqual({ ...first.payload, iss: f.identity.longForm })
    expect(second.header).toEqual(first.header)
    expect('data' in second).toBe(!omitSignedData)
  },
)

test('queued sends stay off a replacement transport', async () => {
  const f = await setup()
  const channel = f.client.createChannel('chat')
  const rejected = expect(channel).rejects.toMatchObject({
    code: 'EK09',
    reason: 'CONNECTION_LOST',
  })
  await f.transport.server.read()
  const gate = defer<void>()
  const entered = defer<void>()
  const sign = f.identity.signToken.bind(f.identity)
  f.identity.signToken = async (params) => {
    if (params.payload.val === 'one') {
      entered.resolve()
      await gate.promise
    }
    return sign(params)
  }
  const sends = [channel.send('one'), channel.send('two')]
  await entered.promise
  const replaced = f.client.events.once('transportReplaced')
  await f.transport.client.dispose()
  await replaced
  gate.resolve()
  await rejected
  await Promise.all(sends)
  expect(f.replaced).not.toHaveBeenCalled()
})

test('a failed opening write stops queued sends', async () => {
  const f = await setup()
  const opening = defer<void>()
  f.writes.mockReturnValueOnce(opening.promise).mockResolvedValue(undefined)
  const hold = f.hold('send')
  const channel = f.client.createChannel('chat')
  const failure = new Error('opening failed')
  const rejected = expect(channel).rejects.toMatchObject({
    reason: 'CONNECTION_LOST',
    cause: failure,
  })
  const sends = [channel.send('one'), channel.send('two')]
  await hold.started
  opening.reject(failure)
  await rejected
  hold.release.resolve()
  await Promise.all(sends)
  expect(f.writes.mock.calls.filter(([m]) => m.payload.typ === 'send')).toHaveLength(0)
})

test.each(['channel', 'stream', 'request'])(
  'replacement during %s signing gets nothing for the aborted call',
  async (typ) => {
    const f = await setup()
    const hold = f.hold(typ)
    const call =
      typ === 'channel'
        ? f.client.createChannel('chat')
        : typ === 'stream'
          ? f.client.createStream('watch')
          : f.client.request('echo')
    const rejected = expect(call).rejects.toMatchObject({
      code: 'EK08',
      reason: 'CONNECTION_FAILED',
    })
    await hold.started
    const replaced = f.client.events.once('transportReplaced')
    await f.transport.client.dispose()
    await replaced
    hold.release.resolve()
    await rejected
    await f.client.sendEvent('notify')
    expect(f.replaced.mock.calls.map(([m]) => m.payload.typ)).toEqual(['event'])
  },
)

test.each(['refused', 'coded'] as const)(
  'a resend preserves the original handoff on failure: %s',
  async (kind) => {
    const f = await setup()
    const call = f.client.request('echo')
    await f.read()
    const cause =
      kind === 'refused'
        ? Object.assign(new Error('refused'), { syscall: 'connect' })
        : Object.assign(new Error('denied'), {
            code: 'EK04',
            data: { reason: 'ACCESS_DENIED', rid: call.id },
          })
    f.writes.mockRejectedValueOnce(cause)
    const rejected = expect(call).rejects.toMatchObject({
      reason: kind === 'refused' ? 'CONNECTION_LOST' : 'ACCESS_DENIED',
      cause,
    })
    await f.refuse(call.id)
    await rejected
  },
)

test('a refused channel send cannot rule out execution of the opening', async () => {
  const f = await setup()
  const channel = f.client.createChannel('chat')
  await f.transport.server.read()
  const cause = Object.assign(new Error('refused'), { syscall: 'connect' })
  f.writes.mockRejectedValueOnce(cause)
  const rejected = expect(channel).rejects.toMatchObject({ reason: 'CONNECTION_LOST', cause })
  await channel.send('next')
  await rejected
})
