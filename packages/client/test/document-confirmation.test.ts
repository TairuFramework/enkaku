import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { Server } from '@enkaku/server'
import { DirectTransports } from '@enkaku/transport'
import { createMultiKeyIdentity, createUnsignedToken, randomIdentity } from '@kokuin/token'
import { defer } from '@sozai/async'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { Client } from '../src/client.js'

const protocol = {
  chat: { type: 'channel', send: { type: 'string' }, receive: { type: 'string' } },
  notify: { type: 'event' },
  echo: { type: 'request', result: { type: 'string' } },
  fail: { type: 'request' },
  watch: { type: 'stream', receive: { type: 'string' } },
} as const

type Protocol = typeof protocol

async function setup(
  params: { serverID?: string; embedLongForm?: boolean; verifyReply?: boolean } = {},
) {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const serverIdentity = randomIdentity()
  const types: Array<string> = []
  const issuers: Array<string | undefined> = []
  const pairs: Array<DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>> =
    []
  const servers: Array<Server<Protocol>> = []
  const twoWritten = defer<void>()
  const abortWritten = defer<void>()
  const streamDone = defer<void>()
  function connect() {
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const write = transports.client.write.bind(transports.client)
    transports.client.write = async (message) => {
      types.push(message.payload.typ)
      issuers.push('iss' in message.payload ? message.payload.iss : undefined)
      await write(message)
      if (message.payload.typ === 'abort') abortWritten.resolve()
      if (issuers.length === 2) twoWritten.resolve()
    }
    pairs.push(transports)
    return transports
  }
  function serve(
    transports: DirectTransports<AnyServerMessageOf<Protocol>, AnyClientMessageOf<Protocol>>,
  ) {
    const server = new Server<Protocol>({
      identity: serverIdentity,
      protocol,
      signReply: true,
      accessRules: { '*': { allow: true } },
      transports: [transports.server],
      handlers: {
        chat: () => {},
        notify: () => {},
        echo: () => 'ok',
        fail: () => {
          throw new Error('deliberate refusal')
        },
        watch: async ({ writable }) => {
          const writer = writable.getWriter()
          await writer.write('ready')
          await streamDone.promise
          await writer.close()
        },
      },
    })
    servers.push(server)
    return server
  }
  function replaceTransport() {
    const replacement = connect()
    serve(replacement)
    return replacement.client
  }
  const transports = connect()
  const client = new Client<Protocol>({
    identity,
    serverID: serverIdentity.id,
    transport: transports.client,
    handleTransportDisposed: replaceTransport,
    handleTransportError: replaceTransport,
    ...params,
  })
  onTestFinished(async () => {
    streamDone.resolve()
    await client.dispose()
    for (const server of servers) await server.dispose()
    for (const pair of pairs) await pair.dispose()
  })
  return {
    client,
    identity,
    types,
    issuers,
    transports,
    serve,
    twoWritten,
    streamDone,
    abortWritten,
  }
}

describe('peer document confirmation', () => {
  test('concurrent first requests succeed before the server has cached the sender document', async () => {
    const fixture = await setup()
    const calls = Promise.all([fixture.client.request('echo'), fixture.client.request('echo')])
    const results = expect(calls).resolves.toEqual(['ok', 'ok'])
    await fixture.twoWritten.promise
    fixture.serve(fixture.transports)
    await results
    expect(fixture.issuers).toEqual([fixture.identity.longForm, fixture.identity.longForm])
    await expect(fixture.client.request('echo')).resolves.toBe('ok')
    await fixture.client.request('echo')
    expect(fixture.issuers.at(-1)).toBe(fixture.identity.id)
  })

  test.each([false, true])(
    'error replies do not confirm the document (verified: %s)',
    async (verifyReply) => {
      const fixture = await setup({ verifyReply })
      fixture.serve(fixture.transports)
      await expect(fixture.client.request('fail')).rejects.toThrow('Handler execution failed')
      await expect(fixture.client.request('echo')).resolves.toBe('ok')
      expect(fixture.issuers).toEqual([fixture.identity.longForm, fixture.identity.longForm])
      await expect(fixture.client.request('echo')).resolves.toBe('ok')
      await fixture.client.request('echo')
      expect(fixture.issuers.at(-1)).toBe(fixture.identity.id)
    },
  )

  test.each(['disposed', 'error'])(
    'transport replacement (%s) requires a fresh confirmation from a server with an empty cache',
    async (mode) => {
      const fixture = await setup()
      fixture.serve(fixture.transports)
      await fixture.client.request('echo')
      await fixture.client.request('echo')
      await fixture.client.request('echo')
      expect(fixture.issuers.at(-1)).toBe(fixture.identity.id)
      const replaced = fixture.client.events.once('transportReplaced')
      if (mode === 'disposed') {
        await fixture.transports.dispose()
      } else {
        vi.spyOn(fixture.transports.client, 'read').mockRejectedValueOnce(
          new Error('transport failure'),
        )
        await fixture.client.request('echo')
      }
      await replaced
      await expect(fixture.client.request('echo')).resolves.toBe('ok')
      expect(fixture.issuers.at(-1)).toBe(fixture.identity.longForm)
    },
  )

  test('a stream receive confirms the document before its result', async () => {
    const fixture = await setup()
    fixture.serve(fixture.transports)
    const stream = fixture.client.createStream('watch')
    const reader = stream.readable.getReader()
    expect(await reader.read()).toMatchObject({ value: 'ready' })
    await fixture.client.request('echo')
    await fixture.client.request('echo')
    expect(fixture.issuers.at(-1)).toBe(fixture.identity.id)
    fixture.streamDone.resolve()
    await stream
  })
})

