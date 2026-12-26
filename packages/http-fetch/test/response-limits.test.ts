import { createServer } from 'node:http'
import type { AnyClientMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  ClientTransport,
  createTransportStream,
  ResponseDecodingError,
  ResponseLimitError,
  type TransportStreamParams,
  UnreadableResponseError,
} from '../src/index.js'
import { createEventDecoder } from '../src/response.js'

const protocol = {
  request: { type: 'request', result: { type: 'string' } },
  stream: { type: 'stream', receive: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol
const encoder = new TextEncoder()
const reply = { payload: { typ: 'result', rid: 'r', val: 'é😀' } }
const json = JSON.stringify(reply)
const event = `data: ${json}\n\n`

function message(typ: 'request' | 'stream'): AnyClientMessageOf<Protocol> {
  return { payload: { typ, prc: typ, rid: 'r' } } as AnyClientMessageOf<Protocol>
}

function bodyFrom(chunks: Array<Uint8Array>, close = false) {
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks.shift()
        if (chunk != null) controller.enqueue(chunk)
        else if (close) controller.close()
      },
      cancel,
    },
    { highWaterMark: 0 },
  )
  return { body, cancel }
}

function open(response: Response, params: Partial<TransportStreamParams> = {}) {
  const stream = createTransportStream<Protocol>({
    url: 'https://rpc.example/',
    fetch: async () => response,
    ...params,
  })
  const reader = stream.readable.getReader()
  void reader.closed.catch(() => {})
  return {
    stream,
    reader,
    async close() {
      await stream.writable.close()
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    },
  }
}

function sse(body: ReadableStream<Uint8Array>) {
  return new Response(body, { headers: { 'enkaku-session-id': 'session' } })
}

function failure(reason: string, data: Record<string, unknown>) {
  return {
    done: false,
    value: { payload: { typ: 'error', rid: 'r', code: 'EK09', data: { reason, ...data } } },
  }
}

function tooLarge(maxBytes: number) {
  return failure('HTTP_RESPONSE_TOO_LARGE', { status: 200, maxBytes })
}

afterEach(() => vi.restoreAllMocks())

describe('JSON response limits', () => {
  test.each([false, true])('rejects oversize JSON with content-length=%s', async (length) => {
    const { body, cancel } = bodyFrom([encoder.encode(json)], true)
    const response = new Response(body, {
      headers: length ? { 'content-length': String(encoder.encode(json).byteLength) } : {},
    })
    const context = open(response, { maxResponseBytes: 16 })
    const parse = vi.spyOn(JSON, 'parse')
    try {
      await context.stream.send(message('request'))
      expect(await context.reader.read()).toMatchObject(tooLarge(16))
      expect(cancel).toHaveBeenCalledOnce()
      expect(parse).not.toHaveBeenCalledWith(json)
    } finally {
      await context.close()
    }
  })

  test('rejects content-length before pulling and without awaiting cancellation', async () => {
    const pull = vi.fn()
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    const context = open(new Response(body, { headers: { 'content-length': '100' } }), {
      maxResponseBytes: 16,
    })
    try {
      await context.stream.send(message('request'))
      expect(await context.reader.read()).toMatchObject(tooLarge(16))
      expect(pull).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      await context.close()
    }
  })

  test('counts JSON bytes across chunks despite a small content-length', async () => {
    const { body, cancel } = bodyFrom(
      Array.from(encoder.encode(json), (byte) => Uint8Array.of(byte)),
    )
    const context = open(new Response(body, { headers: { 'content-length': '1' } }), {
      maxResponseBytes: 16,
    })
    try {
      await context.stream.send(message('request'))
      expect(await context.reader.read()).toMatchObject(tooLarge(16))
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      await context.close()
    }
  })

  test('rejects streamed JSON without awaiting cancellation and releases the reader', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(encoder.encode(json))
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    const context = open(new Response(body), { maxResponseBytes: 16 })
    try {
      const read = expect(context.reader.read()).resolves.toMatchObject(tooLarge(16))
      await context.stream.send(message('request'))
      await read
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
    } finally {
      await context.close()
    }
  })

  test.each([Uint8Array.of(0xc3, 0x22), Uint8Array.of(0xc3)])(
    'rejects malformed or truncated JSON UTF-8 %j',
    async (invalid) => {
      const { body } = bodyFrom([encoder.encode('"'), invalid], true)
      const context = open(new Response(body))
      try {
        await context.stream.send(message('request'))
        expect(await context.reader.read()).toMatchObject(
          failure('HTTP_RESPONSE_UNREADABLE', { status: 200 }),
        )
      } finally {
        await context.close()
      }
    },
  )

  test('accepts exact JSON byte limit, split UTF-8 and BOM', async () => {
    const bytes = encoder.encode(`\uFEFF${json}`)
    const { body } = bodyFrom(
      Array.from(bytes, (byte) => Uint8Array.of(byte)),
      true,
    )
    const context = open(new Response(body), { maxResponseBytes: bytes.byteLength })
    try {
      await context.stream.send(message('request'))
      expect(await context.reader.read()).toEqual({ done: false, value: reply })
    } finally {
      await context.close()
    }
  })
})

