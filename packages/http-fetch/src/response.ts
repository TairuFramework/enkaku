import { HTTPClientError, readResponseBytes } from '@sozai/http-client'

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

export async function readResponseJSON(response: Response, maxBytes: number): Promise<unknown> {
  let bytes: Uint8Array
  try {
    bytes = await readResponseBytes({ response, maxBytes })
  } catch (cause) {
    if (cause instanceof HTTPClientError && cause.code === 'RESPONSE_TOO_LARGE') {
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
  return JSON.parse(text)
}

/** Feeds only bounded, continuously decoded UTF-8 to the SSE parser. */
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
          // Hold CR until its optional LF is counted, before the parser can dispatch.
          // Decode the delimiter too: malformed UTF-8 must fail before any reset.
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
