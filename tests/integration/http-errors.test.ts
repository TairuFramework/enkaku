import { once } from 'node:events'
import { createServer as createHTTPServer, type RequestListener } from 'node:http'
import { type AddressInfo, createServer, Socket } from 'node:net'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { SocketTransport } from '@enkaku/socket'
import { expect, onTestFinished, test, vi } from 'vitest'

type Protocol = {
  ping: { type: 'request' }
  watch: { type: 'stream'; receive: { type: 'string' } }
  chat: { type: 'channel'; receive: { type: 'string' }; send: { type: 'string' } }
  notify: { type: 'event' }
}

const calls = {
  request: (client: Client<Protocol>) => client.request('ping'),
  stream: (client: Client<Protocol>) => client.createStream('watch'),
  channel: (client: Client<Protocol>) => client.createChannel('chat'),
  event: (client: Client<Protocol>) => client.sendEvent('notify'),
}

function httpClient(
  fetch: typeof globalThis.fetch,
  { url = 'http://localhost/rpc', redirect }: { url?: string; redirect?: RequestRedirect } = {},
) {
  const client = new Client<Protocol>({
    transport: new ClientTransport<Protocol>({ url, fetch, redirect }),
  })
  onTestFinished(async () => {
    await client.dispose()
  })
  return client
}

function socketError(code: string, syscall: string) {
  return Object.assign(new Error(code), { code, syscall })
}

const refused = socketError('ECONNREFUSED', 'connect')
const refusedError = new TypeError('fetch failed', { cause: refused })
const resetError = new TypeError('fetch failed', { cause: socketError('ECONNRESET', 'read') })
const pending = () => new Promise<Response>(() => {})

test('only the refused request is reported as not run', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementationOnce(pending)
    .mockRejectedValueOnce(refusedError)
  const client = httpClient(fetch)
  const requestA = client.request('ping')
  const requestB = client.request('ping')
  const [sent, refused] = await Promise.all(
    [requestA, requestB].map((call) => call.catch((e) => e)),
  )
  expect(sent).toMatchObject({ code: 'EK09', reason: 'CONNECTION_LOST' })
  expect(refused).toMatchObject({ code: 'EK08', reason: 'CONNECTION_FAILED' })
  expect(refused.data).not.toHaveProperty('rid')
})

test.each([undefined, 'ETIMEDOUT', 'ECONNABORTED'])(
  'uncertain fetch rejection with %s',
  async (code) => {
    const client = httpClient(async () => {
      throw new TypeError('fetch failed', { cause: code ? { code } : undefined })
    })
    await expect(client.request('ping')).rejects.toMatchObject({
      code: 'EK09',
      reason: 'CONNECTION_LOST',
    })
  },
)

test.each([
  socketError('ENOTFOUND', 'getaddrinfo'),
  socketError('EAI_AGAIN', 'getaddrinfo'),
  socketError('EHOSTUNREACH', 'connect'),
  socketError('ENETUNREACH', 'connect'),
  Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
])('connection failure with $code', async (cause) => {
  const client = httpClient(async () => {
    throw new TypeError('fetch failed', { cause: new Error('network failure', { cause }) })
  })
  await expect(client.request('ping')).rejects.toMatchObject({
    code: 'EK08',
    reason: 'CONNECTION_FAILED',
  })
})

test('only the channel sees its session refusal', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementationOnce(pending)
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  const client = httpClient(fetch)
  await Promise.all([
    expect(client.request('ping')).rejects.toMatchObject({
      code: 'EK09',
      reason: 'CONNECTION_LOST',
    }),
    expect(client.createChannel('chat')).rejects.toMatchObject({
      code: 'EK03',
      reason: 'HTTP_UNAUTHENTICATED',
      data: { status: 401 },
    }),
  ])
})

test('a closed port refuses the request', async () => {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  const client = httpClient(fetch, { url: `http://127.0.0.1:${port}` })
  await expect(client.request('ping')).rejects.toMatchObject({
    code: 'EK08',
    reason: 'CONNECTION_FAILED',
  })
})

test.each(Object.entries(calls))(
  'reset then refusal leaves %s outcome unknown',
  async (_, call) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(resetError)
      .mockRejectedValueOnce(refusedError)
    await expect(call(httpClient(fetch))).rejects.toMatchObject({
      code: 'EK09',
      reason: 'CONNECTION_LOST',
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  },
)

test('event reports denial', async () => {
  const client = httpClient(async () => new Response(null, { status: 403 }))
  await expect(client.sendEvent('notify')).rejects.toMatchObject({
    code: 'EK04',
    reason: 'HTTP_DENIED',
    data: { status: 403 },
  })
})

test('event reports refusal without a request ID', async () => {
  const client = httpClient(async () => {
    throw refusedError
  })
  const error = await client.sendEvent('notify').catch((error) => error)
  expect(error).toMatchObject({ code: 'EK08', reason: 'CONNECTION_FAILED' })
  expect(error.data).not.toHaveProperty('rid')
})

test('socket connect timeout means the request did not run', async () => {
  const connect = vi.spyOn(Socket.prototype, 'connect').mockReturnThis()
  const transport = new SocketTransport<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>(
    { socket: '/hangs.sock', connectTimeoutMs: 20 },
  )
  const client = new Client<Protocol>({ transport })
  try {
    await expect(client.request('ping')).rejects.toMatchObject({
      code: 'EK08',
      reason: 'CONNECTION_FAILED',
    })
    expect(connect).toHaveBeenCalledOnce()
    expect(transport.openFailed).toBe(true)
  } finally {
    connect.mockRestore()
    await client.dispose()
  }
})

for (const status of [409, 401]) {
  test.each(Object.entries(calls))(
    `reset then ${status} leaves %s outcome unknown`,
    async (_, call) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockRejectedValueOnce(resetError)
        .mockResolvedValueOnce(new Response(null, { status }))
      await expect(call(httpClient(fetch))).rejects.toMatchObject({
        code: 'EK09',
        data: { reason: 'HTTP_OUTCOME_UNKNOWN', status },
      })
      expect(fetch).toHaveBeenCalledTimes(2)
    },
  )
}

