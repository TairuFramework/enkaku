import type { AnyClientMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { describe, expect, test, vi } from 'vitest'

import { createTransportStream } from '../src/index.js'

const protocol = {
  'test/request': { type: 'request', result: { type: 'string' } },
  'test/event': { type: 'event' },
  'test/stream': { type: 'stream', receive: { type: 'string' } },
  'test/channel': {
    type: 'channel',
    send: { type: 'string' },
    receive: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

function message(payload: Record<string, unknown>): AnyClientMessageOf<Protocol> {
  return { payload } as unknown as AnyClientMessageOf<Protocol>
}

const request = message({ typ: 'request', prc: 'test/request', rid: 'request' })
const barrier = message({ typ: 'request', prc: 'test/request', rid: 'barrier' })
const reply = { payload: { typ: 'result', rid: 'barrier', val: 'ok' } }

describe('http-fetch no-content responses', () => {
  test('synthesises request failure for 204', async () => {
    const stream = createTransportStream<Protocol>({
      url: 'http://localhost/',
      fetch: async () => new Response(null, { status: 204 }),
    })
    const reader = stream.readable.getReader()
    let received: unknown

    try {
      await stream.send(request)
      const read = reader.read().then((result) => {
        received = result
      })

      await vi.waitFor(
        () => {
          expect(received).toMatchObject({
            done: false,
            value: {
              payload: {
                typ: 'error',
                rid: 'request',
                code: 'EK_HTTP_REQUEST_FAILED',
                data: { status: 204 },
              },
            },
          })
        },
        { timeout: 500 },
      )
      await read
    } finally {
      await reader.cancel()
      await stream.writable.getWriter().close()
    }
  })

  describe('regression guards', () => {
    test.each([
      message({ typ: 'event', prc: 'test/event' }),
      message({ typ: 'abort', rid: 'session' }),
      message({ typ: 'send', prc: 'test/channel', rid: 'session', val: 'hello' }),
      message({ typ: 'stream', prc: 'test/stream', rid: 'stream' }),
      message({ typ: 'channel', prc: 'test/channel', rid: 'channel' }),
    ])('preserves non-request 204 acknowledgements: $payload.typ', async (acknowledgement) => {
      let bodyController!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller
        },
      })
      let calls = 0
      const stream = createTransportStream<Protocol>({
        url: 'http://localhost/',
        fetch: async (_url, init) => {
          calls++

          if (calls === 1) {
            return new Response(body, {
              headers: {
                'content-type': 'text/event-stream',
                'enkaku-session-id': 'session-1',
              },
            })
          }

          if (calls === 2) {
            if (
              acknowledgement.payload.typ === 'stream' ||
              acknowledgement.payload.typ === 'channel'
            ) {
              expect(init?.headers).toMatchObject({ 'enkaku-session-id': 'session-1' })
            }

            return new Response(null, { status: 204 })
          }

          return Response.json(reply)
        },
      })
      const reader = stream.readable.getReader()

      try {
        await stream.send(message({ typ: 'channel', prc: 'test/channel', rid: 'session' }))
        await stream.send(acknowledgement)
        await stream.send(barrier)
        expect(await reader.read()).toEqual({ done: false, value: reply })
        expect(calls).toBe(3)
      } finally {
        await reader.cancel()
        await stream.writable.getWriter().close()
        bodyController.close()
      }
    })

    test('retains non-success synthetic failures', async () => {
      let calls = 0
      const stream = createTransportStream<Protocol>({
        url: 'http://localhost/',
        fetch: async () => {
          calls++

          return calls === 1
            ? new Response(null, { status: 503, statusText: 'Service Unavailable' })
            : Response.json(reply)
        },
      })
      const reader = stream.readable.getReader()

      try {
        await stream.send(request)
        await stream.send(barrier)
        expect(await reader.read()).toEqual({
          done: false,
          value: {
            payload: {
              typ: 'error',
              rid: 'request',
              code: 'EK_HTTP_REQUEST_FAILED',
              msg: 'Transport request failed with status 503 (Service Unavailable)',
              data: { status: 503 },
            },
          },
        })
        expect(await reader.read()).toEqual({ done: false, value: reply })
      } finally {
        await reader.cancel()
        await stream.writable.getWriter().close()
      }
    })
  })
})
