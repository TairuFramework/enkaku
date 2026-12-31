import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { EnkakuErrors, markTransportFailure } from '@enkaku/protocol'
import { encodeMessage, type StreamActivity, Transport } from '@enkaku/transport'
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
  decodeEvent,
  ResponseDecodingError,
  ResponseLimitError,
  readReply,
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

type ReplyFailureParams = {
  rid: string
  status: number
  cause: unknown
}

function createReplyFailure({ rid, status, cause }: ReplyFailureParams): object {
  const { code, data, message } =
    cause instanceof ResponseLimitError
      ? HTTPTransportErrors.create('HTTP_RESPONSE_TOO_LARGE', {
          message: cause.message,
          data: { status, maxBytes: cause.maxBytes },
        })
      : HTTPTransportErrors.create('HTTP_RESPONSE_UNREADABLE', {
          message: 'HTTP response is not a readable reply to this call',
          data: { status },
        })
  const failure = { code, msg: message, data }
  return markTransportFailure({ payload: { typ: 'error', rid, ...failure } }, failure)
}

type DisposableBody = { cancel?: unknown; destroy?: unknown; on?: unknown }

function discardBody(response: Response): void {
  try {
    const body = response.body as DisposableBody | null | undefined
    if (typeof body?.cancel === 'function') {
      void Promise.resolve(body.cancel()).catch(() => {})
    } else if (typeof body?.destroy === 'function') {
      if (typeof body.on === 'function') body.on('error', () => {})
      body.destroy()
    }
  } catch {}
}

