import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { decodeMessage, encodeMessage, Transport, type TransportEvents } from '@enkaku/transport'
import { normalizeDID } from '@kokuin/token'
import { type Deferred, defer } from '@sozai/async'
import { AttributeKeys, extractW3CTraceContext, SpanStatusCode } from '@sozai/otel'
import { createRuntime, type Runtime } from '@sozai/runtime'
import { createReadable, writeTo } from '@sozai/stream'

const tracer = createTracer('transport.http')

export type RequestHandler = (request: Request) => Promise<Response>

export type HTTPSessionHandle = {
  get id(): string
  get owner(): string | undefined
  bindOwner(did: string): void
}

export type HTTPMessageContext = {
  request: Request
  sessionID?: string
  session?: HTTPSessionHandle
}

export type ServerBridge<Protocol extends ProtocolDefinition> = {
  dispose: () => void
  handleRequest: RequestHandler
  holdMessage?(message: unknown): (() => void) | undefined
  getMessageContext: (message: unknown) => HTTPMessageContext | undefined
  stream: ReadableWritablePair<AnyClientMessageOf<Protocol>, AnyServerMessageOf<Protocol>>
}

type ActiveSession = {
  handle: HTTPSessionHandle
  controller: ReadableStreamDefaultController<string> | null
  lastAccess: number
}

type InflightRequest = { message: object; held?: boolean } & (
  | ({ type: 'request'; headers: Record<string, string> } & Deferred<Response>)
  | { type: 'stream'; sessionID: string }
)

export type SessionDropReason = 'buffer-overflow' | 'write-error' | 'idle-timeout'

export type SessionDropInfo = {
  sessionID: string
  rid?: string
  reason: SessionDropReason
  error?: Error
}

export type FrameWrittenInfo = {
  kind: 'response' | 'sse' | 'heartbeat'
  bytes: number
  rid?: string
  sessionID?: string
}

export type ServerBridgeOptions = {
  enforceSessionOwner?: boolean
  onSessionDrop?: (info: SessionDropInfo) => void
  onFrameWritten?: (info: FrameWrittenInfo) => void
  allowedOrigin?: string | Array<string>
  onWriteError?: (event: TransportEvents['writeFailed']) => void
  onRequestAborted?: (event: TransportEvents['requestAborted']) => void
  maxSessions?: number
  runtime?: Runtime
  sessionTimeoutMs?: number
  maxInflightRequests?: number
  requestTimeoutMs?: number
  maxBufferedBodyBytes?: number
  maxRequestBodySize?: number
  maxSessionBufferBytes?: number
  heartbeatIntervalMs?: number
}

const VALID_PAYLOAD_TYPES = new Set(['abort', 'channel', 'event', 'request', 'send', 'stream'])

const ALLOWED_ORIGIN_SCHEMES = new Set(['http:', 'https:'])

function isValidOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    return ALLOWED_ORIGIN_SCHEMES.has(url.protocol)
  } catch {
    return false
  }
}