describe('SSE event limits', () => {
  test('limit failure resets the SSE session through disconnect handling', async () => {
    const first = bodyFrom([encoder.encode(`data: ${'x'.repeat(20)}`)])
    const second = bodyFrom([])
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(sse(first.body))
      .mockResolvedValueOnce(sse(second.body))
    const context = open(sse(new ReadableStream()), { fetch, maxEventBytes: 16 })
    try {
      await context.stream.send(message('stream'))
      await expect(context.reader.read()).rejects.toMatchObject({
        name: 'ResponseLimitError',
        kind: 'event',
        maxBytes: 16,
      })
      await context.stream.send(message('stream'))
      expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('accept'))).toEqual([
        'text/event-stream',
        'text/event-stream',
      ])
      expect(first.cancel).toHaveBeenCalledOnce()
    } finally {
      await context.close()
    }
  })

  test.each([
    ['unterminated line', [encoder.encode('data: '), encoder.encode('x'.repeat(20))]],
    [
      'multiple data lines',
      [encoder.encode('data: [\n'), encoder.encode('data: 1,\n'), encoder.encode('data: 2]\n\n')],
    ],
    ['comments', [encoder.encode(':123456789\n'), encoder.encode(':123456789\n')]],
    ['multibyte', [encoder.encode('data: "'), encoder.encode('😀'.repeat(3))]],
    ['complete event', [encoder.encode(event)]],
  ] as const)('rejects oversize %s across chunks', async (_name, chunks) => {
    const { body, cancel } = bodyFrom([...chunks])
    const context = open(sse(body), { maxEventBytes: 16 })
    const parse = vi.spyOn(JSON, 'parse')
    try {
      await context.stream.send(message('stream'))
      await expect(context.reader.read()).rejects.toBeInstanceOf(ResponseLimitError)
      expect(cancel).toHaveBeenCalledOnce()
      expect(parse).not.toHaveBeenCalledWith(json)
    } finally {
      await context.close()
    }
  })

  test.each([false, true])('rejects raw 0xC3 then LF with split=%s', async (split) => {
    const invalid = split ? [Uint8Array.of(0xc3), Uint8Array.of(10)] : [Uint8Array.of(0xc3, 10)]
    const { body, cancel } = bodyFrom([encoder.encode('data: [\n'), ...invalid])
    const context = open(sse(body))
    try {
      await context.stream.send(message('stream'))
      await expect(context.reader.read()).rejects.toBeInstanceOf(ResponseDecodingError)
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      await context.close()
    }
  })

  test('flushes the fatal decoder at EOF', async () => {
    const { body } = bodyFrom([Uint8Array.of(0xc3)], true)
    const context = open(sse(body))
    try {
      await context.stream.send(message('stream'))
      await expect(context.reader.read()).rejects.toBeInstanceOf(ResponseDecodingError)
    } finally {
      await context.close()
    }
  })

  test.each(['\n', '\r\n', '\r'])('resets per event for %j including split CR', async (ending) => {
    const frame = `data: ${json}${ending}${ending}`
    const bytes = encoder.encode(`\uFEFF${frame}${frame}`)
    const { body } = bodyFrom(
      Array.from(bytes, (byte) => Uint8Array.of(byte)),
      true,
    )
    const context = open(sse(body), { maxEventBytes: encoder.encode(`\uFEFF${frame}`).byteLength })
    try {
      const first = expect(context.reader.read()).resolves.toEqual({ done: false, value: reply })
      const second = expect(context.reader.read()).resolves.toEqual({ done: false, value: reply })
      await context.stream.send(message('stream'))
      await first
      await second
    } finally {
      await context.close()
    }
  })

  test('does not reset on the LF half of a split CRLF', async () => {
    const { body } = bodyFrom([
      encoder.encode('data: [\r'),
      encoder.encode('\ndata: 1,\r'),
      encoder.encode('\ndata: 2]\r\n\r\n'),
    ])
    const context = open(sse(body), { maxEventBytes: 24 })
    try {
      await context.stream.send(message('stream'))
      await expect(context.reader.read()).rejects.toBeInstanceOf(ResponseLimitError)
    } finally {
      await context.close()
    }
  })

  test.each([false, true])(
    'rejects a complete oversized CRLF event before fulfilling a pending read with split=%s',
    async (split) => {
      const chunks = split ? ['data: 1\r\n\r', '\n'] : ['data: 1\r\n\r\n']
      const { body, cancel } = bodyFrom(chunks.map((chunk) => encoder.encode(chunk)))
      const context = open(sse(body), { maxEventBytes: 10 })
      const parse = vi.spyOn(JSON, 'parse')
      try {
        const read = expect(context.reader.read()).rejects.toMatchObject({
          name: 'ResponseLimitError',
          kind: 'event',
          maxBytes: 10,
        })
        await context.stream.send(message('stream'))
        await read
        expect(cancel).toHaveBeenCalledOnce()
        expect(parse).not.toHaveBeenCalledWith('1')
      } finally {
        await context.close()
      }
    },
  )

  test.each([false, true])('decodes every CRLF byte exactly once with split=%s', (split) => {
    const chunks = split ? ['data: 1\r', '\n\r', '\n'] : ['data: 1\r\n\r\n']
    const decoded: Array<string> = []
    const decoder = createEventDecoder(11, (text) => decoded.push(text))
    for (const chunk of chunks) decoder.feed(encoder.encode(chunk))
    decoder.finish()
    expect(decoded.join('')).toBe('data: 1\r\n\r\n')
  })

  test('accepts many events in a single chunk larger than the per-event cap', async () => {
    const { body } = bodyFrom([encoder.encode(event.repeat(3))])
    const context = open(sse(body), { maxEventBytes: encoder.encode(event).byteLength })
    try {
      await context.stream.send(message('stream'))
      for (let index = 0; index < 3; index++) {
        expect(await context.reader.read()).toEqual({ done: false, value: reply })
      }
    } finally {
      await context.close()
    }
  })
})

