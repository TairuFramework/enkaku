/**
 * HTTP transport for Enkaku RPC clients.
 *
 * ## Installation
 *
 * ```sh
 * npm install @enkaku/http-fetch
 * ```
 *
 * @module http-fetch
 */

import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import type {
  AnyClientMessageOf,
  AnyServerMessageOf,
  ProtocolDefinition,
  TransportMessage,
} from '@enkaku/protocol'
import { Transport } from '@enkaku/transport'
import {
  AttributeKeys,
  formatTraceparent,
  getActiveTraceContext,
  SpanStatusCode,
  withSpan,
} from '@sozai/otel'
import { createRuntime, type Runtime } from '@sozai/runtime'
import { createReadable, writeTo } from '@sozai/stream'
import { createParser } from 'eventsource-parser'

import {
  createEventDecoder,
  ResponseDecodingError,
  ResponseLimitError,
  readResponseJSON,
  UnreadableResponseError,
} from './response.js'

export {
  ResponseDecodingError,
  type ResponseDecodingErrorParams,
  ResponseLimitError,
  type ResponseLimitErrorParams,
  UnreadableResponseError,
  type UnreadableResponseErrorParams,
} from './response.js'

const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_EVENT_BYTES = 16 * 1024 * 1024

const tracer = createTracer('transport.http')

const HEADERS = { accept: 'application/json', 'content-type': 'application/json' }

export type FetchFunction = typeof globalThis.fetch

export class ResponseError extends Error {
  #response: Response

  constructor(response: Response) {
    super(`Transport request failed with status ${response.status} (${response.statusText})`)
    this.#response = response
  }

  get response(): Response {
    return this.#response
  }
}

const PEER_RESET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'])

function isPeerReset(error: unknown): boolean {
  for (let current = error, depth = 0; current != null && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && PEER_RESET_CODES.has(code)) {
      return true
    }
    current = (current as { cause?: unknown }).cause
  }
  return false
}

type SSESessionState =
  | { status: 'idle' }
  | { status: 'connecting'; promise: Promise<string> }
  | { status: 'connected'; sessionID: string }
  | { status: 'error'; error: Error }

export type TransportStreamParams = {
  url: string
  fetch?: FetchFunction
  runtime?: Runtime
  maxBufferSize?: number
  /** Maximum JSON response body bytes. Defaults to 16 MiB. */
  maxResponseBytes?: number
  /** Maximum SSE event wire bytes, including delimiters. Defaults to 16 MiB. */
  maxEventBytes?: number
  /** Fetch redirect policy. Defaults to 'error'. */
  redirect?: RequestRedirect
  cancelOnAbort?: boolean
}

export type TransportStream<Protocol extends ProtocolDefinition> = ReadableWritablePair<
  AnyServerMessageOf<Protocol>,
  AnyClientMessageOf<Protocol>
> & {
  controller: ReadableStreamDefaultController<AnyServerMessageOf<Protocol>>
  /**
   * Send a single client message, rejecting if it could not be delivered.
   * `ClientTransport.write` calls this instead of writing to `writable`,
   * because a rejecting WritableStream sink errors its stream permanently.
   * Calls are serialized: a message issued while an earlier one is still in
   * flight is only sent once that one settles, so a channel `send` cannot
   * overtake the `channel` open it belongs to.
   */
  send: (msg: AnyClientMessageOf<Protocol>) => Promise<void>
}

