import { once } from 'node:events'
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

function httpClient(fetch: typeof globalThis.fetch, url = 'http://localhost/rpc') {
  const client = new Client<Protocol>({ transport: new ClientTransport<Protocol>({ url, fetch }) })
  onTestFinished(async () => {
    await client.dispose()
  })
  return client
}

const refusedError = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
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

test.each(['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])(
  'connection failure with %s',
  async (code) => {
    const client = httpClient(async () => {
      throw new TypeError('fetch failed', { cause: { cause: { code } } })
    })
    await expect(client.request('ping')).rejects.toMatchObject({
      code: 'EK08',
      reason: 'CONNECTION_FAILED',
    })
  },
)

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
  const client = httpClient(fetch, `http://127.0.0.1:${port}`)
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
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))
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
