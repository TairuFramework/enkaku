import { Buffer } from 'node:buffer'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, type Identity, randomIdentity } from '@kokuin/token'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, onTestFinished, test } from 'vitest'

import { Client, type ClientParams } from '../src/client.js'

const protocol = {
  selected: { type: 'request', result: { type: 'string' } },
  plain: { type: 'request', result: { type: 'string' } },
  watch: { type: 'stream', receive: { type: 'string' }, result: { type: 'string' } },
  chat: {
    type: 'channel',
    receive: { type: 'string' },
    send: { type: 'string' },
    result: { type: 'string' },
  },
} as const

type Protocol = typeof protocol

type SetupParams = Partial<ClientParams<Protocol>>

function setup(params: SetupParams = {}) {
  const server = randomIdentity()
  const identity = randomIdentity()
  const issuedIDs: Array<string> = []
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const writes: Array<AnyClientMessageOf<Protocol>> = []
  const write = transports.client.write.bind(transports.client)
  transports.client.write = async (message) => {
    writes.push(message)
    await write(message)
  }
  onTestFinished(() => transports.dispose())
  const client = new Client<Protocol>({
    transport: transports.client,
    identity,
    serverID: server.id,
    runtime: createRuntime({
      getRandomID: () => {
        const id = `runtime-${issuedIDs.length}`
        issuedIDs.push(id)
        return id
      },
    }),
    now: () => 1_700_000_000_000,
    verifyReply: (procedure: string) => procedure === 'selected',
    ...params,
  })
  onTestFinished(() => client.dispose())
  async function read() {
    const next = await transports.server.read()
    if (next.value == null) throw new Error('Missing outgoing message')
    return next.value
  }
  async function reply(message: AnyClientMessageOf<Protocol>, value = 'ok') {
    if (!('rid' in message.payload)) throw new Error('Missing request ID')
    const requestJTI = 'jti' in message.payload ? message.payload.jti : undefined
    await transports.server.write(
      await server.signToken({
        payload: {
          typ: 'result',
          rid: message.payload.rid,
          req: typeof requestJTI === 'string' ? requestJTI : undefined,
          iss: server.id,
          val: value,
          iat: Math.floor(Date.now() / 1000),
        },
      }),
    )
  }
  return { client, read, reply, writes, issuedIDs, identity, server, transports }
}