test.each([409, 499])('initial %i leaves the request outcome unknown', async (status) => {
  const client = httpClient(async () => new Response(null, { status }))
  await expect(client.request('ping')).rejects.toMatchObject({
    code: 'EK09',
    data: { reason: 'HTTP_OUTCOME_UNKNOWN', status },
  })
})

function channelClient(send: typeof globalThis.fetch) {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      new Response(new ReadableStream<Uint8Array>(), {
        headers: { 'enkaku-session-id': crypto.randomUUID() },
      }),
    )
    .mockImplementationOnce(send)
    .mockResolvedValue(new Response(null, { status: 204 }))
  return httpClient(fetch)
}

test.each([413, 403])(
  'send answered with %i ends the channel with unknown outcome',
  async (status) => {
    const client = channelClient(async () => new Response(null, { status }))
    const channel = client.createChannel('chat')
    await channel.send('hello')
    await expect(channel).rejects.toMatchObject({
      code: 'EK09',
      data: { reason: 'HTTP_OUTCOME_UNKNOWN', status },
    })
  },
)

test.each([false, true])(
  'refused send leaves channel outcome unknown with slow listener %s',
  async (slow) => {
    const client = channelClient(async () => {
      throw refusedError
    })
    if (slow)
      client.events.on('writeFailed', async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
    const channel = client.createChannel('chat')
    await channel.send('hello')
    await expect(channel).rejects.toMatchObject({ code: 'EK09', reason: 'CONNECTION_LOST' })
  },
)

test.each(['EHOSTUNREACH', 'ENETUNREACH'])('%s on read leaves outcome unknown', async (code) => {
  const client = httpClient(async () => {
    throw new TypeError('fetch failed', { cause: socketError(code, 'read') })
  })
  await expect(client.request('ping')).rejects.toMatchObject({ code: 'EK09' })
})

test.each([
  ['connect', 'EK08'],
  ['read', 'EK09'],
])('aggregate with %s yields %s', async (syscall, code) => {
  const entry = socketError('ENETUNREACH', syscall)
  const cause = Object.assign(new AggregateError([refused, entry]), { code: refused.code })
  const client = httpClient(async () => {
    throw new TypeError('fetch failed', { cause })
  })
  await expect(client.request('ping')).rejects.toMatchObject({ code })
})

test('following redirects makes a refusal uncertain', async () => {
  const client = httpClient(
    async () => {
      throw refusedError
    },
    { redirect: 'follow' },
  )
  await expect(client.request('ping')).rejects.toMatchObject({ code: 'EK09' })
})

async function listen(handler: RequestListener) {
  const server = createHTTPServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    await server[Symbol.asyncDispose]()
  })
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}/rpc`
}

test.each([303, 307])('a 404 after following a %i leaves the outcome unknown', async (status) => {
  const location = await listen((_, response) => {
    response.writeHead(404).end()
  })
  const url = await listen((_, response) => {
    response.writeHead(status, { location }).end()
  })
  const client = httpClient(fetch, { url, redirect: 'follow' })
  await expect(client.request('ping')).rejects.toMatchObject({
    code: 'EK09',
    data: { reason: 'HTTP_OUTCOME_UNKNOWN', status: 404 },
  })
})

test.each(['stream', 'channel'] as const)(
  'reset then 409 opening a %s on an existing session leaves the outcome unknown',
  async (kind) => {
    const sessionID = crypto.randomUUID()
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(new ReadableStream<Uint8Array>(), {
          headers: { 'enkaku-session-id': sessionID },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockRejectedValueOnce(resetError)
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValue(new Response(null, { status: 204 }))
    const client = httpClient(fetch)
    const opener = client.createChannel('chat')
    await opener.send('hello')
    await expect(calls[kind](client)).rejects.toMatchObject({
      code: 'EK09',
      data: { reason: 'HTTP_OUTCOME_UNKNOWN', status: 409 },
    })
    expect(fetch).toHaveBeenCalledTimes(4)
    for (const [, init] of fetch.mock.calls.slice(2)) {
      expect(init?.headers).toMatchObject({ 'enkaku-session-id': sessionID })
    }
  },
)

test('only the session opener sees the 401 while a stream waits', async () => {
  const opening = Promise.withResolvers<Response>()
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(opening.promise)
  const client = httpClient(fetch)
  const opener = client.createChannel('chat')
  const waiting = client.createStream('watch')
  const results = Promise.all([
    expect(opener).rejects.toMatchObject({
      code: 'EK03',
      data: { reason: 'HTTP_UNAUTHENTICATED', status: 401 },
    }),
    expect(waiting).rejects.toMatchObject({ code: 'EK09', reason: 'CONNECTION_LOST' }),
  ])
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  opening.resolve(new Response(null, { status: 401 }))
  await results
  expect(fetch).toHaveBeenCalledOnce()
})
