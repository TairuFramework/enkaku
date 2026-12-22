import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { Transport } from '@enkaku/transport'
import { isSignedToken, randomIdentity, stringifyToken, verifyToken } from '@kokuin/token'
import { getLogger } from '@sozai/log'
import { expect, test, vi } from 'vitest'

import { createTransportStream } from '../src/index.js'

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

test('message port encodes once and decodes original signed bytes', async () => {
  const { port1, port2 } = new MessageChannel()
  const stream = await createTransportStream(port1)
  const token = await signedMessage()
  const received = new Promise<unknown>((resolve) => {
    port2.onmessage = (event) => resolve(event.data)
  })
  const writer = stream.writable.getWriter()
  try {
    await writer.write(token)
    const wire = await received
    await checkWire(wire)
    port2.postMessage(wire)
    const reader = stream.readable.getReader()
    const { value } = await reader.read()
    if (!isSignedToken(value)) throw new Error('Missing signed message')
    await expect(verifyToken({ token: value, keyPurpose: 'write' })).resolves.toHaveProperty(
      'data',
      token.data,
    )
    reader.releaseLock()
  } finally {
    await writer.close()
    port2.close()
  }
})

test('malformed compact input is reported and the next message is delivered', async () => {
  const report = vi.spyOn(getLogger(['enkaku', 'message']), 'warn').mockImplementation(() => {})
  const { port1, port2 } = new MessageChannel()
  const stream = await createTransportStream(port1)
  const reader = stream.readable.getReader()
  port2.postMessage('a.b.c')
  port2.postMessage({ value: 'next' })
  try {
    expect((await reader.read()).value).toEqual({ value: 'next' })
    expect(report).toHaveBeenCalledExactlyOnceWith('Invalid transport message dropped', {
      cause: expect.any(Error),
    })
  } finally {
    report.mockRestore()
    port1.close()
    port2.close()
  }
})

test('receive path rejects tampered signatures and reports malformed tokens without losing later input', async () => {
  const protocol = {
    echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
  } as const
  type Incoming = AnyClientMessageOf<typeof protocol>
  type Outgoing = AnyServerMessageOf<typeof protocol>
  const { port1, port2 } = new MessageChannel()
  const stream = await createTransportStream<Incoming, Outgoing>(port1)
  const inject = (wire: string) => port2.postMessage(wire)
  const cleanup = () => {
    port1.close()
    port2.close()
  }
  const report = vi.spyOn(getLogger(['enkaku', 'message']), 'warn').mockImplementation(() => {})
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