type PendingPost = { aborted: boolean; cancel?: AbortController }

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
  get streamActivity(): StreamActivity | undefined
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
  let activity: StreamActivity | undefined
  let sessionState: SSESessionState = { status: 'idle' }
  const abortController = new AbortController()
  const pendingPosts = new Map<string, Set<PendingPost>>()

  function getRequestID(msg: AnyClientMessageOf<Protocol>): string | undefined {
    return (msg.payload as { rid?: string }).rid
  }

  function trackPost(rid: string, post: PendingPost): void {
    const posts = pendingPosts.get(rid)
    if (posts == null) pendingPosts.set(rid, new Set([post]))
    else posts.add(post)
  }

  function clearPost(msg: AnyClientMessageOf<Protocol>, post?: PendingPost): void {
    const rid = getRequestID(msg)
    if (rid == null || post == null) return
    const posts = pendingPosts.get(rid)
    if (posts?.delete(post) && posts.size === 0) pendingPosts.delete(rid)
  }

  function abortPosts(rid: string): void {
    for (const post of pendingPosts.get(rid) ?? []) {
      post.aborted = true
      post.cancel?.abort()
    }
  }

  function enqueueReply(reply: object): void {
    try {
      controller.enqueue(reply as AnyServerMessageOf<Protocol>)
    } catch {}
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
        discardBody(res)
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
          controller.enqueue(decodeEvent(event.data) as AnyServerMessageOf<Protocol>)
        } catch (cause) {
          throw HTTPTransportErrors.create('HTTP_RESPONSE_UNREADABLE', {
            message: 'Failed to parse response',
            cause,
          })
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
    const header = response.headers.get('enkaku-heartbeat-interval')
    const heartbeatIntervalMs = Number(header)
    if (header != null && /^[1-9]\d*$/.test(header) && Number.isSafeInteger(heartbeatIntervalMs)) {
      activity = { receivedAt: runtime.now(), heartbeatIntervalMs }
    }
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
          if (activity != null) activity.receivedAt = runtime.now()
          decoder.feed(value)
        }
      } catch (cause) {
        handleSSEDisconnect(
          cause instanceof ResponseLimitError || cause instanceof ResponseDecodingError
            ? cause
            : (HTTPTransportErrors.match(cause, 'HTTP_RESPONSE_UNREADABLE') ??
                new Error('SSE session disconnected', { cause })),
        )
      } finally {
        activity = undefined
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }

    void pump()
  }

  function connectSSESession(msg: AnyClientMessageOf<Protocol>): Promise<string> {
    return withSpan({
      tracer,
      name: EnkakuSpanNames.TRANSPORT_HTTP_SSE_CONNECT,
      options: { attributes: { [EnkakuAttributeKeys.TRANSPORT_TYPE]: 'http-sse' } },
      fn: async (span) => {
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
    })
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

  function enqueueStatusError(rid: string, { code, data, response }: ResponseError): void {
    const msg = `Transport request failed with status ${response.status}`
    const failure = HTTPTransportErrors.params('HTTP_OUTCOME_UNKNOWN', { data })
    enqueueReply(
      markTransportFailure(
        { payload: { typ: 'error', rid, code, msg, data } },
        { code: failure.code, msg, data: failure.data },
      ),
    )
  }

  type ReceiveReplyParams = {
    msg: AnyClientMessageOf<Protocol>
    response: Response
    post?: PendingPost
  }

  async function receiveReply({ msg, response, post }: ReceiveReplyParams): Promise<void> {
    const rid = getRequestID(msg)
    try {
      const reply = await readReply(response, maxResponseBytes)
      if (post?.cancel?.signal.aborted) return
      if (reply.payload.rid === rid) enqueueReply(reply)
      else if (rid != null) throw new Error('HTTP response has another request ID')
    } catch (cause) {
      if (msg.payload.typ === 'abort' || abortController.signal.aborted || post?.aborted) return
      if (rid != null) {
        enqueueReply(createReplyFailure({ rid, status: response.status, cause }))
        return
      }
      try {
        controller.error(
          cause instanceof ResponseLimitError || cause instanceof ResponseDecodingError
            ? cause
            : new Error('Failed to parse response', { cause }),
        )
      } catch {}
    } finally {
      clearPost(msg, post)
    }
  }

  type SendClientMessageParams = {
    msg: AnyClientMessageOf<Protocol>
    sessionID?: string
    signal: AbortSignal
    post?: PendingPost
  }

  async function sendClientMessage({
    msg,
    sessionID,
    signal,
    post,
  }: SendClientMessageParams): Promise<void> {
    const rid = getRequestID(msg)
    let readingBody = false
    try {
      if (post?.cancel?.signal.aborted) {
        return
      }
      const headers: Record<string, string> = { ...HEADERS }
      if (sessionID != null) {
        headers['enkaku-session-id'] = sessionID
      }
      const { response: res, outcomeUnknown } = await sendMessage({ msg, headers, signal })
      if (post?.cancel?.signal.aborted && !abortController.signal.aborted) {
        discardBody(res)
        return
      }
      if (!res.ok || (res.status === 204 && msg.payload.typ === 'request')) {
        if (msg.payload.typ === 'abort') {
          discardBody(res)
          return
        }
        const error = new ResponseError(res, { outcomeUnknown })
        if (rid == null) {
          throw error
        }
        discardBody(res)
        enqueueStatusError(rid, error)
        return
      }
      if (res.status !== 204) {
        readingBody = true
        void receiveReply({ msg, response: res, post })
      }
    } catch (cause) {
      if (
        !(cause instanceof UnreadableResponseError) ||
        rid == null ||
        abortController.signal.aborted
      ) {
        throw cause
      }
      if (msg.payload.typ === 'abort') {
        return
      }
      if (!post?.aborted) {
        enqueueReply(createReplyFailure({ rid, status: cause.response.status, cause }))
      }
    } finally {
      if (!readingBody) {
        clearPost(msg, post)
      }
    }
  }

  async function send(msg: AnyClientMessageOf<Protocol>, post?: PendingPost): Promise<void> {
    const getSignal = () =>
      post?.cancel == null
        ? abortController.signal
        : AbortSignal.any([abortController.signal, post.cancel.signal])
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
          clearPost(msg, post)
        } else {
          const sessionID = await getSessionID()
          await sendClientMessage({ msg, sessionID, signal: getSignal(), post })
        }
      } else {
        await sendClientMessage({ msg, signal: getSignal(), post })
      }
    } catch (cause) {
      clearPost(msg, post)
      if (post?.cancel?.signal.aborted && !abortController.signal.aborted) {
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
    const rid = getRequestID(msg)
    if (rid == null) {
      return send(msg)
    }
    const isOpen = typ === 'channel' || typ === 'stream'
    let post: PendingPost | undefined
    if (typ === 'abort') {
      abortPosts(rid)
    } else {
      const canCancel = params.cancelOnAbort && (typ === 'request' || isOpen)
      post = { aborted: false, ...(canCancel ? { cancel: new AbortController() } : {}) }
      trackPost(rid, post)
    }
    const previous = ridChains.get(rid)
    if (!isOpen && previous == null) {
      return send(msg, post)
    }
    const next = previous == null ? send(msg, post) : previous.then(() => send(msg, post))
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

  return {
    controller,
    readable,
    writable,
    send: sendSerial,
    get streamActivity() {
      return activity == null || abortController.signal.aborted ? undefined : { ...activity }
    },
  }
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
  #httpStream: TransportStream<Protocol>

  constructor(params: ClientTransportParams) {
    const stream = createTransportStream<Protocol>(params)
    super({ stream })
    this.#httpStream = stream
    void this._getStream()
  }

  get streamActivity(): StreamActivity | undefined {
    return this.#httpStream.streamActivity
  }

  override write(value: AnyClientMessageOf<Protocol>): Promise<void> {
    return this.#httpStream.send(value)
  }
}
