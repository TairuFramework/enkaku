import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity, type SigningIdentity, type Token, verifyToken } from '@kokuin/token'
import { expect, test } from 'vitest'

import { Client } from '../src/index.js'

const protocol = {
  notice: {
    type: 'event',
    data: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  },
} as const
type Protocol = typeof protocol

test.each([undefined, false, true])(
  'preserves signer output with omission %s',
  async (omitSignedData) => {
    const signed: Array<Token> = []
    const signer = randomIdentity()
    const identity: SigningIdentity = {
      ...signer,
      signToken: async (params) => {
        const token = Object.freeze(await signer.signToken(params))
        signed.push(token)
        return token
      },
    }
    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const client = new Client<Protocol>({
      transport: transports.client,
      identity: Promise.resolve(identity),
      omitSignedData,
    })
    try {
      await client.sendEvent('notice', { data: { value: 'event' } })
      const { value } = await transports.server.read()
      expect(signed).toHaveLength(1)
      expect(signed[0]).toHaveProperty('data', expect.any(String))
      if (omitSignedData) {
        expect(value).not.toHaveProperty('data')
        expect({ ...value, data: signed[0]?.data }).toEqual(signed[0])
      } else {
        expect(value).toBe(signed[0])
        expect(JSON.stringify(value)).toBe(JSON.stringify(signed[0]))
      }
      if (value == null) throw new Error('Missing event')
      await expect(verifyToken({ keyPurpose: 'write', token: value })).resolves.toHaveProperty(
        'signature',
      )
    } finally {
      await client.dispose()
      await transports.dispose()
    }
  },
)

test('preserves unsigned messages with omission enabled', async () => {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const client = new Client<Protocol>({ transport: transports.client, omitSignedData: true })
  try {
    await client.sendEvent('notice', { data: { value: 'event' } })
    const { value } = await transports.server.read()
    expect(value).toEqual({
      header: { typ: 'JWT', alg: 'none' },
      payload: { typ: 'event', prc: 'notice', data: { value: 'event' } },
    })
  } finally {
    await client.dispose()
    await transports.dispose()
  }
})