test.each(['event', 'request', 'abort'])(
  'handles transport replacement while signing an outgoing %s',
  async (kind) => {
    const { client, identity, types, issuers, transports, serve, abortWritten } = await setup()
    serve(transports)
    await client.request('echo')
    await client.request('echo')
    const signing = defer<void>()
    const abortSigning = defer<void>()
    const resume = defer<void>()
    const sign = identity.signToken.bind(identity)
    identity.signToken = async (params) => {
      const token = await sign(params)
      if (token.payload.typ === 'abort') abortSigning.resolve()
      else signing.resolve()
      await resume.promise
      return token
    }
    const controller = new AbortController()
    const pending =
      kind === 'event'
        ? client.sendEvent('notify')
        : expect(client.request('echo', { signal: controller.signal })).rejects.toBe(
            kind === 'abort' ? 'Cancelled' : 'TransportDisposed',
          )
    await signing.promise
    if (kind === 'abort') {
      controller.abort('Cancelled')
      await abortSigning.promise
    }
    const replaced = client.events.once('transportReplaced')
    await transports.dispose()
    await replaced
    resume.resolve()
    await pending
    if (kind !== 'event') {
      await abortWritten.promise
      await expect(client.request('echo')).resolves.toBe('ok')
    }
    expect(types.slice(2)).toEqual(kind === 'event' ? ['event'] : ['abort', 'request'])
    expect(issuers.slice(2)).toEqual(types.slice(2).map(() => identity.longForm))
  },
)

test.each([undefined, false])(
  'events and openings after confirmation (embedLongForm: %s)',
  async (embedLongForm) => {
    const { client, identity, transports, issuers } = await setup({ embedLongForm })
    for (let i = 0; i < 3; i++) {
      const call = client.request('echo')
      await transports.server.read()
      await transports.server.write(
        createUnsignedToken({ payload: { typ: 'result', rid: call.id, val: 'ok' } }),
      )
      await call
    }
    await client.sendEvent('notify')
    await transports.server.read()
    client.createStream('watch')
    await transports.server.read()
    const channel = client.createChannel('chat')
    await transports.server.read()
    await channel.send('hello')
    await transports.server.read()
    const opening = embedLongForm === false ? identity.id : identity.longForm
    expect(issuers.slice(-5)).toEqual([identity.id, opening, opening, opening, identity.id])
  },
)

test.each([true, false])(
  'channel sends before a reply (serverID configured: %s)',
  async (configured) => {
    const { client, identity, transports, issuers } = await setup(
      configured ? {} : { serverID: undefined },
    )
    const channel = client.createChannel('chat')
    await transports.server.read()
    await channel.send('hello')
    expect(issuers).toEqual([identity.longForm, configured ? identity.id : identity.longForm])
  },
)

test('a full server ID gives a short audience', async () => {
  const { identity: server } = await setup()
  const { client, transports } = await setup({ serverID: server.longForm })
  await client.sendEvent('notify')
  expect((await transports.server.read()).value?.payload).toMatchObject({ aud: server.id })
})