export function createTransportStream<Protocol extends ProtocolDefinition>(
  params: TransportStreamParams,
): TransportStream<Protocol> {
  const maxResponseBytes = params.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const maxEventBytes = params.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES
  for (const [name, value] of [
    ['maxResponseBytes', maxResponseBytes],
    ['maxEventBytes', maxEventBytes],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive safe integer`)
    }
  }
  const runtime = params.runtime ?? createRuntime({ fetch: params.fetch })
  const [readable, controller] = createReadable<AnyServerMessageOf<Protocol>>()
  let sessionState: SSESessionState = { status: 'idle' }
  const abortController = new AbortController()
  const cancels = new Map<string, AbortController>()

  function clearCancel(msg: AnyClientMessageOf<Protocol>, cancel?: AbortController): void {
    const rid = (msg.payload as { rid?: string }).rid
    if (rid != null && cancel != null && cancels.get(rid) === cancel) {
      cancels.delete(rid)
    }
  }

  async function sendMessage(
    msg: AnyClientMessageOf<Protocol> | TransportMessage,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const sessionID = headers['enkaku-session-id']
    const span = tracer.startSpan(EnkakuSpanNames.TRANSPORT_HTTP_REQUEST, {
      attributes: {
        [AttributeKeys.HTTP_METHOD]: 'POST',
        [EnkakuAttributeKeys.TRANSPORT_TYPE]: 'http',
        ...(sessionID != null ? { [EnkakuAttributeKeys.TRANSPORT_SESSION_ID]: sessionID } : {}),
      },
    })
    try {
      const traceCtx = getActiveTraceContext()
      const requestHeaders: Record<string, string> = { ...headers }
      if (traceCtx != null) {
        const traceparent = formatTraceparent(
          traceCtx.traceID,
          traceCtx.spanID,
          traceCtx.traceFlags,
        )
        if (traceparent != null) {
          requestHeaders.traceparent = traceparent
        }
      }
      const init: RequestInit = {
        method: 'POST',
        redirect: params.redirect ?? 'error',
        body: JSON.stringify(msg),
        headers: requestHeaders,
        signal,
      }
      let res: Response
      try {
        res = await runtime.fetch(params.url, init)
      } catch (error) {
        if (signal?.aborted || !isPeerReset(error)) {
          throw error
        }
        // A pooled keep-alive socket the server already closed (e.g. after a restart on the
        // same port) fails the next POST before it is sent. Retry once on a fresh connection.
        span.addEvent('retry', { 'error.message': (error as Error).message })
        res = await runtime.fetch(params.url, init)
      }
      if (
        res.status === 0 ||
        res.type === 'opaque' ||
        res.type === 'opaqueredirect' ||
        res.type === 'error'
      ) {
        void res.body?.cancel().catch(() => {})
        throw new UnreadableResponseError({ response: res })
      }
      span.setAttribute(AttributeKeys.HTTP_STATUS_CODE, res.status)
      if (!res.ok) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${res.status}` })
      } else {
        span.setStatus({ code: SpanStatusCode.OK })
      }
      return res
    } catch (error) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      })
      span.recordException(error instanceof Error ? error : new Error(String(error)))
      throw error
    } finally {
      span.end()
    }
  }

  function handleSSEDisconnect(error: Error): void {
    sessionState = { status: 'idle' }
    if (abortController.signal.aborted) {
      // Intentional transport disposal — close the readable so pending reads settle
      try {
        controller.close()
      } catch {
        // Already closed or errored
      }
      return
    }
    try {
      controller.error(error)
    } catch {
      // Already closed or errored
    }
  }

  function consumeSSEStream(response: Response): void {
    const parser = createParser({
      maxBufferSize: params.maxBufferSize,
      onEvent: (event) => {
        try {
          const message = JSON.parse(event.data) as AnyServerMessageOf<Protocol>
          controller.enqueue(message)
        } catch (cause) {
          throw new Error('Failed to parse SSE event data', { cause })
        }
      },
      onError: (error) => {
        if (error.type === 'max-buffer-size-exceeded') {
          // Reap the session instead of buffering an unbounded stream forever.
          try {
            controller.error(new Error('SSE buffer size exceeded', { cause: error }))
          } catch {
            // Readable already closed or errored
          }
          abortController.abort()
        }
        // Other ParseError types (unknown-field, invalid-retry) are non-fatal and ignored.
      },
    })

    const body = response.body
    if (body == null) {
      controller.error(
        new Error('Response body is null — streaming may not be supported by this environment'),
      )
      return
    }
    const reader = body.getReader()
    const decoder = createEventDecoder(maxEventBytes, (text) => parser.feed(text))

    async function pump(): Promise<void> {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            decoder.finish()
            handleSSEDisconnect(new Error('SSE session ended by server'))
            return
          }
          decoder.feed(value)
        }
      } catch (cause) {
        handleSSEDisconnect(
          cause instanceof ResponseLimitError || cause instanceof ResponseDecodingError
            ? cause
            : new Error('SSE session disconnected', { cause }),
        )
      } finally {
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }

    pump()
  }

  function connectSSESession(msg: AnyClientMessageOf<Protocol>): Promise<string> {
    return withSpan(
      tracer,
      EnkakuSpanNames.TRANSPORT_HTTP_SSE_CONNECT,
      { attributes: { [EnkakuAttributeKeys.TRANSPORT_TYPE]: 'http-sse' } },
      async (span) => {
        const headers: Record<string, string> = {
          accept: 'text/event-stream',
          'content-type': 'application/json',
        }
        const res = await sendMessage(msg, headers, abortController.signal)
        if (!res.ok) {
          throw new ResponseError(res)
        }
        const sessionID = res.headers.get('enkaku-session-id')
        if (sessionID == null) {
          throw new Error('Missing enkaku-session-id header in SSE response')
        }
        span.setAttribute(EnkakuAttributeKeys.TRANSPORT_SESSION_ID, sessionID)
        consumeSSEStream(res)
        return sessionID
      },
    )
  }

  function getSessionID(): string | Promise<string> {
    switch (sessionState.status) {
      case 'idle': {
        // Should not be called directly — use ensureSession
        throw new Error('Session not initialized')
      }
      case 'connecting':
        return sessionState.promise
      case 'connected':
        return sessionState.sessionID
      case 'error':
        throw sessionState.error
    }
  }

  async function sendClientMessage(
    msg: AnyClientMessageOf<Protocol>,
    sessionID?: string,
    signal?: AbortSignal,
    cancel?: AbortController,
  ): Promise<void> {
    let readingBody = false
    try {
      if (cancel?.signal.aborted) {
        return
      }
      const headers: Record<string, string> = { ...HEADERS }
      if (sessionID != null) {
        headers['enkaku-session-id'] = sessionID
      }
      const res = await sendMessage(msg, headers, signal ?? abortController.signal)
      if (cancel?.signal.aborted && !abortController.signal.aborted) {
        return
      }
      if (!res.ok) {
        if (msg.payload.typ === 'abort') {
          return
        }
        const rid = (msg.payload as { rid?: string }).rid
        if (rid == null) {
          // No controller to route the failure to — the send itself must reject,
          // or the caller (client.sendEvent) sees a silent success.
          throw new ResponseError(res)
        }
        // Reject only this call: enqueue a synthetic error reply for its rid.
        // Session-level failures keep using controller.error elsewhere.
        try {
          controller.enqueue({
            payload: {
              typ: 'error',
              rid,
              code: 'EK_HTTP_REQUEST_FAILED',
              msg: `Transport request failed with status ${res.status} (${res.statusText})`,
              data: { status: res.status },
            },
          } as unknown as AnyServerMessageOf<Protocol>)
        } catch {
          // Readable already closed or errored (e.g. a concurrent SSE disconnect) —
          // there is no longer anywhere to deliver the per-rid error
        }
        return
      }
      if (res.status !== 204) {
        readingBody = true
        readResponseJSON(res, maxResponseBytes)
          .then(
            (reply) => {
              if (cancel?.signal.aborted) {
                return
              }
              try {
                controller.enqueue(reply as AnyServerMessageOf<Protocol>)
              } catch {
                // Readable already closed or errored (e.g. a concurrent SSE disconnect)
              }
            },
            (cause) => {
              if (
                msg.payload.typ === 'abort' ||
                abortController.signal.aborted ||
                cancel?.signal.aborted
              ) {
                return
              }
              try {
                controller.error(
                  cause instanceof ResponseLimitError || cause instanceof ResponseDecodingError
                    ? cause
                    : new Error('Failed to parse response', { cause }),
                )
              } catch {
                // Readable already closed or errored
              }
            },
          )
          .finally(() => clearCancel(msg, cancel))
      }
    } finally {
      if (!readingBody) {
        clearCancel(msg, cancel)
      }
    }
  }

  async function send(msg: AnyClientMessageOf<Protocol>, cancel?: AbortController): Promise<void> {
    const getSignal = () =>
      cancel == null ? undefined : AbortSignal.any([abortController.signal, cancel.signal])
    try {
      if (msg.payload.typ === 'channel' || msg.payload.typ === 'stream') {
        if (sessionState.status === 'idle') {
          // First stream/channel message — connect SSE session
          const promise = connectSSESession(msg)
          sessionState = { status: 'connecting', promise }
          promise
            .then((sessionID) => {
              if (sessionState.status === 'connecting') {
                sessionState = { status: 'connected', sessionID }
              }
            })
            .catch((cause) => {
              const error =
                cause instanceof UnreadableResponseError
                  ? cause
                  : new Error('Failed to connect SSE session', { cause })
              sessionState = { status: 'error', error }
              controller.error(error)
            })
          await promise
          clearCancel(msg, cancel)
        } else {
          // Subsequent stream/channel messages — wait for session and send with ID
          const sessionID = await getSessionID()
          await sendClientMessage(msg, sessionID, getSignal(), cancel)
        }
      } else {
        await sendClientMessage(msg, undefined, getSignal(), cancel)
      }
    } catch (cause) {
      clearCancel(msg, cancel)
      if (cancel?.signal.aborted && !abortController.signal.aborted) {
        return
      }
      if (msg.payload.typ === 'abort' || abortController.signal.aborted) {
        throw cause
      }
      if (cause instanceof ResponseError) {
        // The server answered and the connection is alive. Fail this message
        // alone: erroring the readable would tear the whole transport down.
        throw cause
      }
      const error =
        cause instanceof UnreadableResponseError
          ? cause
          : new Error('Transport write failed', { cause })
      // Already-errored controllers ignore this, so the double call on the
      // SSE-connect path above is harmless.
      controller.error(error)
      throw error
    }
  }

  /**
   * Writing through a WritableStream implicitly serialized sends: per the Web
   * Streams spec, the sink is only invoked for write N+1 once write N settles.
   * `ClientTransport.write` bypasses the sink on purpose (a rejecting sink
   * errors its stream permanently, so one failed event would kill the whole
   * transport), which also made writes concurrent — letting a channel `send`
   * POST land before the `channel` open it belongs to, which the server then
   * drops as an unknown channel. Restore the ordering explicitly here, but only
   * where it matters: messages belonging to a stream/channel `rid` follow that
   * `rid`'s open. Requests, events and everything else are sent immediately, so
   * a slow request never blocks unrelated messages, and an abort for an
   * in-flight request reaches the server while the handler is still running.
   */
  const ridChains = new Map<string, Promise<void>>()
  function sendSerial(msg: AnyClientMessageOf<Protocol>): Promise<void> {
    const typ = msg.payload.typ
    const rid = (msg.payload as { rid?: string }).rid
    if (rid == null) {
      return send(msg)
    }
    const isOpen = typ === 'channel' || typ === 'stream'
    let cancel: AbortController | undefined
    if (params.cancelOnAbort) {
      if (typ === 'request' || isOpen) {
        cancel = new AbortController()
        cancels.set(rid, cancel)
      } else if (typ === 'abort') {
        // Cancel before waiting behind a stream/channel open.
        cancels.get(rid)?.abort()
      }
    }
    const previous = ridChains.get(rid)
    if (!isOpen && previous == null) {
      return send(msg, cancel)
    }
    const next = previous == null ? send(msg, cancel) : previous.then(() => send(msg, cancel))
    // A rejected send must not poison the chain for the messages behind it.
    const tail = next.catch(() => {})
    ridChains.set(rid, tail)
    tail.then(() => {
      if (ridChains.get(rid) === tail) {
        ridChains.delete(rid)
      }
    })
    return next
  }

  const writable = writeTo<AnyClientMessageOf<Protocol>>(
    sendSerial,
    // The transport will call this method when disposing
    async () => {
      abortController.abort()
    },
  )

  return { controller, readable, writable, send: sendSerial }
}

