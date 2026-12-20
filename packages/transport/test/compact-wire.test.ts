import {
  createUnsignedToken,
  isSignedToken,
  randomIdentity,
  stringifyToken,
  verifyToken,
} from '@kokuin/token'
import { expect, test, vi } from 'vitest'

import { decodeMessage, encodeMessage, parseMessage } from '../src/index.js'

test('preserves unsigned objects and ordinary generic transport messages', () => {
  for (const value of [
    createUnsignedToken({ payload: { typ: 'event', data: 'unsigned' } }),
    { value: 1 },
    'hello',
    7,
    null,
  ]) {
    expect(encodeMessage(value)).toBe(value)
    expect(decodeMessage(value)).toBe(value)
  }
})

test('custom JSON-line decoders validate the restored signed message', async () => {
  const token = await randomIdentity().signToken({ payload: { typ: 'request', prc: 'echo' } })
  const decode = vi.fn((text: string): unknown => JSON.parse(text))
  expect(parseMessage(JSON.stringify(stringifyToken(token)), decode)).toEqual(token)
  const ordinary = '{ "value": 1 }'
  expect(parseMessage(ordinary, decode)).toEqual({ value: 1 })
  expect(decode).toHaveBeenLastCalledWith(ordinary)
  expect(() => parseMessage('invalid JSON', decode)).toThrow()
})

test('rejects malformed compact tokens and non-object payloads', () => {
  expect(() => decodeMessage('a.b.c')).toThrow()
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'EdDSA' })).toString('base64url')
  for (const payload of [null, [], 'text', 4]) {
    const part = Buffer.from(JSON.stringify(payload)).toString('base64url')
    expect(() => decodeMessage(`${header}.${part}.AAAA`)).toThrow()
  }
})

test('decoding preserves header tampering for signature verification to reject', async () => {
  const token = await randomIdentity().signToken({ payload: { typ: 'request', prc: 'echo' } })
  const parts = stringifyToken(token).split('.')
  parts[0] = Buffer.from(JSON.stringify({ ...token.header, kid: '#changed' })).toString('base64url')
  const decoded = decodeMessage(parts.join('.'))
  if (!isSignedToken(decoded)) throw new Error('Missing signed token')
  await expect(verifyToken({ token: decoded, keyPurpose: 'write' })).rejects.toThrow()
})
