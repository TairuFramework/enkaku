import { decodeMessage } from '@enkaku/transport'
import { HTTPClientErrors, readResponseBytes } from '@sozai/http-client'

export type ResponseLimitErrorParams = {
  kind: 'response' | 'event'
  maxBytes: number
  cause?: unknown
}

export class ResponseLimitError extends Error {
  #kind: 'response' | 'event'
  #maxBytes: number

  constructor(params: ResponseLimitErrorParams) {
    super(`HTTP ${params.kind} exceeds byte limit of ${params.maxBytes}`, { cause: params.cause })
    this.name = 'ResponseLimitError'
    this.#kind = params.kind
    this.#maxBytes = params.maxBytes
  }

  get kind(): 'response' | 'event' {
    return this.#kind
  }

  get maxBytes(): number {
    return this.#maxBytes
  }
}

export type ResponseDecodingErrorParams = {
  kind: 'response' | 'event'
  cause: unknown
}

export class ResponseDecodingError extends Error {
  constructor(params: ResponseDecodingErrorParams) {
    super(`Invalid UTF-8 in HTTP ${params.kind}`, { cause: params.cause })
    this.name = 'ResponseDecodingError'
  }
}

export type UnreadableResponseErrorParams = {
  response: Response
}

export class UnreadableResponseError extends Error {
  #response: Response

  constructor(params: UnreadableResponseErrorParams) {
    super(
      `Unreadable HTTP response: type ${params.response.type}, status ${params.response.status}`,
    )
    this.name = 'UnreadableResponseError'
    this.#response = params.response
  }

  get response(): Response {
    return this.#response
  }
}

export type HTTPReply = { payload: { rid?: unknown } }

function isHTTPReply(value: unknown): value is HTTPReply {
  if (typeof value !== 'object' || value === null || !('payload' in value)) return false
  const { payload } = value
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
}

export function decodeReply(text: string): HTTPReply {
  let reply: unknown
  try {
    reply = decodeMessage(JSON.parse(text))
  } catch {
    // biome-ignore lint/style/useErrorCause: The message of a JSON syntax error quotes the body.
    throw new Error('Invalid message in HTTP response')
  }
  if (!isHTTPReply(reply)) {
    throw new Error('Invalid response message payload')
  }
  return reply
}

export function decodeEvent(text: string): HTTPReply {
  const reply = decodeReply(text)
  if (typeof reply.payload.rid !== 'string') {
    throw new Error('Invalid response message payload')
  }
  return reply
}

export async function readReply(response: Response, maxBytes: number): Promise<HTTPReply> {
  let bytes: Uint8Array
  try {
    bytes = await readResponseBytes({ response, maxBytes })
  } catch (cause) {
    if (HTTPClientErrors.is(cause, 'RESPONSE_TOO_LARGE')) {
      // biome-ignore lint/style/useErrorCause: The named constructor params preserve cause.
      throw new ResponseLimitError({ kind: 'response', maxBytes, cause })
    }
    throw cause
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: The named constructor params preserve cause.
    throw new ResponseDecodingError({ kind: 'response', cause })
  }
  return decodeReply(text)
}

export function createEventDecoder(maxBytes: number, feed: (text: string) => void) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let lineBytes = 0
  let afterCR = false
  let resetAfterCR = false

  function decode(value?: Uint8Array): void {
    let text: string
    try {
      text = value == null ? decoder.decode() : decoder.decode(value, { stream: true })
    } catch (cause) {
      // biome-ignore lint/style/useErrorCause: The named constructor params preserve cause.
      throw new ResponseDecodingError({ kind: 'event', cause })
    }
    if (text !== '') feed(text)
  }

  function countByte(): void {
    if (++bytes > maxBytes) throw new ResponseLimitError({ kind: 'event', maxBytes })
  }

  return {
    feed(chunk: Uint8Array): void {
      let start = 0
      for (let index = 0; index < chunk.byteLength; index++) {
        const byte = chunk[index]
        if (afterCR) {
          afterCR = false
          if (byte === 10) {
            countByte()
            decode(Uint8Array.of(13, 10))
            if (resetAfterCR) bytes = 0
            resetAfterCR = false
            start = index + 1
            continue
          }
          decode(Uint8Array.of(13))
          if (resetAfterCR) bytes = 0
          resetAfterCR = false
        }
        countByte()
        if (byte === 10 || byte === 13) {
          decode(chunk.subarray(start, byte === 13 ? index : index + 1))
          const empty = lineBytes === 0
          lineBytes = 0
          afterCR = byte === 13
          resetAfterCR = empty && afterCR
          if (empty && !afterCR) bytes = 0
          start = index + 1
        } else {
          lineBytes++
        }
      }
      decode(chunk.subarray(start))
    },
    finish(): void {
      if (afterCR) decode(Uint8Array.of(13))
      decode()
    },
  }
}
