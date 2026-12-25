import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { EnkakuErrors, markTransportFailure } from '@enkaku/protocol'
import { decodeMessage, encodeMessage, Transport } from '@enkaku/transport'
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

import { HTTPTransportErrors } from './error-registry.js'
import { isConnectionFailure, ResponseError } from './errors.js'
import {
  createEventDecoder,
  ResponseDecodingError,
  ResponseLimitError,
  readResponseJSON,
  UnreadableResponseError,
} from './response.js'

export { ResponseError } from './errors.js'
export {
  ResponseDecodingError,
  type ResponseDecodingErrorParams,
  ResponseLimitError,
  type ResponseLimitErrorParams,
  UnreadableResponseError,
  type UnreadableResponseErrorParams,
} from './response.js'
export { HTTPTransportErrors }

const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_EVENT_BYTES = 16 * 1024 * 1024

const tracer = createTracer('transport.http')

const HEADERS = { accept: 'application/json', 'content-type': 'application/json' }

export type FetchFunction = typeof globalThis.fetch

class ResponseParsingError extends Error {}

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
  maxResponseBytes?: number
  maxEventBytes?: number
  redirect?: RequestRedirect
  cancelOnAbort?: boolean
}

export type TransportStream<Protocol extends ProtocolDefinition> = ReadableWritablePair<
  AnyServerMessageOf<Protocol>,
  AnyClientMessageOf<Protocol>
> & {
  controller: ReadableStreamDefaultController<AnyServerMessageOf<Protocol>>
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

  type SendMessageParams = {
    msg: AnyClientMessageOf<Protocol>
    headers: Record<string, string>
    signal: AbortSignal
  }

  async function sendMessage({
    msg,
    headers,
    signal,
  }: SendMessageParams): Promise<{ response: Response; outcomeUnknown: boolean }> {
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
        body: JSON.stringify(encodeMessage(msg)),
        headers: requestHeaders,
        signal,
      }
      let res: Response
      let retried = false
      try {
        res = await runtime.fetch(params.url, init)
      } catch (error) {
        if (signal.aborted) throw error
        if (!isPeerReset(error)) {
          const { typ } = msg.payload
          if (
            (typ === 'request' || typ === 'channel' || typ === 'stream' || typ === 'event') &&
            init.redirect !== 'follow' &&
            isConnectionFailure(error)
          ) {
            const rid = (msg.payload as { rid?: string }).rid
            throw EnkakuErrors.create('CONNECTION_FAILED', {
              message: 'Transport write failed',
              cause: error,
              data: rid == null ? {} : { rid },
            })
          }
          throw error
        }
        retried = true
        span.addEvent('retry', { 'error.message': (error as Error).message })
        try {
          res = await runtime.fetch(params.url, init)
        } catch (retryError) {
          if (retryError instanceof Error) span.recordException(retryError)
          throw error
        }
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
      return {
        response: res,
        outcomeUnknown: res.redirected || retried || msg.payload.typ === 'send',
      }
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
      try {
        controller.close()
      } catch {}
      return
    }
    try {
      controller.error(error)
    } catch {}
  }

  function consumeSSEStream(response: Response): void {
    const parser = createParser({
      maxBufferSize: params.maxBufferSize,
      onEvent: (event) => {
        try {
          const message = decodeMessage<AnyServerMessageOf<Protocol>>(JSON.parse(event.data))
          controller.enqueue(message)
        } catch (cause) {
          throw new ResponseParsingError('Failed to parse response', { cause })
        }
      },
      onError: (error) => {
        if (error.type === 'max-buffer-size-exceeded') {
          try {
            controller.error(new Error('SSE buffer size exceeded', { cause: error }))
          } catch {}
          abortController.abort()
        }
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
          cause instanceof ResponseLimitError ||
            cause instanceof ResponseDecodingError ||
            cause instanceof ResponseParsingError
            ? cause
            : new Error('SSE session disconnected', { cause }),
        )
      } finally {
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }

    void pump()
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
        const { response: res, outcomeUnknown } = await sendMessage({
          msg,
          headers,
          signal: abortController.signal,
        })
        if (!res.ok) {
          throw new ResponseError(res, {
            rid: (msg.payload as { rid?: string }).rid,
            outcomeUnknown,
          })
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
      const { response: res, outcomeUnknown } = await sendMessage({
        msg,
        headers,
        signal: signal ?? abortController.signal,
      })
      if (cancel?.signal.aborted && !abortController.signal.aborted) {
        return
      }
      if (!res.ok || (res.status === 204 && msg.payload.typ === 'request')) {
        if (msg.payload.typ === 'abort') {
          return
        }
        const rid = (msg.payload as { rid?: string }).rid
        const error = new ResponseError(res, { outcomeUnknown })
        if (rid == null) {
          throw error
        }
        try {
          const message = {
            payload: {
              typ: 'error',
              rid,
              code: error.code,
              msg: error.message,
              data: error.data,
            },
          } as unknown as AnyServerMessageOf<Protocol>
          const failure = HTTPTransportErrors.params('HTTP_OUTCOME_UNKNOWN', {
            data: error.data,
          })
          controller.enqueue(
            markTransportFailure(message, {
              code: failure.code,
              msg: error.message,
              data: failure.data,
            }),
          )
        } catch {}
        return
      }
      if (res.status !== 204) {
        readingBody = true
        readResponseJSON(res, maxResponseBytes)
          .then((reply) => {
            const message = decodeMessage<AnyServerMessageOf<Protocol>>(reply)
            if (
              message?.payload == null ||
              typeof message.payload !== 'object' ||
              Array.isArray(message.payload)
            ) {
              throw new Error('Invalid response message payload')
            }
            return message
          })
          .then(
            (reply) => {
              if (cancel?.signal.aborted) {
                return
              }
              try {
                controller.enqueue(reply)
              } catch {}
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
              } catch {}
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
        throw cause
      }
      const error =
        cause instanceof UnreadableResponseError || EnkakuErrors.is(cause, 'CONNECTION_FAILED')
          ? cause
          : new Error('Transport write failed', { cause })
      controller.error(error)
      throw error
    }
  }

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
        cancels.get(rid)?.abort()
      }
    }
    const previous = ridChains.get(rid)
    if (!isOpen && previous == null) {
      return send(msg, cancel)
    }
    const next = previous == null ? send(msg, cancel) : previous.then(() => send(msg, cancel))
    const tail = next.catch(() => {})
    ridChains.set(rid, tail)
    void tail.then(() => {
      if (ridChains.get(rid) === tail) {
        ridChains.delete(rid)
      }
    })
    return next
  }

  const writable = writeTo<AnyClientMessageOf<Protocol>>(sendSerial, async () => {
    abortController.abort()
  })

  return { controller, readable, writable, send: sendSerial }
}

export type ClientTransportParams = {
  url: string
  fetch?: FetchFunction
  runtime?: Runtime
  maxBufferSize?: number
  maxResponseBytes?: number
  maxEventBytes?: number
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
    void this._getStream()
  }

  override write(value: AnyClientMessageOf<Protocol>): Promise<void> {
    return this.#send(value)
  }
}