describe('reply selection', () => {
  test('requires configured server and signing identity for verification', () => {
    const identity = randomIdentity()
    for (const verifyReply of [true, () => false]) {
      for (const params of [
        { serverID: undefined },
        { identity: undefined },
        { identity: { id: identity.id } },
        { identity: Promise.resolve(identity) },
      ]) {
        expect(() => setup({ verifyReply, ...params })).toThrow()
      }
    }
  })

  test('uses independent 128-bit request challenges', async () => {
    const fixture = setup()
    const challenges: Array<unknown> = []
    for (let index = 0; index < 2; index++) {
      const call = fixture.client.request('selected')
      void call.catch(() => {})
      const message = await fixture.read()
      const challenge = 'jti' in message.payload ? message.payload.jti : undefined
      expect(challenge).toMatch(/^[A-Za-z0-9_-]{22}$/)
      expect(Buffer.from(String(challenge), 'base64url')).toHaveLength(16)
      expect(fixture.issuedIDs).not.toContain(challenge)
      expect(message.payload.rid).not.toBe(challenge)
      challenges.push(challenge)
      await fixture.reply(message)
      await expect(call).resolves.toBe('ok')
    }
    expect(challenges[0]).not.toBe(challenges[1])
  })

  test.each(['selected', 'plain'] as const)(
    'rejects concurrent mixed-verification IDs in either order: %s first',
    async (first) => {
      const fixture = setup()
      const call = fixture.client.request(first, { id: 'shared' })
      void call.catch(() => {})
      const original = await fixture.read()
      const before = [...fixture.writes]
      expect(() => {
        return fixture.client.request(first === 'selected' ? 'plain' : 'selected', { id: 'shared' })
      }).toThrow()
      expect(fixture.writes).toEqual(before)
      await fixture.reply(original)
      await expect(call).resolves.toBe('ok')
    },
  )

  test.each(['stream', 'channel'] as const)(
    'rejects stream and channel collisions with selected requests: %s',
    async (kind) => {
      const fixture = setup()
      const call = fixture.client.request('selected', { id: 'shared' })
      void call.catch(() => {})
      const original = await fixture.read()
      expect(() => {
        return kind === 'stream'
          ? fixture.client.createStream('watch', { id: 'shared' })
          : fixture.client.createChannel('chat', { id: 'shared' })
      }).toThrow()
      expect(fixture.writes).toEqual([original])
      await fixture.reply(original)
      await expect(call).resolves.toBe('ok')
    },
  )

  test.each(['stream', 'channel'] as const)(
    'rejects selected requests colliding with streams or channels: %s',
    async (kind) => {
      const fixture = setup()
      const call =
        kind === 'stream'
          ? fixture.client.createStream('watch', { id: 'shared' })
          : fixture.client.createChannel('chat', { id: 'shared' })
      void call.catch(() => {})
      const original = await fixture.read()
      expect(() => fixture.client.request('selected', { id: 'shared' })).toThrow()
      expect(fixture.writes).toEqual([original])
      const received = call.readable.getReader().read()
      await fixture.transports.server.write(
        createUnsignedToken({ payload: { typ: 'receive', rid: 'shared', val: 'still owned' } }),
      )
      await expect(received).resolves.toMatchObject({ value: 'still owned', done: false })
      await fixture.reply(original)
      await expect(call).resolves.toBe('ok')
    },
  )

  test('regression guard: allows sequential reuse of selected IDs', async () => {
    const fixture = setup()
    for (let index = 0; index < 2; index++) {
      const call = fixture.client.request('selected', { id: 'reusable' })
      void call.catch(() => {})
      const message = await fixture.read()
      await fixture.reply(message, String(index))
      await expect(call).resolves.toBe(String(index))
    }
  })

  test.each(['stream', 'channel'] as const)(
    'refuses selected streams and channels before writes: %s',
    async (kind) => {
      for (const verifyReply of [true, () => true]) {
        const fixture = setup({ verifyReply })
        expect(() => {
          return kind === 'stream'
            ? fixture.client.createStream('watch')
            : fixture.client.createChannel('chat')
        }).toThrow()
        expect(fixture.writes).toEqual([])
      }
      const fixture = setup({ verifyReply: () => false })
      const call =
        kind === 'stream'
          ? fixture.client.createStream('watch')
          : fixture.client.createChannel('chat')
      void call.catch(() => {})
      const message = await fixture.read()
      await fixture.reply(message)
      await expect(call).resolves.toBe('ok')
    },
  )
})

describe('reply selection regression guards', () => {
  test.each([undefined, false])(
    'preserves promised identities when verification is disabled: %s',
    async (verifyReply) => {
      const identity = randomIdentity()
      const fixture = setup({ verifyReply, identity: Promise.resolve(identity) })
      const call = fixture.client.request('plain')
      void call.catch(() => {})
      const message = await fixture.read()
      expect('iss' in message.payload ? message.payload.iss : undefined).toBe(identity.id)
      expect(message).toHaveProperty('signature')
      await fixture.reply(message)
      await expect(call).resolves.toBe('ok')
    },
  )

  test('preserves unselected collisions', async () => {
    const fixture = setup({ abortCleanupTimeout: 0 })
    const first = fixture.client.request('plain', { id: 'shared' })
    void first.catch(() => {})
    await fixture.read()
    const second = fixture.client.request('plain', { id: 'shared' })
    const message = await fixture.read()
    expect(fixture.writes).toHaveLength(2)
    await fixture.reply(message)
    await expect(second).resolves.toBe('ok')
    first.abort('cleanup')
    await expect(first).rejects.toBe('cleanup')
  })

  test('leaves unselected token creation unchanged', async () => {
    for (const identity of [randomIdentity(), undefined] satisfies Array<Identity | undefined>) {
      const fixture = setup({ verifyReply: false, identity })
      const call = fixture.client.request('plain', { id: 'plain-id' })
      void call.catch(() => {})
      const message = await fixture.read()
      if (identity == null) {
        expect(message).toEqual(
          createUnsignedToken({ payload: { typ: 'request', prc: 'plain', rid: 'plain-id' } }),
        )
      } else {
        expect(message.payload).toEqual({
          typ: 'request',
          prc: 'plain',
          rid: 'plain-id',
          aud: fixture.server.id,
          iss: identity.id,
          iat: 1_700_000_000,
          jti: fixture.issuedIDs[1],
        })
      }
      await fixture.reply(message)
      await expect(call).resolves.toBe('ok')
    }
  })
})
