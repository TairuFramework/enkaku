import type { AnyClientMessageOf } from '@enkaku/protocol'
import { expect, test, vi } from 'vitest'

import { createTransportStream, ResponseError } from '../src/index.js'

type Protocol = { ping: { type: 'request' } }
const request = {
  payload: { typ: 'request', prc: 'ping', rid: 'r' },
} as AnyClientMessageOf<Protocol>

async function errorPayloadFor(status: number) {
  const stream = createTransportStream<Protocol>({
    url: 'http://localhost',
    fetch: async () => new Response(null, { status }),
  })
  const reader = stream.readable.getReader()
  try {
    await stream.send(request)
    return (await reader.read()).value?.payload
  } finally {
    await reader.cancel()
    await stream.writable.close()
  }
}

test.each([
  [204, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [400, 'EK02', 'HTTP_INVALID'],
  [401, 'EK03', 'HTTP_UNAUTHENTICATED'],
  [403, 'EK04', 'HTTP_DENIED'],
  [404, 'EK05', 'HTTP_NOT_FOUND'],
  [408, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [409, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [499, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
  [429, 'EK07', 'HTTP_LIMITED'],
  [503, 'EK09', 'HTTP_OUTCOME_UNKNOWN'],
])('status %i is %s', async (status, code, reason) => {
  expect(await errorPayloadFor(status)).toMatchObject({ code, data: { reason, status } })
})

test('a failed retry keeps the original reset', async () => {
  const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET', syscall: 'read' } })
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(reset)
    .mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED', syscall: 'connect' } }),
    )
  const stream = createTransportStream<Protocol>({ url: 'http://localhost', fetch })
  try {
    const error = await stream.send(request).catch((error) => error)
    expect(error.cause).toBe(reset)
  } finally {
    await stream.writable.close()
  }
})

test('ResponseError identifies itself by name', () => {
  expect(new ResponseError(new Response(null, { status: 401 })).name).toBe('ResponseError')
})
