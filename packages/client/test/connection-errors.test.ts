import { type AnyClientMessageOf, type AnyServerMessageOf, EnkakuErrors } from '@enkaku/protocol'
import { DirectTransports, Transport } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { isLocalError, isPublicError } from '@sozai/error'
import type { Tracer } from '@sozai/otel'
import { expect, onTestFinished, test, vi } from 'vitest'

import { toConnectionError } from '../src/connection-error.js'
import {
  Client,
  RequestError,
  RequestTimeoutError,
  ServerAuthenticationError,
} from '../src/index.js'

type Protocol = {
  ping: { type: 'request'; result: { type: 'string' } }
  notify: { type: 'event' }
}

function setup(signing = false) {
  const pair = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
  const reading = Promise.withResolvers<never>()
  const started = Promise.withResolvers<void>()
  const writing = Promise.withResolvers<void>()
  vi.spyOn(pair.client, 'read').mockReturnValueOnce(reading.promise)
  vi.spyOn(pair.client, 'write').mockImplementation(() => {
    started.resolve()
    return writing.promise
  })
  const client = new Client<Protocol>({
    transport: pair.client,
    identity: signing ? new Promise<never>(() => {}) : undefined,
  })
  onTestFinished(async () => {
    await client.dispose()
    await pair.dispose()
  })
  async function dispose() {
    await pair.client.dispose()
    await client.disposed
  }
  return { client, dispose, reading, writing, started: started.promise }
}

type FailureParams = {
  failure: 'dispose' | 'readFailure' | 'writeFailure'
  sent: boolean
}

async function failRequest({ failure, sent }: FailureParams) {
  const { client, dispose, reading, writing, started } = setup(!sent)
  const result = client.request('ping').catch((error: unknown) => error)
  if (sent) await started
  if (failure === 'dispose') await dispose()
  else if (failure === 'readFailure') reading.reject(new Error('read'))
  else writing.reject(new Error('write'))
  return result
}

type Reply = { code: string; msg: string; data?: Record<string, unknown> }
async function replyWith(payload: Reply, tracer?: Tracer) {
  const pair = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
  const client = new Client<Protocol>({ transport: pair.client, tracer })
  onTestFinished(async () => {
    await client.dispose()
    await pair.dispose()
  })
  const call = client.request('ping')
  await pair.server.read()
  await pair.server.write(
    createUnsignedToken({
      payload: { typ: 'error', rid: call.id, ...payload },
    }) as AnyServerMessageOf<Protocol>,
  )
  return call
}

test.each([
  ['transport disposed after sending', 'dispose', true, 'EK09', 'CONNECTION_LOST'],
  ['read failure after sending', 'readFailure', true, 'EK09', 'CONNECTION_LOST'],
  ['write rejected', 'writeFailure', true, 'EK09', 'CONNECTION_LOST'],
  ['transport disposed while signing', 'dispose', false, 'EK08', 'CONNECTION_FAILED'],
] as const)('%s', async (_name, failure, sent, code, reason) => {
  const error = await failRequest({ failure, sent })
  expect(error).toBeInstanceOf(RequestError)
  expect(error).toMatchObject({ code, reason })
})

test('a call after the transport failed did not run', async () => {
  const { client, dispose } = await setup()
  await dispose()
  await expect(client.request('ping')).rejects.toMatchObject({ code: 'EK08' })
})

test('a call after client.dispose is cancelled', async () => {
  const { client } = await setup()
  await client.dispose()
  await expect(client.request('ping')).rejects.toMatchObject({
    code: 'EK10',
    reason: 'CLIENT_CLOSED',
  })
})

