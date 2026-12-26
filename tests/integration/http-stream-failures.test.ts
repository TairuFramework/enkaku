import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { ServerTransport } from '@enkaku/http-serve'
import type { ProtocolDefinition } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { decodeMessage } from '@enkaku/transport'
import { type ServerType, serve as serveHTTP } from '@hono/node-server'
import { expect, onTestFinished, test } from 'vitest'

const protocol = {
  echo: { type: 'request', result: { type: 'string' } },
  watch: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  chat: {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

type Sent = { typ: string; rid?: string }
type Intercept = (sent: Sent, forward: () => Promise<Response>) => Promise<Response> | undefined

type RunParams = { signal: AbortSignal; writable: WritableStream<string> }

async function setup(intercept?: Intercept) {
  const signals: Array<AbortSignal> = []
  const finish = Promise.withResolvers<string>()
  async function run({ signal, writable }: RunParams) {
    signals.push(signal)
    const stopped = new Promise<string>((resolve) => {
      signal.addEventListener('abort', () => resolve('stopped'), { once: true })
    })
    await writable.getWriter().write('one')
    return await Promise.race([stopped, finish.promise])
  }
  const serverTransport = new ServerTransport<Protocol>()
  const server = serve<Protocol>({
    protocol,
    transport: serverTransport,
    handlers: { echo: () => 'ok', watch: run, chat: run },
    requireAuth: false,
  })
  const { httpServer, port } = await new Promise<{ httpServer: ServerType; port: number }>(
    (resolve) => {
      const httpServer = serveHTTP(
        { fetch: serverTransport.fetch, hostname: '127.0.0.1', port: 0 },
        ({ port }) => resolve({ httpServer, port }),
      )
    },
  )
  const statuses: Array<[string, number]> = []
  const clients: Array<Client<Protocol>> = []
  function connect() {
    const client = new Client<Protocol>({
      protocol,
      transport: new ClientTransport<Protocol>({
        url: `http://127.0.0.1:${port}`,
        fetch: async (url, init) => {
          const { payload } = decodeMessage<{ payload: Sent }>(JSON.parse(String(init?.body)))
          const forward = () => globalThis.fetch(url, init)
          const response = await (intercept?.(payload, forward) ?? forward())
          statuses.push([payload.typ, response.status])
          return response
        },
      }),
    })
    clients.push(client)
    return client
  }
  const client = connect()
  onTestFinished(async () => {
    await Promise.all(clients.map((client) => client.dispose()))
    await server.dispose()
    httpServer.close()
  })
  const other = client.createStream('watch', { id: 'other' })
  const reader = other.readable.getReader()
  await expect(reader.read()).resolves.toEqual({ done: false, value: 'one' })
  async function expectOtherCallsWork() {
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(signals[0]?.aborted).toBe(false)
    await expect(client.request('echo')).resolves.toBe('ok')
    finish.resolve('finished')
    await expect(other).resolves.toBe('finished')
  }
  return { client, connect, expectOtherCallsWork, statuses }
}

const openings = (['stream', 'channel'] as const).flatMap((typ) => {
  return [true, false].map((hasSession) => ({ typ, hasSession }))
})

test.each(openings)(
  'a $typ refused for a duplicate request ID leaves the call of another client running, session open: $hasSession',
  async ({ typ, hasSession }) => {
    const { connect, expectOtherCallsWork, statuses } = await setup()
    const second = connect()
    if (hasSession) {
      const reader = second.createStream('watch', { id: 'second' }).readable.getReader()
      await expect(reader.read()).resolves.toEqual({ done: false, value: 'one' })
    }
    const refused =
      typ === 'stream'
        ? second.createStream('watch', { id: 'other' })
        : second.createChannel('chat', { id: 'other' })
    await expect(refused).rejects.toThrow()
    expect(statuses).toContainEqual([typ, 409])
    await expectOtherCallsWork()
  },
)

const failures = [
  ['an unreadable body', '<p>not a reply</p>', 200, 'HTTP_RESPONSE_UNREADABLE'],
  ['status 502', null, 502, 'HTTP_OUTCOME_UNKNOWN'],
] as const
const cases = failures.flatMap(([name, body, status, reason]) => {
  return (['stream', 'channel', 'send'] as const).map((typ) => ({
    typ,
    name,
    body,
    status,
    reason,
  }))
})

test.each(cases)(
  'a call fails once and leaves other calls running when the answer to its $typ message is $name',
  async ({ typ, body, status, reason }) => {
    const { client, expectOtherCallsWork } = await setup((sent, forward) => {
      if (sent.rid !== 'bad' || sent.typ !== typ) return
      return forward().then(() => new Response(body, { status }))
    })
    const ended: Array<unknown> = []
    client.events.on('requestEnd', (event) => {
      ended.push(event)
    })
    const procedure = typ === 'stream' ? 'watch' : 'chat'
    if (typ === 'stream') {
      const call = client.createStream('watch', { id: 'bad' })
      await expect(call).rejects.toMatchObject({ reason, data: { status } })
    } else {
      const call = client.createChannel('chat', { id: 'bad' })
      const failed = expect(call).rejects.toMatchObject({ reason, data: { status } })
      if (typ === 'send') await call.send('hello')
      await failed
    }
    expect(ended).toEqual([{ rid: 'bad', procedure, status: 'error' }])
    await expectOtherCallsWork()
  },
)