export type ClientTransportParams = {
  url: string
  fetch?: FetchFunction
  runtime?: Runtime
  maxBufferSize?: number
  /** Maximum JSON response body bytes. Defaults to 16 MiB. */
  maxResponseBytes?: number
  /** Maximum SSE event wire bytes, including delimiters. Defaults to 16 MiB. */
  maxEventBytes?: number
  /** Fetch redirect policy. Defaults to 'error'. */
  redirect?: RequestRedirect
  cancelOnAbort?: boolean
}

export class ClientTransport<Protocol extends ProtocolDefinition> extends Transport<
  AnyServerMessageOf<Protocol>,
  AnyClientMessageOf<Protocol>
> {
  #send: (msg: AnyClientMessageOf<Protocol>) => Promise<void>

  constructor(params: ClientTransportParams) {
    const stream = createTransportStream<Protocol>(params)
    super({ stream })
    this.#send = stream.send
    // Materialise the stream so dispose() closes the writable — and so aborts
    // the in-flight SSE fetch — even if nothing ever reads from this transport.
    // `_getStream` is public-but-@internal by design: this repo does not use
    // `protected` (TS-only, no runtime meaning), so that marker is how a base
    // class exposes a member to its subclasses.
    void this._getStream()
  }

  /**
   * Bypass the WritableStream sink. A sink that rejects errors its stream
   * permanently, so routing a failed message through it would let one rejected
   * event kill every later write.
   */
  override write(value: AnyClientMessageOf<Protocol>): Promise<void> {
    return this.#send(value)
  }
}