test('caller abort reasons are unchanged', async () => {
  const { client } = await setup()
  const reason = new DOMException('Stop', 'AbortError')
  await expect(client.request('ping', { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
})

test.each([
  [{ code: 'CUSTOM', msg: 'Nope' }],
  [{ code: 'EK15', msg: 'Nope', data: {} }],
  [{ code: 'EK04', msg: 'Nope' }],
])('settles on a reply outside the convention: %j', async (payload) => {
  await expect(replyWith(payload)).rejects.toMatchObject({
    code: 'EK01',
    reason: 'INVALID_ERROR_REPLY',
    message: 'Nope',
    data: { reason: 'INVALID_ERROR_REPLY', code: payload.code },
  })
})

test('peer errors remain private even for public reasons', async () => {
  const error = await replyWith({
    code: 'EK04',
    msg: 'Denied',
    data: { reason: 'ACCESS_DENIED', public: true },
  }).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(RequestError)
  expect(error).toMatchObject({ reason: 'ACCESS_DENIED' })
  expect(isPublicError(error)).toBe(false)
})

test('only the matching request gets the transport code', async () => {
  const { client, reading, started } = setup()
  const first = client.request('ping')
  const second = client.request('ping')
  await started
  const results = Promise.all([
    expect(first).rejects.toMatchObject({ code: 'EK04', data: { reason: 'ACCESS_DENIED' } }),
    expect(second).rejects.toMatchObject({ reason: 'CONNECTION_LOST' }),
  ])
  reading.reject({
    code: 'EK04',
    data: { reason: 'ACCESS_DENIED', rid: first.id },
    cause: { syscall: 'connect' },
  })
  await results
  await first.catch((error) => expect(error.data).not.toHaveProperty('rid'))
})

test('event write failures keep the original cause', async () => {
  const { client, writing } = setup()
  const cause = new Error('write')
  const event = client.sendEvent('notify')
  writing.reject(cause)
  await expect(event).rejects.toMatchObject({ reason: 'CONNECTION_LOST', cause })
})

test.each([true, false])('disposal settles pending events after handoff: %s', async (sent) => {
  const { client, started, dispose } = setup(!sent)
  const event = client.sendEvent('notify')
  const outcome = event.catch((error: unknown) => error)
  if (sent) await started
  await dispose()
  await expect(outcome).resolves.toMatchObject({
    reason: sent ? 'CONNECTION_LOST' : 'CONNECTION_FAILED',
  })
})

test('a shared connect failure cannot rule out a previous write', async () => {
  const { client, started, reading } = setup()
  const call = client.request('ping')
  await started
  reading.reject({ syscall: 'connect' })
  await expect(call).rejects.toMatchObject({ reason: 'CONNECTION_LOST' })
})

test('a shared opening failure belongs to the replaced transport', async () => {
  const opening = Promise.withResolvers<never>()
  const transport = new Transport<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>({
    stream: opening.promise,
  })
  const pair = new DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>()
  const client = new Client<Protocol>({ transport, handleTransportError: () => pair.client })
  onTestFinished(async () => {
    await client.dispose()
    await pair.dispose()
    await transport.dispose()
  })
  const call = client.request('ping')
  const event = client.sendEvent('notify')
  opening.reject(new Error('open'))
  await Promise.all(
    [call, event].map((result) =>
      expect(result).rejects.toMatchObject({ reason: 'CONNECTION_FAILED' }),
    ),
  )
})

test('an event keeps its own coded failure', async () => {
  const { client, writing, started } = setup()
  const event = client.sendEvent('notify')
  await started
  const cause = { code: 'EK04', data: { reason: 'ACCESS_DENIED', detail: 'private' } }
  writing.reject(cause)
  await expect(event).rejects.toMatchObject({ name: 'RequestError', ...cause, cause })
})

test.each(['read', 'write'])('events ignore unrelated codes on %s', async (source) => {
  const { client, writing, reading, started } = setup()
  const event = client.sendEvent('notify')
  await started
  const data = { reason: 'ACCESS_DENIED' }
  if (source === 'read') reading.reject({ code: 'EK04', data })
  else writing.reject({ code: 'EK04', data: { ...data, rid: 'other' } })
  await expect(event).rejects.toMatchObject({ reason: 'CONNECTION_LOST' })
})

test('a dropped event rejects during transport loss even while disposal waits', async () => {
  const { client, writing, reading, started } = setup()
  const disposing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  client.events.on('disposing', () => {
    disposing.resolve()
    return release.promise
  })
  const dropped = vi.fn(() => release.promise)
  client.events.on('writeDropped', dropped)
  const event = client.sendEvent('notify')
  await started
  reading.reject(new Error('read'))
  await disposing.promise
  const error = new DOMException('closed', 'AbortError')
  writing.reject(error)
  try {
    await expect(event).rejects.toMatchObject({ reason: 'CONNECTION_LOST' })
    expect(dropped).toHaveBeenCalledWith({ rid: undefined, reason: 'disposing', error })
  } finally {
    release.resolve()
  }
})

test('deliberate disposal leaves a pending event to finish its write', async () => {
  const { client, writing, started } = setup()
  const event = client.sendEvent('notify')
  await started
  await client.dispose('shutdown')
  writing.reject(new DOMException('closed', 'AbortError'))
  await expect(event).resolves.toBeUndefined()
})

test('a failed open takes precedence over a matching request ID', () => {
  const rid = 'r1'
  const cause = EnkakuErrors.create('ACCESS_DENIED', { data: { rid } })

  expect(toConnectionError({ cause, rid, handedOff: true, openFailed: true })).toMatchObject({
    code: 'EK08',
    reason: 'CONNECTION_FAILED',
  })
})

test.each([
  ['a request error', new RequestError(EnkakuErrors.params('ACCESS_DENIED'))],
  ['a timeout', new RequestTimeoutError('test/read', 10)],
  ['an authentication error', new ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' })],
])('%s made by the client is local and private', (_label, error) => {
  expect(isLocalError(error)).toBe(true)
  expect(isPublicError(error)).toBe(false)
})

test('an error reply of the server is not local', () => {
  const error = RequestError.fromPayload({
    code: 'EK04',
    msg: 'Denied',
    data: { reason: 'ACCESS_DENIED' },
  })
  expect(error.reason).toBe('ACCESS_DENIED')
  expect(isLocalError(error)).toBe(false)
})

test('records the code and reason on a client span', async () => {
  const setAttribute = vi.fn()
  const tracer = {
    startSpan: () => ({
      setAttribute,
      setStatus: vi.fn(),
      recordException: vi.fn(),
      end: vi.fn(),
      spanContext: vi.fn(),
    }),
  } as unknown as Tracer
  const payload = { code: 'EK04', msg: 'Access denied', data: { reason: 'ACCESS_DENIED' } }

  await expect(replyWith(payload, tracer)).rejects.toBeInstanceOf(RequestError)

  expect(setAttribute).toHaveBeenCalledWith('enkaku.error.code', 'EK04:ACCESS_DENIED')
})
