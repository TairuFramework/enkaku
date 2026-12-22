import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { Transport } from '@enkaku/transport'
import { isSignedToken, randomIdentity, stringifyToken, verifyToken } from '@kokuin/token'
import { expect, test, vi } from 'vitest'

import { connectSocket, createTransportStream } from '../src/index.js'

async function signedMessage() {
  return await randomIdentity().signToken({
    payload: { typ: 'request', prc: 'echo', rid: 'r', prm: 'x'.repeat(64 * 1024) },
  })
}

async function checkWire(wire: unknown) {
  expect(JSON.stringify(wire).length).toBeLessThan(1.5 * 64 * 1024)
  expect(typeof wire).toBe('string')
  expect(wire).not.toContain('"data":')
  await expect(verifyToken({ token: String(wire), keyPurpose: 'write' })).resolves.toHaveProperty(
    'payload.prm',
    'x'.repeat(64 * 1024),
  )
}

test('socket encodes once and decodes original signed bytes', async () => {
  const server = createServer()
  const path = join(tmpdir(), `enkaku-${crypto.randomUUID()}.sock`)
  server.listen(path)
  await once(server, 'listening')
  const connected = once(server, 'connection')
  const socket = await connectSocket(path)
  const [peer] = await connected
  const stream = await createTransportStream(socket, { maxMessageSize: 2 * 64 * 1024 })
  const token = await signedMessage()
  let output = ''
  const received = new Promise<string>((resolve) => {
    peer.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      if (output.includes('\n')) resolve(output)
    })
  })
  const writer = stream.writable.getWriter()
  try {
    await writer.write(token)
    const line = await received
    await checkWire(JSON.parse(line))
    peer.write(line)
    const reader = stream.readable.getReader()
    const { value } = await reader.read()
    if (!isSignedToken(value)) throw new Error('Missing signed message')
    await expect(verifyToken({ token: value, keyPurpose: 'write' })).resolves.toHaveProperty(
      'data',
      token.data,
    )
    reader.releaseLock()
  } finally {
    socket.destroy()
    peer.destroy()
    server.close()
  }
})

test('receive path rejects tampered signatures and reports malformed tokens without losing later input', async () => {
  const protocol = {
    echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
  } as const
  type Incoming = AnyClientMessageOf<typeof protocol>
  type Outgoing = AnyServerMessageOf<typeof protocol>
  const listener = createServer()
  const path = join(tmpdir(), `enkaku-${crypto.randomUUID()}.sock`)
  listener.listen(path)
  await once(listener, 'listening')
  const connected = once(listener, 'connection')
  const socket = await connectSocket(path)
  const [peer] = await connected
  peer.resume()
  const stream = await createTransportStream<Incoming, Outgoing>(socket)
  const inject = (wire: string) => peer.write(`${JSON.stringify(wire)}\n`)
  const cleanup = () => {
    socket.destroy()
    peer.destroy()
    listener.close()
  }
  const report = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const identity = randomIdentity()
  let handled: (() => void) | undefined
  const delivered = new Promise<void>((resolve) => {
    handled = resolve
  })
  const handler = vi.fn(() => {
    handled?.()
    return 'ok'
  })
  const server = serve<typeof protocol>({
    transport: new Transport({ stream }),
    protocol,
    identity,
    accessRules: { echo: { allow: true } },
    handlers: { echo: handler },
  })
  const token = await randomIdentity().signToken({
    payload: {
      typ: 'request',
      prc: 'echo',
      rid: 'r',
      prm: 'original',
      aud: identity.id,
      exp: Math.floor(Date.now() / 1000) + 60,
    },
  })
  const compact = stringifyToken(token)
  const [header, payload, signature] = compact.split('.')
  const changedHeader = Buffer.from(JSON.stringify({ ...token.header, kid: '#tampered' })).toString(
    'base64url',
  )
  const changedPayload = Buffer.from(
    JSON.stringify({ ...token.payload, prm: 'tampered' }),
  ).toString('base64url')
  try {
    for (const wire of [
      `${changedHeader}.${payload}.${signature}`,
      `${header}.${changedPayload}.${signature}`,
      `${header}.${payload}.${'A'.repeat(86)}`,
    ]) {
      const rejected = server.events.once('handlerError')
      inject(wire)
      expect(await rejected).toMatchObject({
        category: 'auth',
        error: { code: 'EK04', reason: 'ACCESS_DENIED' },
      })
    }
    expect(handler).not.toHaveBeenCalled()
    inject('a.b.c')
    inject(`${header}.${Buffer.from('null').toString('base64url')}.${signature}`)
    inject(compact)
    await delivered
    expect(report).toHaveBeenCalledTimes(2)
    expect(handler).toHaveBeenCalledOnce()
  } finally {
    await server.dispose()
    cleanup()
    report.mockRestore()
  }
})