export function createServerBridge<Protocol extends ProtocolDefinition>(
  options: ServerBridgeOptions = {},
): ServerBridge<Protocol> {
  type Incoming = AnyClientMessageOf<Protocol>
  type Outgoing = AnyServerMessageOf<Protocol>

  const runtime = options.runtime ?? createRuntime()
  const allowedOrigins = Array.isArray(options.allowedOrigin)
    ? options.allowedOrigin
    : options.allowedOrigin != null
      ? [options.allowedOrigin]
      : []
  const maxSessions = options.maxSessions ?? 1000
  const sessionTimeoutMs = options.sessionTimeoutMs ?? 300_000
  const maxInflightRequests = options.maxInflightRequests ?? 10_000
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  const maxRequestBodySize = options.maxRequestBodySize ?? 1_048_576
  const maxBufferedBodyBytes =
    options.maxBufferedBodyBytes ?? Math.max(64 * 1024 * 1024, 4 * maxRequestBodySize)
  let bufferedBodyBytes = 0
  const activeBodyReaders = new Set<() => void>()
  const maxSessionBufferBytes = options.maxSessionBufferBytes ?? 1_048_576
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000
  const sessions: Map<string, ActiveSession> = new Map()
  const inflight: Map<string, InflightRequest> = new Map()
  const reserved = new Map<string, object>()
  function holdMessage(message: unknown) {
    const rid = (message as { payload?: { rid?: string } } | null)?.payload?.rid
    if (typeof rid !== 'string') return
    const entry = inflight.get(rid)
    if (entry == null || entry.message !== message || entry.held) return
    entry.held = true
    return () => {
      entry.held = false
      if (reserved.get(rid) === message) reserved.delete(rid)
    }
  }
  function abandon(rid: string, entry: InflightRequest) {
    inflight.delete(rid)
    if (entry.held) reserved.set(rid, entry.message)
  }
  const inflightTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  const contexts = new WeakMap<object, HTTPMessageContext>()
  let disposed = false

  function reportFrameWritten(frame: string, info: Omit<FrameWrittenInfo, 'bytes'>): void {
    if (options.onFrameWritten == null) return
    try {
      options.onFrameWritten({ ...info, bytes: new TextEncoder().encode(frame).byteLength })
    } catch (error) {
      console.error('Frame written callback failed', error)
    }
  }

  function getMessageContext(message: unknown): HTTPMessageContext | undefined {
    return typeof message === 'object' && message != null ? contexts.get(message) : undefined
  }

  function clearSessionInflight(sessionID: string, reason: unknown = 'SessionClosed'): void {
    for (const [rid, entry] of inflight) {
      if (entry.type === 'stream' && entry.sessionID === sessionID) {
        abandon(rid, entry)
        reportRequestAborted(rid, reason)
      }
    }
  }

  function reportWriteError(error: Error, rid?: string): void {
    try {
      options.onWriteError?.({ error, rid })
    } catch {}
  }

  function reportRequestAborted(rid: string, reason: unknown): void {
    try {
      options.onRequestAborted?.({ rid, reason })
    } catch {}
  }

  function dropSession(info: SessionDropInfo): void {
    const { sessionID, rid, error } = info
    if (!sessions.has(sessionID)) return
    const session = sessions.get(sessionID)
    if (session?.controller != null) {
      try {
        session.controller.close()
      } catch {}
    }
    sessions.delete(sessionID)
    clearSessionInflight(sessionID)
    try {
      options.onSessionDrop?.(error == null ? info : { ...info, error: new Error(error.message) })
    } catch {}
    if (error != null) reportWriteError(error, rid)
  }

  const cleanupInterval = setInterval(
    () => {
      const now = Date.now()
      for (const [id, session] of sessions) {
        if (now - session.lastAccess > sessionTimeoutMs) {
          dropSession({ sessionID: id, reason: 'idle-timeout' })
        }
      }
    },
    Math.min(sessionTimeoutMs, 60_000),
  )
  if (typeof cleanupInterval === 'object' && 'unref' in cleanupInterval) {
    cleanupInterval.unref()
  }

  const heartbeatInterval =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          for (const session of sessions.values()) {
            const sse = session.controller
            if (sse == null || (sse.desiredSize ?? 0) <= 0) continue
            try {
              const frame = ':\n\n'
              sse.enqueue(frame)
              reportFrameWritten(frame, { kind: 'heartbeat', sessionID: session.handle.id })
            } catch {}
          }
        }, heartbeatIntervalMs)
      : null
  if (
    heartbeatInterval != null &&
    typeof heartbeatInterval === 'object' &&
    'unref' in heartbeatInterval
  ) {
    heartbeatInterval.unref()
  }

  const [readable, controller] = createReadable<Incoming>()

  function dispose(): void {
    if (disposed) {
      return
    }
    disposed = true
    for (const cancel of activeBodyReaders) cancel()
    clearInterval(cleanupInterval)
    if (heartbeatInterval != null) clearInterval(heartbeatInterval)
    for (const timer of inflightTimers.values()) {
      clearTimeout(timer)
    }
    inflightTimers.clear()
    for (const entry of inflight.values()) {
      if (entry.type === 'request') {
        entry.resolve(
          Response.json({ error: 'Server shutting down' }, { headers: entry.headers, status: 503 }),
        )
      }
    }
    inflight.clear()
    reserved.clear()
    for (const session of sessions.values()) {
      try {
        session.controller?.close()
      } catch {}
    }
    sessions.clear()
    try {
      controller.close()
    } catch {}
  }

  const writable = writeTo<Outgoing>(
    (msg) => {
      const { rid } = msg.payload
      const request = inflight.get(rid)
      if (request == null) {
        reportWriteError(new Error('Request not found'), rid)
        return
      }
      if (request.type === 'request') {
        const timer = inflightTimers.get(rid)
        if (timer != null) {
          clearTimeout(timer)
          inflightTimers.delete(rid)
        }
        if (msg.payload.typ === 'error') abandon(rid, request)
        else inflight.delete(rid)
        let body: string
        try {
          body = JSON.stringify(encodeMessage(msg))
        } catch (cause) {
          const error = new Error('Failed to encode response', { cause })
          request.resolve(
            Response.json({ error: error.message }, { headers: request.headers, status: 500 }),
          )
          reportWriteError(error, rid)
          return
        }
        request.resolve(
          new Response(body, {
            headers: { ...request.headers, 'Content-Type': 'application/json' },
          }),
        )
        reportFrameWritten(body, { kind: 'response', rid })
      } else {
        if (msg.payload.typ === 'error') abandon(rid, request)
        else if (msg.payload.typ === 'result') {
          inflight.delete(rid)
        }
        const session = sessions.get(request.sessionID)
        if (session == null) {
          abandon(rid, request)
          reportWriteError(new Error(`Session not found: ${request.sessionID}`), rid)
          return
        }
        if (session.controller == null) {
          reportWriteError(new Error(`No controller for session: ${request.sessionID}`), rid)
          return
        }
        let frame: string
        try {
          frame = `data: ${JSON.stringify(encodeMessage(msg))}\n\n`
          session.controller.enqueue(frame)
          session.lastAccess = Date.now()
        } catch (cause) {
          const error = new Error(`Error writing to SSE feed for session: ${request.sessionID}`, {
            cause,
          })
          dropSession({ sessionID: request.sessionID, rid, reason: 'write-error', error })
          return
        }
        reportFrameWritten(frame, { kind: 'sse', rid, sessionID: request.sessionID })
        if ((session.controller.desiredSize ?? 0) <= 0) {
          dropSession({
            sessionID: request.sessionID,
            rid,
            reason: 'buffer-overflow',
            error: new Error(`SSE buffer overflow for session: ${request.sessionID}`),
          })
          return
        }
      }
    },
    dispose,
    dispose,
  )

  function checkRequestOrigin(request: Request): Response | string | null {
    const origin = request.headers.get('origin')
    if (allowedOrigins.length === 0) {
      if (origin != null) {
        return Response.json({ error: 'Origin not allowed' }, { status: 403 })
      }
      return null
    }
    if (allowedOrigins.includes('*')) {
      if (origin == null) {
        return '*'
      }
      if (!isValidOrigin(origin)) {
        return Response.json({ error: 'Origin not allowed' }, { status: 403 })
      }
      return origin
    }
    if (origin == null || !allowedOrigins.includes(origin)) {
      return Response.json({ error: 'Origin not allowed' }, { status: 403 })
    }
    return origin
  }

  function getAccessControlHeaders(origin: string) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, enkaku-session-id',
      'Access-Control-Expose-Headers': 'enkaku-session-id',
      'Access-Control-Max-Age': '86400',
    }
  }

  function handleOptionsRequest(request: Request): Response {
    const checkedOrigin = checkRequestOrigin(request)
    if (checkedOrigin instanceof Response) {
      return checkedOrigin
    }
    const headers = checkedOrigin != null ? getAccessControlHeaders(checkedOrigin) : {}
    return new Response(null, { headers, status: 204 })
  }

  async function handlePostRequest(request: Request): Promise<Response> {
    const checkedOrigin = checkRequestOrigin(request)
    if (checkedOrigin instanceof Response) {
      return checkedOrigin
    }

    const headers = checkedOrigin != null ? getAccessControlHeaders(checkedOrigin) : {}
    if (disposed) {
      return Response.json({ error: 'Server shutting down' }, { headers, status: 503 })
    }
    let received = 0
    async function readMessage(): Promise<Incoming | Response> {
      const declared = Number(request.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > maxRequestBodySize) {
        void request.body?.cancel().catch(() => {})
        return Response.json({ error: 'Request body too large' }, { headers, status: 413 })
      }
      if (request.body == null) {
        return Response.json({ error: 'Invalid request' }, { headers, status: 400 })
      }
      const reader = request.body.getReader()
      let stopped: Response | undefined
      function stop(status: number, error: string): Response {
        if (stopped == null) {
          stopped = Response.json({ error }, { headers, status })
          void reader.cancel().catch(() => {})
        }
        return stopped
      }
      const abort = () => {
        stop(499, 'Client disconnected')
      }
      const shutdown = () => {
        stop(503, 'Server shutting down')
      }
      activeBodyReaders.add(shutdown)
      request.signal.addEventListener('abort', abort, { once: true })
      let timer: ReturnType<typeof setTimeout> | undefined
      const decoder = new TextDecoder()
      let text = ''
      try {
        if (request.signal.aborted) return stop(499, 'Client disconnected')
        while (true) {
          timer = setTimeout(() => {
            stop(408, 'Request body timeout')
          }, requestTimeoutMs)
          if (typeof timer === 'object' && 'unref' in timer) timer.unref()
          const chunk = await reader.read()
          clearTimeout(timer)
          if (stopped != null) return stopped
          if (chunk.done) break
          if (received + chunk.value.byteLength > maxRequestBodySize) {
            return stop(413, 'Request body too large')
          }
          if (bufferedBodyBytes + chunk.value.byteLength > maxBufferedBodyBytes) {
            return stop(503, 'Request body budget exhausted')
          }
          received += chunk.value.byteLength
          bufferedBodyBytes += chunk.value.byteLength
          text += decoder.decode(chunk.value, { stream: true })
        }
        text += decoder.decode()
        // kigu-allow unchecked-input: the bridge checks the payload type below, and Server checks messages when given a protocol
        return decodeMessage<Incoming>(JSON.parse(text))
      } finally {
        text = ''
        clearTimeout(timer)
        activeBodyReaders.delete(shutdown)
        request.signal.removeEventListener('abort', abort)
        reader.releaseLock()
      }
    }
    try {
      const message = await readMessage()
      if (message instanceof Response) return message
      if (disposed) {
        return Response.json({ error: 'Server shutting down' }, { headers, status: 503 })
      }
      if (!VALID_PAYLOAD_TYPES.has(message?.payload?.typ)) {
        return Response.json({ error: 'Invalid message type' }, { headers, status: 400 })
      }
      const sessionID = request.headers.get('enkaku-session-id')
      const session = sessionID == null ? undefined : sessions.get(sessionID)
      if (
        options.enforceSessionOwner !== false &&
        session?.handle.owner !== undefined &&
        (!('iss' in message.payload) ||
          normalizeDID(message.payload.iss) !== normalizeDID(session.handle.owner))
      ) {
        return Response.json({ error: 'Session owner mismatch' }, { headers, status: 403 })
      }
      const context: HTTPMessageContext = {
        request,
        ...(session == null ? {} : { sessionID: session.handle.id, session: session.handle }),
      }
      switch (message.payload.typ) {
        case 'abort':
        case 'event':
        case 'send':
          contexts.set(message, {
            ...context,
            ...(message.payload.typ !== 'event' && request.headers.has('enkaku-session-id')
              ? { sessionID: request.headers.get('enkaku-session-id') as string }
              : {}),
          })
          controller.enqueue(message)
          return new Response(null, { headers, status: 204 })
        case 'request': {
          const rid = message.payload.rid
          if (inflight.has(rid) || reserved.has(rid)) {
            return Response.json({ error: 'Duplicate request ID' }, { headers, status: 409 })
          }
          if (inflight.size + reserved.size >= maxInflightRequests) {
            return Response.json(
              { error: 'Inflight request limit reached' },
              { headers, status: 503 },
            )
          }
          const response = defer<Response>()
          const entry: InflightRequest = { message, type: 'request', headers, ...response }
          inflight.set(rid, entry)

          const timer = setTimeout(() => {
            if (inflight.get(rid) !== entry) {
              return
            }
            entry.resolve(
              Response.json({ error: 'Request timeout' }, { headers: entry.headers, status: 504 }),
            )
            abandon(rid, entry)
            inflightTimers.delete(rid)
          }, requestTimeoutMs)
          if (typeof timer === 'object' && 'unref' in timer) {
            timer.unref()
          }
          inflightTimers.set(rid, timer)

          request.signal.addEventListener(
            'abort',
            () => {
              if (inflight.get(rid) !== entry) {
                return
              }
              const pendingTimer = inflightTimers.get(rid)
              if (pendingTimer != null) {
                clearTimeout(pendingTimer)
                inflightTimers.delete(rid)
              }
              abandon(rid, entry)
              entry.resolve(new Response(null, { status: 499 }))
              reportRequestAborted(rid, 'ClientDisconnected')
            },
            { once: true },
          )

          contexts.set(message, context)
          controller.enqueue(message)
          return response.promise
        }
        case 'channel':
        case 'stream': {
          if (inflight.has(message.payload.rid) || reserved.has(message.payload.rid)) {
            return Response.json({ error: 'Duplicate request ID' }, { headers, status: 409 })
          }
          const sid = request.headers.get('enkaku-session-id')
          if (sid != null) {
            const session = sessions.get(sid)
            if (session == null) {
              return Response.json({ error: 'Invalid session ID' }, { headers, status: 400 })
            }
            if (session.controller == null) {
              return Response.json({ error: 'Inactive session' }, { headers, status: 400 })
            }
            session.lastAccess = Date.now()
            inflight.set(message.payload.rid, { message, type: 'stream', sessionID: sid })
            contexts.set(message, context)
            controller.enqueue(message)
            return new Response(null, { headers, status: 204 })
          }

          if (sessions.size >= maxSessions) {
            return Response.json({ error: 'Session limit reached' }, { headers, status: 503 })
          }
          const sessionID = runtime.getRandomID()
          let sseController: ReadableStreamDefaultController<string> | undefined
          const body = new ReadableStream<string>(
            {
              start(ctrl) {
                sseController = ctrl
              },
            },
            { highWaterMark: maxSessionBufferBytes, size: (chunk) => chunk.length },
          )
          const controllerRef = sseController as ReadableStreamDefaultController<string>
          controllerRef.enqueue(':\n\n')
          reportFrameWritten(':\n\n', { kind: 'heartbeat', sessionID })
          let owner: string | undefined
          const handle: HTTPSessionHandle = {
            get id() {
              return sessionID
            },
            get owner() {
              return owner
            },
            bindOwner(did) {
              const normalizedOwner = normalizeDID(did)
              if (owner !== undefined && normalizeDID(owner) !== normalizedOwner) {
                throw new Error('Session already bound to another owner')
              }
              owner = normalizedOwner
            },
          }
          sessions.set(sessionID, { handle, controller: controllerRef, lastAccess: Date.now() })

          request.signal.addEventListener('abort', () => {
            try {
              controllerRef.close()
            } catch {}
            sessions.delete(sessionID)
            clearSessionInflight(sessionID, 'ClientDisconnected')
          })

          inflight.set(message.payload.rid, { message, type: 'stream', sessionID })
          contexts.set(message, { request, sessionID, session: handle })
          controller.enqueue(message)

          const sessionHeaders = new Headers(headers)
          sessionHeaders.set('Content-Type', 'text/event-stream')
          sessionHeaders.set('Cache-Control', 'no-store')
          sessionHeaders.set('enkaku-session-id', sessionID)
          if (heartbeatIntervalMs > 0) {
            sessionHeaders.set('enkaku-heartbeat-interval', String(heartbeatIntervalMs))
            if (checkedOrigin != null)
              sessionHeaders.append('Access-Control-Expose-Headers', 'enkaku-heartbeat-interval')
          }
          return new Response(body.pipeThrough(new TextEncoderStream()), {
            headers: sessionHeaders,
            status: 200,
          })
        }
        default:
          throw new Error('Invalid payload')
      }
    } catch {
      return Response.json({ error: 'Invalid request' }, { headers, status: 400 })
    } finally {
      bufferedBodyBytes -= received
    }
  }

  async function handleRequest(request: Request): Promise<Response> {
    const parentCtx = extractW3CTraceContext({
      traceparent: request.headers.get('traceparent') ?? undefined,
      tracestate: request.headers.get('tracestate') ?? undefined,
    })

    const span = tracer.startSpan(
      EnkakuSpanNames.TRANSPORT_HTTP_REQUEST,
      {
        attributes: {
          [AttributeKeys.HTTP_METHOD]: request.method,
          [EnkakuAttributeKeys.TRANSPORT_TYPE]: 'http-server',
        },
      },
      parentCtx,
    )
    try {
      let response: Response
      switch (request.method) {
        case 'OPTIONS':
          response = handleOptionsRequest(request)
          break
        case 'POST':
          response = await handlePostRequest(request)
          break
        default:
          response = Response.json(
            { error: 'Method not allowed' },
            { headers: { Allow: 'POST, OPTIONS' }, status: 405 },
          )
      }
      span.setAttribute(AttributeKeys.HTTP_STATUS_CODE, response.status)
      if (response.status >= 400) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${response.status}` })
      } else {
        span.setStatus({ code: SpanStatusCode.OK })
      }
      return response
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

  return { dispose, holdMessage, getMessageContext, handleRequest, stream: { readable, writable } }
}

export type ServerTransportOptions = {
  enforceSessionOwner?: boolean
  onSessionDrop?: (info: SessionDropInfo) => void
  onFrameWritten?: (info: FrameWrittenInfo) => void
  allowedOrigin?: string | Array<string>
  maxSessions?: number
  runtime?: Runtime
  sessionTimeoutMs?: number
  maxInflightRequests?: number
  requestTimeoutMs?: number
  maxBufferedBodyBytes?: number
  maxRequestBodySize?: number
  maxSessionBufferBytes?: number
  heartbeatIntervalMs?: number
}

export class ServerTransport<Protocol extends ProtocolDefinition> extends Transport<
  AnyClientMessageOf<Protocol>,
  AnyServerMessageOf<Protocol>
> {
  #bridge: ServerBridge<Protocol>

  constructor(options: ServerTransportOptions = {}) {
    const bridge = createServerBridge<Protocol>({
      enforceSessionOwner: options.enforceSessionOwner,
      allowedOrigin: options.allowedOrigin,
      maxSessions: options.maxSessions,
      runtime: options.runtime,
      sessionTimeoutMs: options.sessionTimeoutMs,
      maxInflightRequests: options.maxInflightRequests,
      requestTimeoutMs: options.requestTimeoutMs,
      maxBufferedBodyBytes: options.maxBufferedBodyBytes,
      maxRequestBodySize: options.maxRequestBodySize,
      maxSessionBufferBytes: options.maxSessionBufferBytes,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      onSessionDrop: options.onSessionDrop,
      onFrameWritten: options.onFrameWritten,
      onWriteError: (event) => {
        this.events.fire('writeFailed', event)
      },
      onRequestAborted: (event) => {
        this.events.fire('requestAborted', event)
      },
    })
    super({ stream: bridge.stream })
    this.#bridge = bridge
  }

  fetch = async (request: Request): Promise<Response> => {
    return await this.#bridge.handleRequest(request)
  }

  holdMessage(message: unknown) {
    return this.#bridge.holdMessage?.(message)
  }

  getMessageContext(message: unknown): HTTPMessageContext | undefined {
    return this.#bridge.getMessageContext(message)
  }
}
