import { serve } from '@enkaku/server'
import { randomIdentity, stringifyToken, verifyToken } from '@kokuin/token'
import { expect, test } from 'vitest'

import { createServerBridge, ServerTransport } from '../src/index.js'

const protocol = {
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
} as const

test('HTTP server accepts compact signed requests and rejects payload and signature tampering', async () => {
  const identity = randomIdentity()
  const transport = new ServerTransport<typeof protocol>({ maxRequestBodySize: 2 * 64 * 1024 })
  const server = serve<typeof protocol>({
    transport,
    identity,
    signReply: true,
    protocol,
    accessRules: { echo: { allow: true } },
    handlers: { echo: ({ param }) => param },
  })
  const signer = randomIdentity()
  const token = await signer.signToken({
    payload: {
      typ: 'request',
      prc: 'echo',
      rid: 'r',
      jti: 'request-r',
      aud: identity.id,
      exp: Math.floor(Date.now() / 1000) + 60,
      prm: 'x'.repeat(64 * 1024),
    },
  })
  const compact = stringifyToken(token)
  async function request(value: string) {
    const response = await transport.fetch(
      new Request('http://localhost', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value),
      }),
    )
    return await response.json()
  }
  try {
    const result = await request(compact)
    expect(JSON.stringify(result).length).toBeLessThan(JSON.stringify(token.payload).length * 1.5)
    expect(typeof result).toBe('string')
    const reply = await verifyToken({ token: result, keyPurpose: 'write' })
    expect(reply.payload.val).toBe(token.payload.prm)
    const parts = compact.split('.')
    parts[1] = Buffer.from(JSON.stringify({ ...token.payload, prm: 'tampered' })).toString(
      'base64url',
    )
    const payloadReply = await request(parts.join('.'))
    expect(
      (await verifyToken({ token: payloadReply, keyPurpose: 'write', allowUnsigned: true }))
        .payload,
    ).toMatchObject({ typ: 'error', code: 'EK04', data: { reason: 'ACCESS_DENIED' } })
    const header = Buffer.from(JSON.stringify({ ...token.header, kid: '#tampered' })).toString(
      'base64url',
    )
    const headerReply = await request(`${header}.${compact.split('.')[1]}.${token.signature}`)
    expect(
      (await verifyToken({ token: headerReply, keyPurpose: 'write', allowUnsigned: true })).payload,
    ).toMatchObject({ typ: 'error', code: 'EK04', data: { reason: 'ACCESS_DENIED' } })
    for (const malformed of [
      'a.b.c',
      `${header}.${Buffer.from('null').toString('base64url')}.${token.signature}`,
    ]) {
      const response = await transport.fetch(
        new Request('http://localhost', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(malformed),
        }),
      )
      expect(response.status).toBe(400)
    }
    const signatureReply = await request(`${token.data}.${'A'.repeat(86)}`)
    expect(
      (await verifyToken({ token: signatureReply, keyPurpose: 'write', allowUnsigned: true }))
        .payload,
    ).toMatchObject({ typ: 'error', code: 'EK04', data: { reason: 'ACCESS_DENIED' } })
  } finally {
    await server.dispose()
  }
})

test('HTTP SSE carries signed frames once and preserves their exact bytes', async () => {
  const bridge = createServerBridge()
  const reader = bridge.stream.readable.getReader()
  const writer = bridge.stream.writable.getWriter()
  const request = bridge.handleRequest(
    new Request('http://localhost', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        header: { typ: 'JWT', alg: 'none' },
        payload: { typ: 'stream', prc: 'echo', rid: 'r' },
      }),
    }),
  )
  await reader.read()
  const response = await request
  const body = response.body?.getReader()
  if (body == null) throw new Error('Missing SSE body')
  const token = await randomIdentity().signToken({
    payload: { typ: 'receive' as const, rid: 'r', val: 'x'.repeat(64 * 1024) },
  })
  try {
    await writer.write(token)
    let frame = ''
    while (!frame.includes('data:') || !frame.includes('\n\n', frame.indexOf('data:'))) {
      const chunk = await body.read()
      if (chunk.done) throw new Error('Missing SSE frame')
      frame += new TextDecoder().decode(chunk.value)
    }
    const data = frame
      .split('\n')
      .find((line) => line.startsWith('data: '))
      ?.slice(6)
    if (data == null) throw new Error('Missing SSE data')
    expect(data.length).toBeLessThan(JSON.stringify(token.payload).length * 1.5)
    expect(typeof JSON.parse(data)).toBe('string')
    await expect(
      verifyToken({ token: JSON.parse(data), keyPurpose: 'write' }),
    ).resolves.toHaveProperty('data', token.data)
  } finally {
    bridge.dispose()
    await body.cancel()
    reader.releaseLock()
    writer.releaseLock()
  }
})