describe('response policy', () => {
  test.each([undefined, 'follow'] as const)(
    'applies redirect %s with a real HTTP server',
    async (redirect) => {
      let targetRequests = 0
      const server = createServer((request, response) => {
        request.resume()
        request.on('end', () => {
          if (request.url === '/rpc') response.writeHead(307, { location: '/target' }).end()
          else {
            targetRequests++
            response.end(json)
          }
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (address == null || typeof address === 'string') throw new Error('Missing server port')
      const transport = new ClientTransport<Protocol>({
        url: `http://127.0.0.1:${address.port}/rpc`,
        redirect,
      })
      try {
        if (redirect === 'follow') {
          await transport.write(message('request'))
          expect(await transport.read()).toEqual({ done: false, value: reply })
          expect(targetRequests).toBe(1)
        } else {
          await expect(transport.write(message('request'))).rejects.toThrow(
            'Transport write failed',
          )
          await expect(transport.read()).rejects.toThrow('Transport write failed')
          expect(targetRequests).toBe(0)
        }
      } finally {
        await transport.dispose()
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error == null ? resolve() : reject(error)))
        })
      }
    },
  )

  test('redirect policy also applies to SSE opens and session POSTs', async () => {
    const { body } = bodyFrom([])
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(sse(body))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const context = open(sse(new ReadableStream()), { fetch, redirect: 'manual' })
    try {
      await context.stream.send(message('stream'))
      await context.stream.send(message('stream'))
      expect(fetch.mock.calls.map(([, init]) => init?.redirect)).toEqual(['manual', 'manual'])
    } finally {
      await context.close()
    }
  })

  test.each([undefined, 'follow', 'manual', 'error'] as const)(
    'sets redirect policy %s on every request',
    async (redirect) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
      const transport = new ClientTransport<Protocol>({
        url: 'https://rpc.example/',
        fetch,
        redirect,
      })
      try {
        await transport.write(message('request'))
        expect(fetch.mock.calls[0]?.[1]?.redirect).toBe(redirect ?? 'error')
      } finally {
        await transport.dispose()
      }
    },
  )

  test.each(['opaque', 'opaqueredirect', 'error', 'status-zero'] as const)(
    'rejects unreadable %s before decoding JSON or SSE',
    async (kind) => {
      for (const typ of ['request', 'stream'] as const) {
        const cancel = vi.fn(() => new Promise<void>(() => {}))
        const pull = vi.fn()
        const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
        const response = kind === 'status-zero' ? Response.error() : new Response(body)
        vi.spyOn(response, 'type', 'get').mockReturnValue(kind === 'status-zero' ? 'default' : kind)
        const jsonRead = vi.spyOn(response, 'json')
        const getReader = response.body == null ? undefined : vi.spyOn(response.body, 'getReader')
        const context = open(response)
        try {
          if (typ === 'request') {
            await context.stream.send(message(typ))
            expect(await context.reader.read()).toMatchObject(
              failure('HTTP_RESPONSE_UNREADABLE', { status: response.status }),
            )
          } else {
            await expect(context.stream.send(message(typ))).rejects.toBeInstanceOf(
              UnreadableResponseError,
            )
            await expect(context.reader.read()).rejects.toBeInstanceOf(UnreadableResponseError)
          }
          expect(jsonRead).not.toHaveBeenCalled()
          if (getReader != null) expect(getReader).not.toHaveBeenCalled()
          expect(pull).not.toHaveBeenCalled()
          if (response.body != null) expect(cancel).toHaveBeenCalledOnce()
        } finally {
          await context.close()
        }
      }
    },
  )

  test.each(['maxResponseBytes', 'maxEventBytes'] as const)('validates %s', (key) => {
    for (const value of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => createTransportStream({ url: 'https://rpc.example/', [key]: value })).toThrow(
        RangeError,
      )
      expect(() => new ClientTransport({ url: 'https://rpc.example/', [key]: value })).toThrow(
        RangeError,
      )
    }
  })

  test.each(['request', 'stream'] as const)('enforces finite default for %s', async (typ) => {
    const { body, cancel } = bodyFrom([
      encoder.encode(typ === 'request' ? '"' : 'data: "'),
      new Uint8Array(16 * 1024 * 1024).fill(32),
    ])
    const context = open(typ === 'request' ? new Response(body) : sse(body))
    try {
      await context.stream.send(message(typ))
      if (typ === 'request') {
        expect(await context.reader.read()).toMatchObject(tooLarge(16 * 1024 * 1024))
      } else {
        await expect(context.reader.read()).rejects.toBeInstanceOf(ResponseLimitError)
      }
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      await context.close()
    }
  })
})

test('transport read reports an oversized response', async () => {
  const transport = new ClientTransport<Protocol>({
    url: 'https://rpc.example/',
    maxResponseBytes: 1,
    fetch: async () => new Response(json),
  })
  try {
    await transport.write(message('request'))
    expect(await transport.read()).toMatchObject(tooLarge(1))
  } finally {
    await transport.dispose()
  }
})
