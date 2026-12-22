import { Client } from '@enkaku/client'
import { decodeMessage, Transport } from '@enkaku/transport'
import { randomIdentity, stringifyToken } from '@kokuin/token'
import { expect, test } from 'vitest'

import { createTransportStream } from '../src/index.js'

const protocol = {
  echo: { type: 'request', result: { type: 'string' } },
  watch: {
    type: 'stream',
    param: { type: 'null' },
    receive: { type: 'string' },
    result: { type: 'string' },
  },
} as const

for (const format of ['JSON', 'SSE'] as const) {
  test.each(['valid', 'header', 'payload', 'signature', 'malformed', 'non-object'] as const)(
    `${format} receive path verifies %s signed replies in the client`,
    async (kind) => {
      const signer = randomIdentity()
      const bodies: Array<ReadableStreamDefaultController<Uint8Array>> = []
      const stream = createTransportStream<typeof protocol>({
        url: 'http://localhost',
        fetch: async (_url, init) => {
          const request = decodeMessage<{ payload: { rid: string; jti: string; typ: string } }>(
            JSON.parse(String(init?.body)),
          )
          if (format === 'SSE' && request.payload.typ === 'stream') {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  bodies.push(controller)
                },
                cancel() {
                  bodies.length = 0
                },
              }),
              { headers: { 'content-type': 'text/event-stream', 'enkaku-session-id': 'session' } },
            )
          }
          if (request.payload.typ === 'abort') return new Response(null, { status: 204 })
          const token = await signer.signToken({
            payload: {
              typ: 'result',
              rid: request.payload.rid,
              req: request.payload.jti,
              val: 'reply',
            },
          })
          const parts = stringifyToken(token).split('.')
          const encode = (value: unknown) =>
            Buffer.from(JSON.stringify(value)).toString('base64url')
          if (kind === 'header') parts[0] = encode({ ...token.header, kid: '#changed' })
          if (kind === 'payload') parts[1] = encode({ ...token.payload, val: 'tampered' })
          if (kind === 'signature') parts[2] = 'A'.repeat(86)
          if (kind === 'non-object') parts[1] = encode(null)
          const wire = JSON.stringify(kind === 'malformed' ? 'a.b.c' : parts.join('.'))
          if (format === 'JSON')
            return new Response(wire, { headers: { 'content-type': 'application/json' } })
          bodies[0]?.enqueue(new TextEncoder().encode(`data: ${wire}\n\n`))
          return new Response(
            JSON.stringify({ payload: { typ: 'result', rid: 'unrelated', val: 'ignored' } }),
            { headers: { 'content-type': 'application/json' } },
          )
        },
      })
      if (format === 'SSE')
        await stream.send({
          header: { typ: 'JWT', alg: 'none' },
          payload: { typ: 'stream', prc: 'watch', rid: 'session-open', prm: null },
        })
      const client = new Client<typeof protocol>({
        transport: new Transport({ stream }),
        identity: randomIdentity(),
        serverID: signer.id,
        verifyReply: true,
      })
      try {
        const call = client.request('echo')
        if (kind === 'valid') await expect(call).resolves.toBe('reply')
        else if (kind === 'malformed' || kind === 'non-object')
          await expect(call).rejects.toMatchObject({
            message: 'Transport read failed',
            name: 'ConnectionError',
            code: 'EK09',
            reason: 'CONNECTION_LOST',
            cause: {
              message: 'Transport read failed',
              cause: { message: 'Failed to parse response', cause: expect.any(Error) },
            },
          })
        else
          await expect(call).rejects.toMatchObject({
            code: 'EK02',
            reason: 'REPLY_INVALID_SIGNATURE',
          })
        if (kind !== 'valid') expect(client.verifiedServerID).toBeUndefined()
      } finally {
        await client.dispose()
        for (const body of bodies) body.close()
      }
    },
  )
}

test('a JSON string without a message payload rejects the request', async () => {
  const stream = createTransportStream<typeof protocol>({
    url: 'http://localhost',
    fetch: async () => Response.json('abc.def'),
  })
  const client = new Client<typeof protocol>({ transport: new Transport({ stream }) })
  try {
    await expect(client.request('echo')).rejects.toMatchObject({
      message: 'Transport read failed',
      name: 'ConnectionError',
      code: 'EK09',
      reason: 'CONNECTION_LOST',
      cause: {
        message: 'Transport read failed',
        cause: { message: 'Failed to parse response', cause: expect.any(Error) },
      },
    })
  } finally {
    await client.dispose()
  }
})
