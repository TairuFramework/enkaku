import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { decodeMessage } from '@enkaku/transport'
import { randomIdentity, stringifyToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import {
  ClientTransport,
  type ClientTransportParams,
  createTransportStream,
  ResponseError,
} from '../src/index.js'

type Protocol = { ping: { type: 'request' } }
const request = {
  payload: { typ: 'request', prc: 'ping', rid: 'r' },
} as AnyClientMessageOf<Protocol>

async function errorPayloadFor(status: number) {
  const stream = createTransportStream<Protocol>({
    url: 'http://localhost',
    fetch: async () => new Response(null, { status }),
  })
  const reader = stream.readable.getReader()
  try {
    await stream.send(request)
    return (await reader.read()).value?.payload
  } finally {
    await reader.cancel()
    await stream.writable.close()
  }
}

test.each([
  [204, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [400, 'EK02', 'HTTP_INVALID'],
  [401, 'EK03', 'HTTP_UNAUTHENTICATED'],
  [403, 'EK04', 'HTTP_DENIED'],
  [404, 'EK05', 'HTTP_NOT_FOUND'],
  [408, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [409, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [499, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [429, 'EK07', 'HTTP_LIMITED'],
  [503, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
])('status %i is %s', async (status, code, reason) => {
  expect(await errorPayloadFor(status)).toMatchObject({ code, data: { reason, status } })
})

test('a failed retry keeps the original reset', async () => {
  const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET', syscall: 'read' } })
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(reset)
    .mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED', syscall: 'connect' } }),
    )
  const stream = createTransportStream<Protocol>({ url: 'http://localhost', fetch })
  try {
    const error = await stream.send(request).catch((error) => error)
    expect(error.cause).toBe(reset)
  } finally {
    await stream.writable.close()
  }
})

test('ResponseError identifies itself by name', () => {
  expect(new ResponseError(new Response(null, { status: 401 })).name).toBe('ResponseError')
})

const SECRET = 'text-of-the-body'

const callProtocol = {
  echo: { type: 'request', result: { type: 'string' } },
  notify: { type: 'event' },
  watch: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type CallProtocol = typeof callProtocol

type CallPayload = { typ: string; prc?: string; rid?: string; jti?: string }
type Reply = (payload: CallPayload, response: ServerResponse) => unknown

function toMessage(payload: CallPayload & { val?: string }): AnyClientMessageOf<CallProtocol> {
  return { payload } as unknown as AnyClientMessageOf<CallProtocol>
}

function echoRequest(rid: string) {
  return toMessage({ typ: 'request', prc: 'echo', rid })
}

function resultFor(rid: string | undefined, val = `result of ${rid}`) {
  return { payload: { typ: 'result', rid, val } }
}

async function serve(reply: Reply) {
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.on('end', () => {
      void reply(decodeMessage<{ payload: CallPayload }>(JSON.parse(body)).payload, response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function withTransport(
  { reply, ...params }: Omit<ClientTransportParams, 'url'> & { reply: Reply },
  run: (transport: ClientTransport<CallProtocol>) => Promise<void>,
) {
  const server = await serve(reply)
  const transport = new ClientTransport<CallProtocol>({ ...params, url: server.url })
  try {
    await run(transport)
  } finally {
    await transport.dispose()
    await server.close()
  }
}

function openSession(response: ServerResponse) {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'enkaku-session-id': 'session',
  })
  response.write(':\n\n')
}

function sendEvent(response: ServerResponse, message: unknown) {
  response.write(`data: ${JSON.stringify(message)}\n\n`)
}

function opaqueResponse(): Response {
  const response = Response.error()
  vi.spyOn(response, 'type', 'get').mockReturnValue('opaque')
  return response
}

function textOf(error: unknown): string {
  const parts: Array<string> = []
  for (let current = error; current instanceof Error; current = current.cause) {
    parts.push(current.message, String(current.stack))
  }
  return parts.join('\n')
}

const unreadable = { code: 'EK09', data: { reason: 'HTTP_RESPONSE_UNREADABLE', status: 200 } }

describe('a reply that cannot be used', () => {
  const signer = randomIdentity()
  const cases: Array<[string, (response: ServerResponse) => unknown, object]> = [
    ['is not JSON', (response) => response.end(`<p>${SECRET}</p>`), unreadable],
    ['is empty', (response) => response.end(), unreadable],
    ['is not UTF-8', (response) => response.end(Uint8Array.of(0x22, 0xc3, 0x22)), unreadable],
    ['is null', (response) => response.end('null'), unreadable],
    [
      'exceeds the size limit',
      (response) => response.end(JSON.stringify(resultFor('bad', SECRET.repeat(100)))),
      { code: 'EK09', data: { reason: 'HTTP_RESPONSE_TOO_LARGE', status: 200, maxBytes: 1024 } },
    ],
    [
      'has no payload',
      (response) => response.end(JSON.stringify({ rid: 'bad', val: SECRET })),
      unreadable,
    ],
    [
      'has a list as payload',
      (response) => response.end(JSON.stringify({ payload: [SECRET] })),
      unreadable,
    ],
    [
      'has no request ID',
      (response) => response.end(JSON.stringify(resultFor(undefined, SECRET))),
      unreadable,
    ],
    [
      'has the request ID of the other call',
      (response) => response.end(JSON.stringify(resultFor('good', SECRET))),
      unreadable,
    ],
    [
      'is signed with the request ID of the other call',
      async (response) => {
        const token = await signer.signToken(resultFor('good', SECRET))
        response.end(JSON.stringify(stringifyToken(token)))
      },
      unreadable,
    ],
    [
      'is a signed token with a broken payload',
      (response) => {
        const encode = (text: string) => Buffer.from(text).toString('base64url')
        response.end(JSON.stringify(`${encode('{}')}.${encode(SECRET)}.${encode('x')}`))
      },
      unreadable,
    ],
    [
      'is cut off',
      (response) => {
        response.writeHead(200, { 'content-length': '100' })
        response.write(SECRET, () => response.destroy())
      },
      unreadable,
    ],
  ]

  test.each(cases)('fails only its own call when it %s', async (_name, answer, expected) => {
    let answerGood: (() => void) | undefined
    const reply: Reply = ({ rid }, response) => {
      if (rid === 'bad') return answer(response)
      answerGood = () => response.end(JSON.stringify(resultFor(rid)))
    }
    await withTransport({ reply, maxResponseBytes: 1024 }, async (transport) => {
      const good = transport.write(echoRequest('good'))
      await vi.waitFor(() => expect(answerGood).toBeDefined())
      await transport.write(echoRequest('bad'))
      const failure = await transport.read()
      expect(failure.value?.payload).toMatchObject({ typ: 'error', rid: 'bad', ...expected })
      expect(JSON.stringify(failure.value)).not.toContain(SECRET)
      answerGood?.()
      await good
      expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
    })
  })

  test.each(['opaque', 'opaqueredirect', 'error', 'default'] as const)(
    'fails only its own call when the response has status 0 and type %s',
    async (type) => {
      let answerGood: (() => void) | undefined
      const reply: Reply = ({ rid }, response) => {
        answerGood = () => response.end(JSON.stringify(resultFor(rid)))
      }
      const fetch: typeof globalThis.fetch = async (url, init) => {
        if (!String(init?.body).includes('"bad"')) return await globalThis.fetch(url, init)
        const response = Response.error()
        vi.spyOn(response, 'type', 'get').mockReturnValue(type)
        return response
      }
      await withTransport({ reply, fetch }, async (transport) => {
        const good = transport.write(echoRequest('good'))
        await vi.waitFor(() => expect(answerGood).toBeDefined())
        await transport.write(echoRequest('bad'))
        expect((await transport.read()).value?.payload).toMatchObject({
          typ: 'error',
          rid: 'bad',
          code: 'EK09',
          data: { reason: 'HTTP_RESPONSE_UNREADABLE', status: 0 },
        })
        answerGood?.()
        await good
        expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
      })
    },
  )

  test.each(['stream', 'channel', 'send'] as const)(
    'to a %s message fails only that call and keeps the event stream',
    async (typ) => {
      let session: ServerResponse | undefined
      const reply: Reply = (payload, response) => {
        if (payload.rid === 'first') {
          session = response
          openSession(response)
        } else if (payload.typ === typ) {
          response.end(SECRET)
        } else {
          response.writeHead(204).end()
        }
      }
      await withTransport({ reply }, async (transport) => {
        await transport.write(toMessage({ typ: 'stream', prc: 'watch', rid: 'first' }))
        if (typ === 'send') {
          await transport.write(toMessage({ typ: 'channel', prc: 'chat', rid: 'bad' }))
          await transport.write(toMessage({ typ, prc: 'chat', rid: 'bad', val: 'hello' }))
        } else {
          await transport.write(
            toMessage({ typ, prc: typ === 'stream' ? 'watch' : 'chat', rid: 'bad' }),
          )
        }
        expect((await transport.read()).value?.payload).toMatchObject({
          typ: 'error',
          rid: 'bad',
          ...unreadable,
        })
        if (session == null) throw new Error('Missing session')
        sendEvent(session, resultFor('first'))
        expect(await transport.read()).toEqual({ done: false, value: resultFor('first') })
      })
    },
  )

  test('to a send does not change the result that the channel already has', async () => {
    let session: ServerResponse | undefined
    let answerSend: (() => void) | undefined
    const reply: Reply = ({ typ }, response) => {
      if (typ === 'channel') {
        session = response
        openSession(response)
      } else if (typ === 'send') {
        answerSend = () => response.end(SECRET)
      }
    }
    const server = await serve(reply)
    const client = new Client<CallProtocol>({
      transport: new ClientTransport<CallProtocol>({ url: server.url }),
    })
    try {
      const channel = client.createChannel('chat', { id: 'channel' })
      const sent = channel.send('hello')
      await vi.waitFor(() => expect(answerSend).toBeDefined())
      if (session == null) throw new Error('Missing session')
      sendEvent(session, resultFor('channel'))
      await expect(channel).resolves.toBe('result of channel')
      const late = client.events.once('lateReply')
      answerSend?.()
      await sent
      await late
      await expect(channel).resolves.toBe('result of channel')
    } finally {
      await client.dispose()
      await server.close()
    }
  })

  test('to an event ends the stream without the text of the body', async () => {
    await withTransport(
      { reply: (_payload, response) => response.end(SECRET) },
      async (transport) => {
        await transport.write(toMessage({ typ: 'event', prc: 'notify' }))
        const error = await transport.read().catch((cause: unknown) => cause)
        expect(error).toMatchObject({ message: 'Failed to parse response' })
        expect(textOf(error)).not.toContain(SECRET.slice(0, 8))
      },
    )
  })

  test('to an event does not reach the call whose request ID it has', async () => {
    let answerGood: (() => void) | undefined
    const reply: Reply = ({ typ, rid }, response) => {
      if (typ === 'event') response.end(JSON.stringify(resultFor('good', SECRET)))
      else answerGood = () => response.end(JSON.stringify(resultFor(rid)))
    }
    const parse = vi.spyOn(JSON, 'parse')
    try {
      await withTransport({ reply }, async (transport) => {
        const good = transport.write(echoRequest('good'))
        await vi.waitFor(() => expect(answerGood).toBeDefined())
        await transport.write(toMessage({ typ: 'event', prc: 'notify' }))
        await vi.waitFor(() =>
          expect(parse).toHaveBeenCalledWith(JSON.stringify(resultFor('good', SECRET))),
        )
        answerGood?.()
        await good
        expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
      })
    } finally {
      parse.mockRestore()
    }
  })

  test('to an abort is ignored when it has the request ID of another call', async () => {
    const reply: Reply = ({ typ, rid }, response) => {
      response.end(JSON.stringify(typ === 'abort' ? resultFor('good', SECRET) : resultFor(rid)))
    }
    await withTransport({ reply }, async (transport) => {
      await transport.write(toMessage({ typ: 'abort', rid: 'aborted' }))
      await transport.write(echoRequest('good'))
      expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
    })
  })

  test('in the event stream still ends the stream, without the text of the event', async () => {
    const reply: Reply = (_payload, response) => {
      openSession(response)
      response.write(`data: ${SECRET}\n\n`)
    }
    await withTransport({ reply }, async (transport) => {
      await transport.write(toMessage({ typ: 'stream', prc: 'watch', rid: 'first' }))
      const error = await transport.read().catch((cause: unknown) => cause)
      expect(error).toMatchObject({ message: 'Failed to parse response' })
      expect(textOf(error)).not.toContain(SECRET.slice(0, 8))
    })
  })

  test.each([
    ['null', null],
    ['text', SECRET],
    ['a list', [SECRET]],
    ['a message without a payload', { rid: 'first', val: SECRET }],
    ['a message with a payload that is null', { payload: null, val: SECRET }],
    ['a message with a payload that is a list', { payload: [SECRET] }],
    ['a message without a request ID', { payload: { typ: 'result', val: SECRET } }],
    [
      'a message with a number as request ID',
      { payload: { typ: 'receive', rid: 17, val: SECRET } },
    ],
    ['a message with a list as request ID', { payload: { typ: 'receive', rid: ['first'] } }],
  ])('ends the event stream when an event is %s', async (_name, event) => {
    let session: ServerResponse | undefined
    const reply: Reply = (_payload, response) => {
      session = response
      openSession(response)
      sendEvent(response, resultFor('first'))
    }
    await withTransport({ reply }, async (transport) => {
      await transport.write(toMessage({ typ: 'stream', prc: 'watch', rid: 'first' }))
      expect(await transport.read()).toEqual({ done: false, value: resultFor('first') })
      if (session == null) throw new Error('Missing session')
      sendEvent(session, event)
      const error = await transport.read().catch((cause: unknown) => cause)
      expect(error).toMatchObject({ message: 'Failed to parse response' })
      expect(textOf(error)).not.toContain(SECRET.slice(0, 8))
    })
  })

  test.each([
    ['request', true],
    ['request', false],
    ['send', true],
    ['send', false],
  ] as const)(
    'to a cancelled %s is not reported with cancelOnAbort=%s',
    async (typ, cancelOnAbort) => {
      let answerBad: (() => void) | undefined
      const reply: Reply = (payload, response) => {
        if (payload.typ === 'channel') openSession(response)
        else if (payload.typ === 'abort') response.writeHead(204).end()
        else if (payload.rid === 'good') response.end(JSON.stringify(resultFor('good')))
        else {
          response.write(SECRET)
          answerBad = () => response.end()
        }
      }
      await withTransport({ reply, cancelOnAbort }, async (transport) => {
        if (typ === 'send') {
          await transport.write(toMessage({ typ: 'channel', prc: 'chat', rid: 'bad' }))
        }
        await transport.write(toMessage({ typ, prc: 'echo', rid: 'bad' }))
        await transport.write(toMessage({ typ: 'abort', rid: 'bad' }))
        answerBad?.()
        await new Promise((resolve) => setTimeout(resolve, 30))
        await transport.write(echoRequest('good'))
        expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
      })
    },
  )

  test.each([true, false])(
    'to a cancelled request is not reported when it is opaque, cancelOnAbort=%s',
    async (cancelOnAbort) => {
      const answer = Promise.withResolvers<Response>()
      const reply: Reply = ({ typ, rid }, response) => {
        if (typ === 'abort') response.writeHead(204).end()
        else response.end(JSON.stringify(resultFor(rid)))
      }
      const fetch: typeof globalThis.fetch = async (url, init) => {
        const { payload } = JSON.parse(String(init?.body)) as { payload: CallPayload }
        if (payload.typ === 'request' && payload.rid === 'bad') return await answer.promise
        return await globalThis.fetch(url, init)
      }
      await withTransport({ reply, fetch, cancelOnAbort }, async (transport) => {
        const cancelled = transport.write(echoRequest('bad'))
        await transport.write(toMessage({ typ: 'abort', rid: 'bad' }))
        answer.resolve(opaqueResponse())
        await cancelled
        await transport.write(echoRequest('good'))
        expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
      })
    },
  )

  test('to an abort is ignored when it is opaque', async () => {
    const reply: Reply = ({ rid }, response) => response.end(JSON.stringify(resultFor(rid)))
    const fetch: typeof globalThis.fetch = async (url, init) => {
      if (String(init?.body).includes('"abort"')) return opaqueResponse()
      return await globalThis.fetch(url, init)
    }
    await withTransport({ reply, fetch }, async (transport) => {
      await expect(
        transport.write(toMessage({ typ: 'abort', rid: 'aborted' })),
      ).resolves.toBeUndefined()
      await transport.write(echoRequest('good'))
      expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
    })
  })

  test('to two sends of an aborted channel is not reported', async () => {
    const answers: Array<() => void> = []
    const reply: Reply = ({ typ, rid }, response) => {
      if (typ === 'channel') openSession(response)
      else if (typ === 'abort') response.writeHead(204).end()
      else if (typ === 'send') {
        response.write(SECRET)
        answers.push(() => response.end())
      } else response.end(JSON.stringify(resultFor(rid)))
    }
    await withTransport({ reply }, async (transport) => {
      await transport.write(toMessage({ typ: 'channel', prc: 'chat', rid: 'bad' }))
      for (const val of ['one', 'two']) {
        await transport.write(toMessage({ typ: 'send', prc: 'chat', rid: 'bad', val }))
      }
      expect(answers).toHaveLength(2)
      await transport.write(toMessage({ typ: 'abort', rid: 'bad' }))
      for (const answer of answers) answer()
      await new Promise((resolve) => setTimeout(resolve, 30))
      await transport.write(echoRequest('good'))
      expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
    })
  })

  test('to a call that timed out is not reported', async () => {
    let answerBad: (() => void) | undefined
    const reply: Reply = ({ typ, rid }, response) => {
      if (typ === 'abort') response.writeHead(204).end()
      else if (rid === 'good') response.end(JSON.stringify(resultFor('good')))
      else answerBad = () => response.end(SECRET)
    }
    const server = await serve(reply)
    const client = new Client<CallProtocol>({
      transport: new ClientTransport<CallProtocol>({ url: server.url }),
    })
    const lateReplies: Array<unknown> = []
    client.events.on('lateReply', (event) => {
      lateReplies.push(event)
    })
    try {
      await expect(client.request('echo', { id: 'bad', timeout: 50 })).rejects.toMatchObject({
        reason: 'REQUEST_TIMEOUT',
      })
      answerBad?.()
      await new Promise((resolve) => setTimeout(resolve, 30))
      await expect(client.request('echo', { id: 'good' })).resolves.toBe('result of good')
      expect(lateReplies).toEqual([])
    } finally {
      await client.dispose()
      await server.close()
    }
  })

  test.each([false, true])(
    'rejects one client call and leaves the other with verifyReply=%s',
    async (verifyReply) => {
      let answerGood: (() => Promise<void>) | undefined
      const reply: Reply = ({ rid, jti }, response) => {
        if (rid === 'bad') response.end(SECRET.repeat(100))
        else {
          answerGood = async () => {
            const { payload } = resultFor(rid)
            const token = await signer.signToken({ payload: { ...payload, req: jti } })
            response.end(JSON.stringify(stringifyToken(token)))
          }
        }
      }
      const server = await serve(reply)
      const client = new Client<CallProtocol>({
        transport: new ClientTransport<CallProtocol>({ url: server.url, maxResponseBytes: 1024 }),
        identity: randomIdentity(),
        protocol: callProtocol,
        serverID: signer.id,
        verifyReply,
      })
      try {
        const good = client.request('echo', { id: 'good' })
        await vi.waitFor(() => expect(answerGood).toBeDefined())
        const error = await client.request('echo', { id: 'bad' }).catch((cause: unknown) => cause)
        expect(error).toBeInstanceOf(RequestError)
        expect(error).toMatchObject({
          category: 'outcomeUnknown',
          reason: 'HTTP_RESPONSE_TOO_LARGE',
          data: { status: 200, maxBytes: 1024 },
        })
        expect(textOf(error)).not.toContain(SECRET)
        expect(client.verifiedServerID).toBeUndefined()
        await answerGood?.()
        await expect(good).resolves.toBe('result of good')
      } finally {
        await client.dispose()
        await server.close()
      }
    },
  )
})

describe('an HTTP error status', () => {
  test.each(['request', 'stream', 'channel', 'send'] as const)(
    'fails a %s without the reason phrase of the server',
    async (typ) => {
      const reply: Reply = (payload, response) => {
        if (payload.rid === 'bad' && payload.typ === typ) response.writeHead(502, SECRET).end()
        else if (payload.rid === 'session') openSession(response)
        else response.writeHead(204).end()
      }
      const server = await serve(reply)
      const client = new Client<CallProtocol>({
        transport: new ClientTransport<CallProtocol>({ url: server.url }),
      })
      try {
        client.createStream('watch', { id: 'session' }).catch(() => {})
        const config = { id: 'bad' }
        let call: Promise<string>
        if (typ === 'request') call = client.request('echo', config)
        else if (typ === 'stream') call = client.createStream('watch', config)
        else {
          const channel = client.createChannel('chat', config)
          if (typ === 'send') void channel.send('hello')
          call = channel
        }
        const error = await call.catch((cause: unknown) => cause)
        expect(error).toMatchObject({
          message: 'Transport request failed with status 502',
          data: { reason: 'HTTP_OUTCOME_UNKNOWN', status: 502 },
        })
        expect(textOf(error)).not.toContain(SECRET)
      } finally {
        await client.dispose()
        await server.close()
      }
    },
  )

  test('keeps the reason phrase in the ResponseError that an event write throws', async () => {
    const reply: Reply = (_payload, response) => response.writeHead(502, 'Proxy down').end('body')
    await withTransport({ reply }, async (transport) => {
      const error = await transport
        .write(toMessage({ typ: 'event', prc: 'notify' }))
        .catch((cause: unknown) => cause)
      if (!(error instanceof ResponseError)) throw new Error('Expected a ResponseError')
      expect(error.message).toBe('Transport request failed with status 502 (Proxy down)')
      await expect(error.response.text()).resolves.toBe('body')
    })
  })

  test.each(['request', 'stream', 'send', 'abort'] as const)(
    'closes the unread body of the answer to a %s',
    async (typ) => {
      const closed = Promise.withResolvers<void>()
      const reply: Reply = (payload, response) => {
        if (payload.rid === 'session') openSession(response)
        else if (payload.rid === 'good') response.end(JSON.stringify(resultFor('good')))
        else {
          response.on('close', closed.resolve)
          response.writeHead(502)
          response.write('start of a body')
        }
      }
      await withTransport({ reply }, async (transport) => {
        await transport.write(toMessage({ typ: 'stream', prc: 'watch', rid: 'session' }))
        await transport.write(toMessage({ typ, prc: 'any', rid: 'bad' }))
        await closed.promise
        if (typ !== 'abort') {
          expect((await transport.read()).value).toMatchObject({ payload: { rid: 'bad' } })
        }
        await transport.write(echoRequest('good'))
        expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
      })
    },
  )

  test.each([
    ['fails', () => Promise.reject(new Error('Cancel failed'))],
    ['never ends', () => new Promise<void>(() => {})],
  ])('is reported when closing its body %s', async (_name, cancel) => {
    const cancelled = vi.fn(cancel)
    const fetch: typeof globalThis.fetch = async () => {
      return new Response(new ReadableStream({ cancel: cancelled }), { status: 502 })
    }
    const stream = createTransportStream<Protocol>({ url: 'http://localhost', fetch })
    const reader = stream.readable.getReader()
    await stream.send(request)
    expect((await reader.read()).value).toMatchObject({ payload: { data: { status: 502 } } })
    expect(cancelled).toHaveBeenCalledOnce()
    await stream.writable.close()
  })

  type FailingBody = { cancel?: unknown }

  function responseWith(getBody: () => unknown): Response {
    const response = new Response(null, { status: 502 })
    Object.defineProperty(response, 'body', { get: getBody })
    return response
  }

  const fails = () => {
    throw new Error('Cancel failed')
  }
  const bodies: Array<[string, () => FailingBody | undefined]> = [
    ['is missing', () => undefined],
    ['cannot be read', fails],
    ['has no cancel method', () => ({})],
    ['throws when it is cancelled', () => ({ cancel: fails })],
    ['returns nothing when it is cancelled', () => ({ cancel: () => {} })],
    ['rejects when it is cancelled', () => ({ cancel: () => Promise.reject(new Error('No')) })],
  ]

  test.each(
    bodies.flatMap(([name, getBody]) => {
      return (['request', 'abort'] as const).map((typ) => ({ name, getBody, typ }))
    }),
  )('fails no other call when the body of the answer to a $typ $name', async ({ getBody, typ }) => {
    const answer = Promise.withResolvers<Response>()
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const { payload } = JSON.parse(String(init?.body)) as { payload: CallPayload }
      return payload.rid === 'good' ? await answer.promise : responseWith(getBody)
    }
    const transport = new ClientTransport<CallProtocol>({ url: 'http://localhost', fetch })
    try {
      const good = transport.write(echoRequest('good'))
      await transport.write(toMessage({ typ, prc: 'echo', rid: 'bad' }))
      if (typ === 'request') {
        expect((await transport.read()).value).toMatchObject({
          payload: { rid: 'bad', data: { status: 502 } },
        })
      }
      answer.resolve(Response.json(resultFor('good')))
      await good
      expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
    } finally {
      await transport.dispose()
    }
  })

  test('destroys an unread body that is a Node stream', async () => {
    const body = new PassThrough()
    const transport = new ClientTransport<CallProtocol>({
      url: 'http://localhost',
      fetch: async () => responseWith(() => body),
    })
    await transport.write(echoRequest('bad'))
    expect((await transport.read()).value).toMatchObject({ payload: { data: { status: 502 } } })
    expect(body.destroyed).toBe(true)
    await transport.dispose()
  })

  test('fails no other call when an unread Node stream reports an error on destroy', async () => {
    const uncaught: Array<unknown> = []
    const onUncaught = (error: unknown) => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)
    const body = new Readable({
      read() {},
      destroy(_error, callback) {
        callback(new Error('destroy failed'))
      },
    })
    const answer = Promise.withResolvers<Response>()
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const { payload } = JSON.parse(String(init?.body)) as { payload: CallPayload }
      return payload.rid === 'good' ? await answer.promise : responseWith(() => body)
    }
    const transport = new ClientTransport<CallProtocol>({ url: 'http://localhost', fetch })
    try {
      const good = transport.write(echoRequest('good'))
      await transport.write(echoRequest('bad'))
      expect((await transport.read()).value).toMatchObject({
        payload: { rid: 'bad', data: { status: 502 } },
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      answer.resolve(Response.json(resultFor('good')))
      await good
      expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
      await transport.dispose()
    }
  })

  test.each([200, 502])(
    'closes the body of an answer with status %i that arrives after its call was cancelled',
    async (status) => {
      const answer = Promise.withResolvers<Response>()
      const cancelled = vi.fn()
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        const { payload } = JSON.parse(String(init?.body)) as { payload: CallPayload }
        if (payload.typ === 'abort') return new Response(null, { status: 204 })
        if (payload.rid === 'bad') return await answer.promise
        return Response.json(resultFor(payload.rid))
      }
      const transport = new ClientTransport<CallProtocol>({
        url: 'http://localhost',
        fetch,
        cancelOnAbort: true,
      })
      const cancelledCall = transport.write(echoRequest('bad'))
      await transport.write(toMessage({ typ: 'abort', rid: 'bad' }))
      answer.resolve(new Response(new ReadableStream({ cancel: cancelled }), { status }))
      await cancelledCall
      expect(cancelled).toHaveBeenCalledOnce()
      await transport.write(echoRequest('good'))
      expect(await transport.read()).toEqual({ done: false, value: resultFor('good') })
      await transport.dispose()
    },
  )

  test('keeps the body that the error of a failed session opening exposes', async () => {
    const reply: Reply = (_payload, response) => response.writeHead(502).end('body')
    await withTransport({ reply }, async (transport) => {
      const error = await transport
        .write(toMessage({ typ: 'stream', prc: 'watch', rid: 'first' }))
        .catch((cause: unknown) => cause)
      if (!(error instanceof ResponseError)) throw new Error('Expected a ResponseError')
      await expect(error.response.text()).resolves.toBe('body')
    })
  })
})
