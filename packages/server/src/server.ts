import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import {
  type AbortCallPayload,
  type AnyClientMessageOf,
  type ClientMessage,
  createClientMessageSchema,
  EnkakuErrors,
  type ProtocolDefinition,
  type SendCallPayload,
  type ServerTransportOf,
} from '@enkaku/protocol'
import type { VerifyTokenHook } from '@kokuin/capability'
import type { CryptoProvider } from '@kokuin/crypto'
import {
  createInMemoryDIDCache,
  type DIDCache,
  type DIDResolver,
  type Identity,
  isDIDDocumentMissingError,
  isSignedToken,
  isSigningIdentity,
  type MethodRegistry,
  normalizeDID,
  type SignedToken,
  type SigningIdentity,
  type Token,
  type VerifiedToken,
} from '@kokuin/token'
import { DisposeInterruption, Disposer, defer } from '@sozai/async'
import { formatErrorCode, isErrorObject, toErrorObject } from '@sozai/error'
import { getLogger, type Logger } from '@sozai/log'
import {
  AttributeKeys,
  extractW3CTraceContext,
  parseTraceparent,
  type Span,
  SpanStatusCode,
  setSpanOnContext,
  type Tracer,
  withActiveContext,
} from '@sozai/otel'
import { createRuntime, type Runtime } from '@sozai/runtime'
import {
  createValidator,
  type StandardSchemaV1,
  ValidationError,
  type Validator,
} from '@sozai/schema'

import type { AccessDecision, AccessRules, EncryptionPolicy } from './access-control.js'
import { checkClientToken, resolveEncryptionPolicy } from './access-control.js'
import { type CallOpener, verifyCallMessage, verifyMessageToken } from './call-message.js'
import { HandlerError, InvocationRejectedError, ReplySigningIdentityError } from './error.js'
import { ServerErrors } from './error-registry.js'
import { ServerEventEmitter } from './events.js'
import { type ChannelMessageOf, handleChannel } from './handlers/channel.js'
import { type EventMessageOf, handleEvent } from './handlers/event.js'
import { handleRequest, type RequestMessageOf } from './handlers/request.js'
import { handleStream, type StreamMessageOf } from './handlers/stream.js'
import { createResourceLimiter, type ResourceLimiter, type ResourceLimits } from './limits.js'
import {
  checkReplay,
  type ReplayCheckResult,
  type ReplayOptions,
  type ResolvedReplay,
  resolveReplay,
} from './replay.js'
import { safeWrite } from './safe-write.js'
import type {
  ChannelController,
  HandlerContext,
  HandlerController,
  InvocationHook,
  ProcedureHandlers,
  ReplyMetadata,
  ServerEmitter,
} from './types.js'
import {
  emitHandlerError,
  getErrorName,
  isRedacted,
  logFailure,
  logListenerError,
  redactedErrorFields,
} from './utils.js'

type ProcessMessageOf<Protocol extends ProtocolDefinition> =
  | EventMessageOf<Protocol>
  | RequestMessageOf<Protocol>
  | StreamMessageOf<Protocol>
  | ChannelMessageOf<Protocol>

const defaultTracer = createTracer('server')

export type AccessControlParams = (
  | { requireAuth: false; serverID?: string; access: AccessRules }
  | { requireAuth: true; serverID: string; access: AccessRules }
) & {
  encryptionPolicy?: EncryptionPolicy
  verifyToken?: VerifyTokenHook
  cache?: DIDCache
  crypto?: CryptoProvider
  resolver?: DIDResolver
  methods?: MethodRegistry
}

const REDACTED_ERROR_MESSAGE = 'Error details redacted'
const INVALID_MESSAGE_TEXT = 'Invalid protocol message'

const MESSAGE_TYPES = new Set<unknown>(['abort', 'channel', 'event', 'request', 'send', 'stream'])

function getKnownType(typ: unknown): string | undefined {
  return typeof typ === 'string' && MESSAGE_TYPES.has(typ) ? typ : undefined
}

function recordSpanError(span: Span, error: Error, redacted: boolean): void {
  const code = isErrorObject(error)
    ? formatErrorCode(error)
    : 'code' in error
      ? error.code
      : undefined
  if (typeof code === 'string') span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, code)

  const message = redacted ? REDACTED_ERROR_MESSAGE : error.message
  span.setAttribute(EnkakuAttributeKeys.ERROR_MESSAGE, message)
  span.setStatus({ code: SpanStatusCode.ERROR, message })
  if (redacted) {
    span.recordException(
      typeof code === 'string' ? { name: error.name, code } : { name: error.name },
    )
  } else {
    span.recordException(error)
  }
}

export type HandleMessagesParams<Protocol extends ProtocolDefinition> = AccessControlParams & {
  events: ServerEmitter
  handlers: ProcedureHandlers<Protocol>
  limiter: ResourceLimiter
  logger: Logger
  onInvocation?: InvocationHook
  redact?: (procedure: string) => boolean
  identity?: SigningIdentity
  signReply?: boolean | ((procedure: string) => boolean)
  omitSignedData?: boolean
  replay?: ResolvedReplay | null
  runtime: Runtime
  signal: AbortSignal
  streamHighWaterMark?: number
  tracer: Tracer
  transport: ServerTransportOf<Protocol>
  validator?: Validator<AnyClientMessageOf<Protocol>>
}

let nextConnection = 0

async function handleMessages<Protocol extends ProtocolDefinition>(
  params: HandleMessagesParams<Protocol>,
): Promise<void> {
  const { events, handlers, limiter, logger, replay, runtime, signal, transport, validator } =
    params

  const controllers: Record<string, HandlerController> = Object.create(null)
  const invocationControllers = new Map<string, AbortController>()
  const context: HandlerContext<Protocol> = {
    controllers,
    events,
    handlers,
    logger,
    redact: params.redact,
    send: (payload, options) => {
      return safeWrite({
        transport,
        payload,
        rid: options?.rid,
        reply: options?.reply,
        identity: params.identity,
        signReply: params.signReply,
        omitSignedData: params.omitSignedData,
        ctx: context,
      })
    },
    signal,
    streamHighWaterMark: params.streamHighWaterMark,
  }
  const redacting = params.redact != null
  const running: Record<string, Promise<void>> = Object.create(null)
  const pending: Record<string, Promise<void>> = Object.create(null)

  const cache = params.cache ?? createInMemoryDIDCache()
  const authenticating: Record<string, Promise<void>> = Object.create(null)
  const prefix = `${++nextConnection}/`
  type Opening = {
    opener?: CallOpener
    reply?: ReplyMetadata
    queued?: boolean
    started?: boolean
    final?: Promise<void>
    done: Promise<void>
    finish: () => void
    fail: (error: HandlerError) => Promise<void> | undefined
    refuse: (error: HandlerError, reply?: ReplyMetadata) => void
    context: HandlerContext<Protocol>
  }
  const claims = new Map<string, Set<Opening>>()
  const accepted = new Map<string, Opening>()

  if (transport.holdMessage != null)
    void transport.disposed?.then(() => {
      for (const group of claims.values()) {
        for (const call of group) call.finish()
      }
    })

  function claim(rid: string, release?: () => void): Opening {
    const group = claims.get(rid) ?? new Set<Opening>()
    claims.set(rid, group)
    const done = defer<void>()
    let finished = false
    function releaseMessage() {
      try {
        release?.()
      } catch (cause) {
        logFailure({ logger, redacted: redacting, message: 'failed to release message', cause })
      }
    }
    function drop() {
      if (group.delete(call) && group.size === 0) claims.delete(rid)
      if (accepted.get(rid) === call) accepted.delete(rid)
    }
    const call: Opening = {
      done: done.promise,
      finish() {
        if (finished) return
        finished = true
        drop()
        done.resolve()
        if (call.final != null) void call.final.then(releaseMessage, releaseMessage)
        else releaseMessage()
      },
      fail(error) {
        if (call.final == null && group.has(call) && group.size === 1) {
          if (!accepted.has(rid)) accepted.set(rid, call)
          call.final = context.send(error.toPayload(rid), { rid, reply: call.reply })
        }
        if (call.final == null) {
          call.finish()
          return
        }
        return call.final.then(call.finish, call.finish)
      },
      refuse(error, reply) {
        drop()
        if (group.size === 0)
          call.final = context.send(error.toPayload(rid), {
            rid,
            reply,
          })
      },
      context: {
        ...context,
        send(payload, options) {
          if (finished || call.final != null) return Promise.resolve()
          const write = context.send(payload, options)
          if (payload.typ !== 'receive') call.final = write
          return write
        },
      },
    }
    group.add(call)
    return call
  }

  function accept(input: {
    call?: Opening
    message: ProcessMessageOf<Protocol>
    span: Span
    run: () => void | Promise<void>
  }): void | Promise<void> {
    const { call, message, span, run } = input
    const payload = message.payload
    if (call == null || payload.typ === 'event') return run()
    const current = accepted.get(payload.rid)
    if (current == null) {
      accepted.set(payload.rid, call)
      return run()
    }
    if (current.final != null) return current.done.then(() => accept(input))
    const error = new HandlerError(
      EnkakuErrors.params('INVALID_MESSAGE', {
        message: 'Request ID already in use',
      }),
    )
    recordSpanError(span, error, isRedacted(context, payload.prc))
    span.end()
    emitHandlerError({ events, category: 'invocation', error, payload })
  }

  type RawPayload = { prc?: unknown; rid?: unknown; typ?: unknown }

  function readRawPayload(message: unknown): RawPayload {
    const payload = (message as { payload?: RawPayload } | null)?.payload
    return { prc: payload?.prc, rid: payload?.rid, typ: payload?.typ }
  }

  function isRedactedProcedure(procedure: unknown): boolean {
    if (params.redact == null) return false
    if (typeof procedure !== 'string' || !Object.hasOwn(handlers, procedure)) return true
    return isRedacted(context, procedure)
  }

  function isRedactedMessage(raw: RawPayload): boolean {
    if (params.redact == null) {
      return false
    }
    const { rid, prc: procedure, typ } = raw
    const live = typeof rid === 'string' ? controllers[rid]?.procedure : undefined
    const later = typ === 'send' || typ === 'abort'
    if (live != null && isRedacted(context, live)) return true
    if (later && live != null) {
      return typeof procedure === 'string' && isRedacted(context, procedure)
    }
    if (later && typeof rid === 'string' && rid in pending) return true
    return isRedactedProcedure(procedure)
  }

  function track(rid: string, result: void | Promise<void>): void {
    if (!(result instanceof Promise)) {
      return
    }
    const tracked = result.then(
      () => {},
      () => {},
    )
    pending[rid] = tracked
    void tracked.then(() => {
      if (pending[rid] === tracked) {
        delete pending[rid]
      }
    })
  }

  type LaterPayload = AbortCallPayload | SendCallPayload<string, unknown>

  function expiredTokenError(error: Error): HandlerError {
    return new HandlerError(
      EnkakuErrors.params('TOKEN_EXPIRED', { message: error.message, cause: error.cause }),
    )
  }

  async function authenticateLater<P extends LaterPayload>(
    message: ClientMessage<P>,
  ): Promise<SignedToken | undefined> {
    const { rid, typ } = message.payload
    await authenticating[rid]
    let verified: SignedToken
    const unsigned = !isSignedToken(message as Token)
    const unsignedMessage =
      typ === 'abort' ? 'Abort message must be signed' : 'Channel send message must be signed'
    try {
      if (unsigned) {
        throw new Error(unsignedMessage)
      }
      verified = await verifyCallMessage({
        token: message as SignedToken,
        opener: accepted.get(rid)?.opener ?? claims.get(rid)?.values().next().value?.opener,
        cache,
        crypto: params.crypto,
        resolver: params.resolver,
        methods: params.methods,
      })
    } catch (cause) {
      if (disposer.signal.aborted) return
      const expired = EnkakuErrors.match(cause, 'TOKEN_EXPIRED')
      const error =
        expired != null
          ? expiredTokenError(expired)
          : new HandlerError(
              EnkakuErrors.params('ACCESS_DENIED', {
                cause,
                message: unsigned ? unsignedMessage : 'Access denied',
              }),
            )
      logger.debug('failed to authenticate {typ} for {rid}', { typ, rid })
      emitHandlerError({ events, category: 'auth', error, payload: message.payload })
      return
    }
    if (replay != null) {
      let result: ReplayCheckResult
      try {
        result = await checkReplay(verified, replay)
      } catch (cause) {
        const error = new Error('Replay cache check failed', { cause })
        logFailure({ logger, redacted: redacting, message: 'replay cache check failed', cause })
        events.fire('transportError', { error })
        void disposer.dispose()
        return
      }
      if (disposer.signal.aborted) return
      if (!result.ok) {
        const error = replayError(result)
        logger.debug('rejected message for {rid}', { rid })
        emitHandlerError({ events, category: 'auth', error, payload: message.payload })
        return
      }
    }
    return verified
  }

  async function deliverInOrder<P extends LaterPayload>(
    message: ClientMessage<P>,
    deliver: (message: ClientMessage<P>) => void,
  ): Promise<void> {
    const { payload } = message
    const { rid } = payload
    const verified = params.requireAuth ? await authenticateLater(message) : undefined
    if (disposer.signal.aborted || (params.requireAuth && verified == null)) return

    const prior = pending[rid]
    const run = () => {
      try {
        const owner = accepted.get(rid)
        if (
          verified != null &&
          owner?.opener != null &&
          normalizeDID(verified.payload.iss) !== owner.opener.issuer
        ) {
          const error = new HandlerError(
            EnkakuErrors.params('ACCESS_DENIED', {
              message:
                payload.typ === 'abort'
                  ? 'Abort issuer does not match owner'
                  : 'Send issuer does not match channel owner',
            }),
          )
          logger.debug('issuer mismatch for {typ} for {rid}', { typ: payload.typ, rid })
          emitHandlerError({ events, category: 'auth', error, payload })
          return
        }
        deliver(verified == null ? message : (verified as ClientMessage<P>))
      } catch (cause) {
        if (isRedactedMessage(payload as RawPayload)) {
          logger.warn('failed to deliver {typ} message for {rid}: {name}', {
            typ: payload.typ,
            rid,
            name: getErrorName(cause),
          })
        } else {
          logger.warn('failed to deliver {typ} message for {rid}', {
            typ: payload.typ,
            rid,
            cause,
          })
        }
      }
    }
    const active = accepted.get(rid)
    if (
      prior == null ||
      (payload.typ === 'abort' && invocationControllers.has(rid) && !active?.queued)
    ) {
      run()
    } else {
      if (active != null) active.queued = true
      track(rid, prior.then(run, run))
    }
  }
  const encoder = new TextEncoder()

  function getMessageSize(payload: unknown): number {
    try {
      return encoder.encode(JSON.stringify(payload)).byteLength
    } catch {
      // biome-ignore lint/style/useErrorCause: The message of an encoding error can name a key of the payload.
      throw new Error('Message payload cannot be encoded')
    }
  }

  function replayError(result: Extract<ReplayCheckResult, { ok: false }>): HandlerError {
    return new HandlerError(
      result.reason === 'replay_detected'
        ? EnkakuErrors.params('REPLAY_DETECTED', { message: 'Replay detected' })
        : EnkakuErrors.params('INVALID_MESSAGE_TIME', { message: 'Message time is not accepted' }),
    )
  }

  function abortRunningHandler(rid: string, reason: unknown): void {
    invocationControllers.get(rid)?.abort(reason)
    const controller = controllers[rid]
    if (controller == null) {
      return
    }
    controller.abort(reason)
    events.fire('handlerAbort', { rid, reason })
  }

  const unsubscribeRequestAborted = transport.events.on('requestAborted', ({ rid, reason }) => {
    abortRunningHandler(rid, reason)
  })

  const cleanupInterval = setInterval(
    () => {
      const expired = limiter.getExpiredControllers()
      for (const key of expired) {
        if (!key.startsWith(prefix)) continue
        const rid = key.slice(prefix.length)
        const call = accepted.get(rid)
        const controller = controllers[rid]
        if (controller != null) {
          controller.abort('Timeout')
          events.fire('handlerAbort', { rid, reason: 'Timeout' })
          const error = new HandlerError(
            EnkakuErrors.params('HANDLER_TIMEOUT', { message: 'Request timeout' }),
          )
          const write =
            'sendTimeout' in controller && controller.sendTimeout != null
              ? controller.sendTimeout()
              : call?.context.send(error.toPayload(rid), { rid })
          events.fire('handlerTimeout', { rid })
          limiter.removeController(prefix + rid)
          limiter.releaseHandler()
          delete controllers[rid]
          delete running[rid]
          if (call != null) void write?.then(call.finish, call.finish)
        } else {
          limiter.removeController(prefix + rid)
        }
      }
    },
    Math.min(limiter.limits.controllerTimeoutMs, 10000),
  )

  const disposer = new Disposer({
    dispose: async () => {
      clearInterval(cleanupInterval)
      await Promise.all(Object.values(pending))
      const interruption = new DisposeInterruption()
      for (const rid of Object.keys(controllers)) {
        controllers[rid]?.abort(interruption)
        events.fire('handlerAbort', { rid, reason: interruption })
      }
      await Promise.all(Object.values(running))
      unsubscribeRequestAborted()
      let disposeTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          transport.dispose().catch(() => {}),
          new Promise<void>((resolve) => {
            disposeTimer = setTimeout(resolve, limiter.limits.cleanupTimeoutMs)
          }),
        ])
      } finally {
        clearTimeout(disposeTimer)
      }
    },
    onDisposeError: (cause) => {
      logFailure({
        logger,
        redacted: redacting,
        message: 'failed to stop handling transport',
        cause,
      })
    },
    signal,
  })

  function refuseFrame(input: {
    message: unknown
    raw: RawPayload
    error: HandlerError
    call?: Opening
  }) {
    const { message, raw, error, call } = input
    const { rid, typ } = raw
    if (call != null) {
      call.refuse(error)
      call.finish()
      return
    }
    if (typeof rid !== 'string' || (typ !== 'send' && typ !== 'abort')) return
    const send = () => {
      void context.send(error.toPayload(rid), { rid })
    }
    if (!params.requireAuth) return send()
    return deliverInOrder(message as ClientMessage<LaterPayload>, () => {
      if (accepted.has(rid)) send()
    })
  }

  type ReportInvalidMessageParams = {
    call?: Opening
    verified?: boolean
    message: unknown
    raw: RawPayload
    cause?: Error
    redacted: boolean
  }

  function reportInvalidMessage(report: ReportInvalidMessageParams) {
    const { message, raw, cause, redacted } = report
    const error = new HandlerError(
      EnkakuErrors.params('INVALID_MESSAGE', {
        message: INVALID_MESSAGE_TEXT,
        ...(cause == null ? {} : { cause }),
      }),
    )
    if (redacted) {
      const live = typeof raw.rid === 'string' ? controllers[raw.rid]?.procedure : undefined
      const known =
        typeof raw.prc === 'string' && Object.hasOwn(handlers, raw.prc) ? raw.prc : undefined
      const properties: Record<string, string> = {}
      const type = getKnownType(raw.typ)
      if (type != null) properties.type = type
      if (typeof raw.rid === 'string') properties.rid = raw.rid
      if ((live ?? known) != null) properties.procedure = (live ?? known) as string
      logger.debug('received invalid {type} message with ID {rid}', properties)
    } else {
      logger.debug('received invalid message', { error })
    }
    events.fire('invalidMessage', {
      error,
      message,
    })
    const { rid, typ } = raw
    if (
      typeof rid === 'string' &&
      (typ === 'request' ||
        typ === 'stream' ||
        typ === 'channel' ||
        typ === 'send' ||
        (params.requireAuth && typ === 'abort'))
    ) {
      if (report.verified) void context.send(error.toPayload(rid), { rid })
      else return refuseFrame({ message, raw, error, call: report.call })
    }
  }

  const processMessage = validator
    ? (message: unknown, call?: Opening) => {
        const result = validator(message)
        if (result instanceof ValidationError) {
          const rawPayload =
            message != null && typeof message === 'object' && 'payload' in message
              ? (message as { payload: unknown }).payload
              : undefined
          const raw = (
            rawPayload != null && typeof rawPayload === 'object' ? rawPayload : {}
          ) as RawPayload
          const redacted = isRedactedMessage(raw)
          const validationSpan = params.tracer.startSpan(EnkakuSpanNames.SERVER_HANDLE, {
            attributes: { [AttributeKeys.RPC_SYSTEM]: 'enkaku' },
          })
          validationSpan.addEvent('enkaku.validation', {
            [EnkakuAttributeKeys.VALIDATION_SUCCESS]: false,
            [EnkakuAttributeKeys.VALIDATION_ERROR]: redacted
              ? REDACTED_ERROR_MESSAGE
              : INVALID_MESSAGE_TEXT,
          })
          validationSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'Validation failed' })
          validationSpan.end()

          return reportInvalidMessage({ message, raw, redacted, call })
        }
        return (result as StandardSchemaV1.SuccessResult<AnyClientMessageOf<Protocol>>).value
      }
    : (message: unknown) => message as AnyClientMessageOf<Protocol>

  type ProcessHandlerParams = {
    call?: Opening
    message: ProcessMessageOf<Protocol>
    handle: () => Error | Promise<void>
    eventRID?: string
    reply?: ReplyMetadata
  }

  function processHandler({ message, handle, eventRID, reply, call }: ProcessHandlerParams) {
    const rid = message.payload.typ === 'event' ? (eventRID as string) : message.payload.rid

    const procedure = (message.payload as Record<string, unknown>).prc as string | undefined
    const longLived = procedure != null && limiter.limits.longLivedProcedures.includes(procedure)

    if (!limiter.canAddController()) {
      const error = new HandlerError(
        EnkakuErrors.params('CONTROLLER_LIMIT', { message: 'Server controller limit reached' }),
      )
      if (message.payload.typ !== 'event') {
        call?.refuse(error, reply)
      }
      emitHandlerError({ events, category: 'limit', error, payload: message.payload })
      return
    }

    if (!longLived && limiter.activeHandlers >= limiter.limits.maxConcurrentHandlers) {
      const error = new HandlerError(
        EnkakuErrors.params('HANDLER_LIMIT', { message: 'Server handler limit reached' }),
      )
      if (message.payload.typ !== 'event') {
        call?.refuse(error, reply)
      }
      emitHandlerError({ events, category: 'limit', error, payload: message.payload })
      return
    }

    limiter.addController(prefix + rid, longLived)
    limiter.acquireHandler(longLived)

    events.fire('handlerStart', {
      rid,
      procedure: (message.payload as Record<string, unknown>).prc as string,
      type: message.payload.typ as string,
    })

    let returned: Error | Promise<void>
    try {
      returned = handle()
    } catch (cause) {
      limiter.removeController(prefix + rid)
      limiter.releaseHandler(longLived)
      throw cause
    }
    if (returned instanceof Error) {
      limiter.removeController(prefix + rid)
      limiter.releaseHandler(longLived)
      const error = HandlerError.from(returned)
      if (message.payload.typ !== 'event') {
        call?.refuse(error, reply)
      }
      emitHandlerError({ events, category: 'handler', error, payload: message.payload })
    } else {
      if (call != null) call.started = true
      running[rid] = returned
      returned
        .then(() => {
          events.fire('handlerEnd', {
            rid,
            procedure: (message.payload as Record<string, unknown>).prc as string,
          })
          if (running[rid] === returned) {
            limiter.removeController(prefix + rid)
            limiter.releaseHandler(longLived)
            delete running[rid]
            call?.finish()
          }
        })
        .catch((err: unknown) => {
          events.fire('handlerEnd', {
            rid,
            procedure: (message.payload as Record<string, unknown>).prc as string,
          })
          if (running[rid] === returned) {
            limiter.removeController(prefix + rid)
            limiter.releaseHandler(longLived)
            delete running[rid]
            call?.finish()
          }
          emitHandlerError({
            events,
            category: 'handler',
            error: HandlerError.from(err),
            payload: message.payload,
          })
        })
    }
  }

  function checkMessageEncryption(message: ProcessMessageOf<Protocol>): boolean {
    const globalPolicy = params.encryptionPolicy ?? 'none'
    if (globalPolicy === 'none') {
      return true
    }

    const procedure = (message.payload as Record<string, unknown>).prc as string | undefined
    const effectivePolicy =
      procedure != null
        ? resolveEncryptionPolicy(procedure, params.access, globalPolicy)
        : globalPolicy

    if (effectivePolicy !== 'required') {
      return true
    }

    const payload = message.payload as Record<string, unknown>
    return 'jwe' in payload && typeof payload.jwe === 'string'
  }

  type HandleEncryptionViolationParams = {
    call?: Opening
    message: ProcessMessageOf<Protocol>
    reply?: ReplyMetadata
  }

  function handleEncryptionViolation({
    message,
    reply,
    call,
  }: HandleEncryptionViolationParams): void {
    const error = new HandlerError(
      EnkakuErrors.params('ENCRYPTION_REQUIRED', {
        message: 'Encryption required but message is not encrypted',
      }),
    )
    if (message.payload.typ !== 'event') {
      call?.refuse(error, reply)
    }
    emitHandlerError({ events, category: 'encryption', error, payload: message.payload })
  }

  function getParentContext(message: ProcessMessageOf<Protocol>) {
    const header = message.header as Record<string, unknown>
    return extractW3CTraceContext(header)
  }

  function createHandleSpan(message: ProcessMessageOf<Protocol>) {
    const parentCtx = getParentContext(message)
    const procedure = (message.payload as Record<string, unknown>).prc as string | undefined
    const rid =
      'rid' in message.payload
        ? ((message.payload as Record<string, unknown>).rid as string)
        : undefined

    const header = message.header as Record<string, unknown>
    const links: Array<{
      context: { traceId: string; spanId: string; traceFlags: number; isRemote: boolean }
    }> = []
    const traceparent =
      typeof header.traceparent === 'string' ? parseTraceparent(header.traceparent) : undefined
    if (traceparent != null) {
      links.push({
        context: {
          traceId: traceparent.traceID,
          spanId: traceparent.spanID,
          traceFlags: traceparent.traceFlags,
          isRemote: true,
        },
      })
    }

    return params.tracer.startSpan(
      EnkakuSpanNames.SERVER_HANDLE,
      {
        attributes: {
          [AttributeKeys.RPC_SYSTEM]: 'enkaku',
          ...(procedure != null ? { [AttributeKeys.RPC_PROCEDURE]: procedure } : {}),
          ...(rid != null ? { [AttributeKeys.RPC_REQUEST_ID]: rid } : {}),
        },
        links,
      },
      parentCtx,
    )
  }

  type WrapHandleParams = {
    span: Span
    handle: () => Error | Promise<void>
    redacted: boolean
  }

  function wrapHandle(wrap: WrapHandleParams): () => Error | Promise<void> {
    const { span, handle, redacted } = wrap
    return () => {
      const spanCtx = setSpanOnContext(undefined, span)
      const result = withActiveContext(spanCtx, () => {
        const handlerSpan = params.tracer.startSpan(EnkakuSpanNames.SERVER_HANDLER)
        const handlerResult = handle()

        if (handlerResult instanceof Error) {
          recordSpanError(handlerSpan, handlerResult, redacted)
          handlerSpan.end()
          return handlerResult
        }

        handlerResult
          .then(() => {
            handlerSpan.setStatus({ code: SpanStatusCode.OK })
            handlerSpan.end()
          })
          .catch((err: Error) => {
            recordSpanError(handlerSpan, err, redacted)
            handlerSpan.end()
          })

        return handlerResult
      })

      if (result instanceof Error) {
        recordSpanError(span, result, redacted)
        span.end()
        return result
      }
      result
        .then(() => {
          span.setStatus({ code: SpanStatusCode.OK })
          span.end()
        })
        .catch((err: Error) => {
          recordSpanError(span, err, redacted)
          span.end()
        })
      return result
    }
  }

  type InvokeHookParams = ProcessHandlerParams & {
    getTransportContext?: () => unknown
    span: Span
    decision?: AccessDecision
  }

  async function invokeHook({
    call,
    message,
    span,
    handle,
    eventRID,
    decision,
    reply,
    getTransportContext,
  }: InvokeHookParams): Promise<void> {
    const payload = message.payload
    const rid = payload.typ === 'event' ? (eventRID as string) : payload.rid
    const redacted = isRedacted(context, payload.prc)
    const controller = new AbortController()
    const invocationSignal = AbortSignal.any([signal, disposer.signal, controller.signal])
    invocationControllers.set(rid, controller)
    try {
      const signedPayload = (message as unknown as SignedToken).payload
      await params.onInvocation?.({
        signal: invocationSignal,
        type: payload.typ,
        procedure: payload.prc,
        rid: payload.typ === 'event' ? undefined : payload.rid,
        caller: params.requireAuth ? { iss: signedPayload.iss, sub: signedPayload.sub } : undefined,
        verifyDelegation: decision?.verifyDelegation ?? (async () => false),
        transport: getTransportContext?.(),
        message,
      })
    } catch (cause) {
      const rejected = cause instanceof InvocationRejectedError
      const error = rejected
        ? new HandlerError({ ...toErrorObject(cause.error), cause })
        : new HandlerError(
            EnkakuErrors.params('HANDLER_FAILED', { cause, message: 'Invocation hook failed' }),
          )
      if (!rejected) {
        if (redacted) {
          logger.warn('invocation hook failed for {procedure}: {name}', {
            procedure: payload.prc,
            rid,
            ...redactedErrorFields(error),
            name: getErrorName(cause),
          })
        } else {
          logger.warn('invocation hook failed', { cause })
        }
      }
      recordSpanError(span, error, redacted)
      span.end()
      if (payload.typ !== 'event') {
        call?.refuse(error, reply)
      }
      emitHandlerError({ events, category: 'invocation', error, payload })
      return
    } finally {
      if (invocationControllers.get(rid) === controller) invocationControllers.delete(rid)
    }
    if (invocationSignal.aborted) {
      span.end()
      return
    }
    processHandler({
      call,
      message,
      handle: wrapHandle({ span, handle, redacted }),
      eventRID,
      reply,
    })
  }

  type HandleVerifiedMessageParams<TMessage extends ProcessMessageOf<Protocol>> = {
    message: TMessage
    reply?: ReplyMetadata
  }

  type ProcessParams<TMessage extends ProcessMessageOf<Protocol>> = {
    call?: Opening
    message: TMessage
    authenticated?: (opener: CallOpener) => void
    handle: (params: HandleVerifiedMessageParams<TMessage>) => Error | Promise<void>
    eventRID?: string
  }

  function process<TMessage extends ProcessMessageOf<Protocol>>(input: ProcessParams<TMessage>) {
    const { call, message } = input
    const { payload } = message
    const raw = readRawPayload(message)
    const onFailure = (cause: unknown) => reportFailedMessage({ call, cause, message, raw })
    if (payload.typ === 'event' || call == null) {
      const result = processOpening(input)
      if (result instanceof Promise) void result.catch(onFailure)
      return result
    }
    const { rid } = payload
    const prior = pending[rid]
    const gate = defer<void>()
    if (params.requireAuth) {
      const priorAuth = authenticating[rid]
      const ready = priorAuth == null ? gate.promise : priorAuth.then(() => gate.promise)
      authenticating[rid] = ready
      void ready.then(() => {
        if (authenticating[rid] === ready) delete authenticating[rid]
      })
    }
    const result = processOpening({
      ...input,
      authenticated(opener) {
        call.opener = opener
        gate.resolve()
      },
    })
    const opening = Promise.resolve(result).then(
      () => {
        gate.resolve()
        if (!call.started) call.finish()
      },
      (cause) => {
        const failed = onFailure(cause)
        gate.resolve()
        return failed
      },
    )
    return prior == null ? opening : Promise.allSettled([prior, opening]).then(() => {})
  }

  const processOpening = !params.requireAuth
    ? <TMessage extends ProcessMessageOf<Protocol>>({
        message,
        call,
        handle: callback,
        eventRID,
      }: ProcessParams<TMessage>) => {
        const getTransportContext = transport.getMessageContext?.bind(transport, message)
        const handle = () => callback({ message })
        const span = createHandleSpan(message)
        if (validator != null) {
          span.addEvent('enkaku.validation', {
            [EnkakuAttributeKeys.VALIDATION_SUCCESS]: true,
          })
        }

        if (!checkMessageEncryption(message)) {
          span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, 'encryption_required')
          span.setAttribute(
            EnkakuAttributeKeys.ERROR_CODE,
            formatErrorCode(EnkakuErrors.params('ENCRYPTION_REQUIRED')),
          )
          span.setAttribute(EnkakuAttributeKeys.ERROR_MESSAGE, 'Encryption required')
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'Encryption required' })
          span.end()
          handleEncryptionViolation({ message, call })
          return
        }

        return accept({
          call,
          message,
          span,
          run: () => {
            if (params.onInvocation != null) {
              return invokeHook({ call, message, span, handle, eventRID, getTransportContext })
            }
            processHandler({
              call,
              message,
              handle: wrapHandle({
                span,
                handle,
                redacted: isRedacted(context, message.payload.prc),
              }),
              eventRID,
            })
          },
        })
      }
    : async <TMessage extends ProcessMessageOf<Protocol>>({
        authenticated,
        message,
        call,
        handle: callback,
        eventRID,
      }: ProcessParams<TMessage>) => {
        const getTransportContext = transport.getMessageContext?.bind(transport, message)
        let reply: ReplyMetadata | undefined
        const span = createHandleSpan(message)
        if (validator != null) {
          span.addEvent('enkaku.validation', {
            [EnkakuAttributeKeys.VALIDATION_SUCCESS]: true,
          })
        }

        const redacted = isRedacted(context, message.payload.prc)
        let expiry: HandlerError | undefined
        let opener: CallOpener
        let decision: AccessDecision
        try {
          if (!isSignedToken(message as Token)) {
            span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, 'unsigned_message')
            span.setAttribute(EnkakuAttributeKeys.AUTH_ALLOWED, false)
            throw new Error('Message is not signed')
          }
          const token = message as SignedToken
          opener = { issuer: normalizeDID(token.payload.iss) }
          let verified: VerifiedToken
          try {
            verified = await verifyMessageToken({
              token,
              cache:
                authenticated == null
                  ? cache
                  : {
                      async get(did) {
                        const doc = await cache.get(did)
                        if (did === opener.issuer) opener.document = doc
                        return doc
                      },
                      set(entry) {
                        if (entry.shortForm === opener.issuer) opener.document = entry.doc
                        return cache.set(entry)
                      },
                    },
              crypto: params.crypto,
              resolver: params.resolver,
              methods: params.methods,
            })
          } catch (cause) {
            const expired = EnkakuErrors.match(cause, 'TOKEN_EXPIRED')
            if (expired != null) {
              expiry = expiredTokenError(expired)
              throw cause
            }

            if (
              message.payload.typ !== 'request' ||
              !isDIDDocumentMissingError(cause) ||
              cause.shortForm !== normalizeDID(token.payload.iss)
            ) {
              throw cause
            }

            const { rid } = message.payload
            const error = new HandlerError(
              EnkakuErrors.params('DOCUMENT_MISSING', {
                message: 'Sender identity document missing',
              }),
            )
            span.setAttribute(EnkakuAttributeKeys.AUTH_ALLOWED, false)
            span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, 'document_missing')
            span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, formatErrorCode(error))
            span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
            span.end()
            logger.debug('missing sender document for request {rid}', { rid })
            call?.refuse(error)
            return
          }
          message = {
            header: verified.header,
            payload: verified.payload,
            signature: verified.signature,
            data: verified.data,
          } as unknown as TMessage
          if (message.payload.typ === 'request') {
            reply = Object.freeze({
              procedure: message.payload.prc,
              signatureVerified: true,
              shortIssuer:
                message.payload.doc === true &&
                typeof verified.payload.aud === 'string' &&
                normalizeDID(verified.payload.aud) === normalizeDID(params.serverID),
              jti: typeof verified.payload.jti === 'string' ? verified.payload.jti : undefined,
            })
            if (call != null) call.reply = reply
          }
          authenticated?.(opener)
          decision = await checkClientToken({
            serverID: params.serverID,
            rules: params.access,
            token: message as unknown as SignedToken,
            options: {
              verifyToken: params.verifyToken,
              cache: params.cache,
              crypto: params.crypto,
              resolver: params.resolver,
              methods: params.methods,
            },
          })
          const did = (message as unknown as SignedToken).payload.iss
          if (did != null) {
            span.setAttribute(EnkakuAttributeKeys.AUTH_DID, did)
          }
          span.setAttribute(EnkakuAttributeKeys.AUTH_ALLOWED, true)
        } catch (cause) {
          const did = isSignedToken(message as Token)
            ? (message as unknown as SignedToken).payload.iss
            : undefined
          if (did != null) {
            span.setAttribute(EnkakuAttributeKeys.AUTH_DID, did)
          }
          span.setAttribute(EnkakuAttributeKeys.AUTH_ALLOWED, false)
          if (!redacted && cause instanceof Error) {
            span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, cause.message)
          }

          const error =
            expiry ??
            new HandlerError(
              EnkakuErrors.params('ACCESS_DENIED', {
                cause,
                message: ServerErrors.match(cause, 'INVALID_AUDIENCE')
                  ? 'Invalid audience'
                  : 'Access denied',
              }),
            )
          recordSpanError(span, error, redacted)
          span.end()

          if (message.payload.typ !== 'event') {
            call?.refuse(error, reply)
          }
          emitHandlerError({ events, category: 'auth', error, payload: message.payload })
          return
        }

        if (!checkMessageEncryption(message)) {
          span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, 'encryption_required')
          span.setAttribute(
            EnkakuAttributeKeys.ERROR_CODE,
            formatErrorCode(EnkakuErrors.params('ENCRYPTION_REQUIRED')),
          )
          span.setAttribute(EnkakuAttributeKeys.ERROR_MESSAGE, 'Encryption required')
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'Encryption required' })
          span.end()
          handleEncryptionViolation({ message, reply, call })
          return
        }

        if (replay != null) {
          let replayResult: ReplayCheckResult
          try {
            replayResult = await checkReplay(message as unknown as SignedToken, replay)
          } catch (cause) {
            const error = new Error('Replay cache check failed', { cause })
            logFailure({ logger, redacted: redacting, message: 'replay cache check failed', cause })
            events.fire('transportError', { error })
            void disposer.dispose()
            return
          }
          if (!replayResult.ok) {
            span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, replayResult.reason)
            span.setAttribute(EnkakuAttributeKeys.AUTH_ALLOWED, false)
            const error = replayError(replayResult)
            recordSpanError(span, error, redacted)
            span.end()
            if (message.payload.typ !== 'event') {
              call?.refuse(error, reply)
            }
            emitHandlerError({ events, category: 'auth', error, payload: message.payload })
            return
          }
        }

        const handle = () => callback({ message, reply })
        return accept({
          call,
          message,
          span,
          run: () => {
            if (params.onInvocation != null) {
              return invokeHook({
                call,
                message,
                span,
                handle,
                eventRID,
                decision,
                reply,
                getTransportContext,
              })
            }

            processHandler({
              call,
              message,
              handle: wrapHandle({ span, handle, redacted }),
              eventRID,
              reply,
            })
          },
        })
      }

  async function handleNext() {
    let next: ReadableStreamReadResult<AnyClientMessageOf<Protocol>>
    try {
      next = await transport.read()
    } catch (cause) {
      const error = new Error('Transport read failed', { cause })
      logFailure({ logger, redacted: redacting, message: 'failed to read from transport', cause })
      events.fire('transportError', { error })
      await disposer.dispose()
      return
    }
    if (next.done) {
      await disposer.dispose()
      return
    }

    let raw: RawPayload
    try {
      raw = readRawPayload(next.value)
    } catch (cause) {
      trackFailedMessage({ cause, message: next.value, raw: {} })
      if (!disposer.signal.aborted) void handleNext()
      return
    }
    let call: Opening | undefined
    if (
      typeof raw.rid === 'string' &&
      (raw.typ === 'request' || raw.typ === 'channel' || raw.typ === 'stream')
    ) {
      let release: (() => void) | undefined
      try {
        release = transport.holdMessage?.(next.value)
      } catch (cause) {
        trackFailedMessage({ call: claim(raw.rid), cause, message: next.value, raw })
        if (!disposer.signal.aborted) void handleNext()
        return
      }
      if (transport.holdMessage != null && release == null) {
        logger.debug('dropped abandoned opening for {rid}', { rid: raw.rid })
        if (!disposer.signal.aborted) void handleNext()
        return
      }
      call = claim(raw.rid, release)
    }
    if (disposer.signal.aborted) {
      call?.finish()
      logger.warn('dropped message received while disposing', {
        typ: getKnownType(raw.typ),
      })
      return
    }

    try {
      const handled = handleMessage(next.value, call)
      if (handled != null) await handled
    } catch (cause) {
      trackFailedMessage({ message: next.value, raw, cause, call })
    }
    if (!disposer.signal.aborted) void handleNext()
  }

  type ReportFailedMessageParams = {
    call?: Opening
    cause: unknown
    message: unknown
    raw: RawPayload
  }

  function reportFailedMessage({
    call,
    cause,
    message,
    raw,
  }: ReportFailedMessageParams): Promise<void> | undefined {
    logFailure({
      logger,
      redacted:
        raw.typ === 'send' || raw.typ === 'abort'
          ? isRedactedMessage(raw)
          : isRedactedProcedure(raw.prc),
      message: 'failed to handle client message',
      cause,
    })
    const error = new HandlerError(
      EnkakuErrors.params('INVALID_MESSAGE', { message: INVALID_MESSAGE_TEXT, cause }),
    )
    events.fire('invalidMessage', { error, message })
    if (call != null && !call.started) return call.fail(error)
  }

  function trackFailedMessage(params: ReportFailedMessageParams): void {
    const failed = reportFailedMessage(params)
    const { rid } = params.raw
    if (failed == null || typeof rid !== 'string') return
    const prior = pending[rid]
    track(rid, prior == null ? failed : Promise.all([prior, failed]).then(() => {}))
  }

  function handleMessage(value: unknown, call?: Opening): void | Promise<void> {
    const msg = processMessage(value, call)
    if (msg instanceof Promise) return msg
    if (msg != null) {
      const msgSize = getMessageSize(msg.payload)
      if (msgSize > limiter.limits.maxMessageSize) {
        const error = new HandlerError(
          EnkakuErrors.params('MESSAGE_TOO_LARGE', { message: 'Message exceeds maximum size' }),
        )
        emitHandlerError({ events, category: 'limit', error, payload: msg.payload })
        return Promise.resolve(refuseFrame({ message: value, raw: msg.payload, error, call }))
      }
      switch (msg.payload.typ) {
        case 'abort': {
          return deliverInOrder(msg as ClientMessage<AbortCallPayload>, (message) => {
            const abortPayload = message.payload
            const abortRID = abortPayload.rid
            const controller = controllers[abortRID]
            if (controller == null) {
              invocationControllers.get(abortRID)?.abort(abortPayload.rsn)
              return
            }
            if (!controller.signal.aborted) controller.clientAborted = true
            abortRunningHandler(abortRID, abortPayload.rsn)
          })
        }
        case 'channel': {
          const message = msg as ChannelMessageOf<Protocol>
          track(
            message.payload.rid,
            process({
              call,
              message,
              handle: ({ message }) => {
                return handleChannel(call?.context ?? context, message)
              },
            }),
          )
          break
        }
        case 'event': {
          const message = msg as EventMessageOf<Protocol>
          const eventRID = runtime.getRandomID()
          track(
            eventRID,
            process({
              call,
              message,
              handle: ({ message }) => handleEvent(context, message),
              eventRID,
            }),
          )
          break
        }
        case 'request': {
          const message = msg as unknown as RequestMessageOf<Protocol>
          track(
            message.payload.rid,
            process({
              call,
              message,
              handle: ({ message, reply }) => {
                return handleRequest({ context: call?.context ?? context, message, reply })
              },
            }),
          )
          break
        }
        case 'send': {
          const send = msg as ClientMessage<SendCallPayload<string, unknown>>
          return deliverInOrder(send, (message) => {
            const sendPayload = message.payload
            const sendRID = sendPayload.rid
            const controller = controllers[sendRID] as ChannelController | undefined
            if (controller == null) {
              logger.debug('received send for unknown channel {rid}', { rid: sendRID })
              return
            }
            if (!('writer' in controller) || sendPayload.prc !== controller.procedure) {
              void reportInvalidMessage({
                message,
                raw: sendPayload,
                verified: true,
                cause: new Error('Send procedure does not match the channel procedure'),
                redacted: isRedactedMessage(sendPayload),
              })
              return
            }
            const redacted = isRedactedMessage(sendPayload)
            controller.writer.write(sendPayload.val).catch((cause) => {
              const error = new Error('Failed to write to channel', { cause })
              if (redacted) {
                logger.debug('failed to write send value to channel {rid}: {name}', {
                  rid: sendRID,
                  name: getErrorName(cause),
                })
              } else {
                logger.debug('failed to write send value to channel {rid}', {
                  rid: sendRID,
                  cause,
                })
              }
              events.fire('writeFailed', { error, rid: sendRID })
            })
          })
        }
        case 'stream': {
          const message = msg as unknown as StreamMessageOf<Protocol>
          track(
            message.payload.rid,
            process({
              call,
              message,
              handle: ({ message }) => handleStream(call?.context ?? context, message),
            }),
          )
          break
        }
        default: {
          const { typ } = msg.payload as RawPayload
          logger.debug('received message with unknown type {name}', {
            name: typeof typ === 'string' ? typ.slice(0, 128) : typeof typ,
          })
        }
      }
    }
  }
  void handleNext()

  return disposer.disposed
}

type HandlingTransport<Protocol extends ProtocolDefinition> = {
  done: Promise<void>
  transport: ServerTransportOf<Protocol>
}

export type ServerAccessOptions =
  | { identity?: undefined; requireAuth: false; accessRules?: never }
  | { identity: Identity; accessRules?: AccessRules }

export type RedactProcedures = Array<string> | ((procedure: string) => boolean)

function toRedactPredicate(
  redact: RedactProcedures | undefined,
): ((procedure: string) => boolean) | undefined {
  if (redact == null) {
    return undefined
  }
  if (typeof redact === 'function') {
    return (procedure) => {
      try {
        return redact(procedure)
      } catch {
        return true
      }
    }
  }
  const procedures = new Set(redact)
  return (procedure) => procedures.has(procedure)
}

export type ServerBaseParams<Protocol extends ProtocolDefinition> = {
  cache?: DIDCache
  encryptionPolicy?: EncryptionPolicy
  runtime?: Runtime
  handlers: ProcedureHandlers<Protocol>
  limits?: Partial<ResourceLimits>
  logger?: Logger
  onInvocation?: InvocationHook
  protocol?: Protocol
  redactProcedures?: RedactProcedures
  replay?: ReplayOptions
  signReply?: boolean | ((procedure: string) => boolean)
  omitSignedData?: boolean
  crypto?: CryptoProvider
  resolver?: DIDResolver
  methods?: MethodRegistry
  tracer?: Tracer
  signal?: AbortSignal
  streamHighWaterMark?: number
  transports?: Array<ServerTransportOf<Protocol>>
  verifyToken?: VerifyTokenHook
}

export type ServerParams<Protocol extends ProtocolDefinition> = ServerBaseParams<Protocol> &
  ServerAccessOptions

export type HandleOptions = {
  onInvocation?: InvocationHook
  accessRules?: false | AccessRules
  logger?: Logger
  verifyToken?: VerifyTokenHook
}

export class Server<Protocol extends ProtocolDefinition> extends Disposer {
  #abortController: AbortController
  #accessControl: AccessControlParams
  #cache: DIDCache
  #crypto?: CryptoProvider
  #resolver?: DIDResolver
  #methods?: MethodRegistry
  #events: ServerEmitter
  #runtime: Runtime
  #handlers: ProcedureHandlers<Protocol>
  #handling: Array<HandlingTransport<Protocol>> = []
  #limiter: ResourceLimiter
  #onInvocation?: InvocationHook
  #logger: Logger
  #redact?: (procedure: string) => boolean
  #replay: ResolvedReplay | null
  #tracer: Tracer
  #identity?: SigningIdentity
  #omitSignedData: boolean
  #signReply?: boolean | ((procedure: string) => boolean)
  #streamHighWaterMark: number
  #validator?: Validator<AnyClientMessageOf<Protocol>>

  constructor(params: ServerParams<Protocol>) {
    if (params.signReply && (params.identity == null || !isSigningIdentity(params.identity))) {
      throw new ReplySigningIdentityError()
    }
    const streamHighWaterMark = params.streamHighWaterMark ?? 1
    if (!Number.isSafeInteger(streamHighWaterMark) || streamHighWaterMark <= 0) {
      throw new RangeError('streamHighWaterMark must be a positive finite integer')
    }
    super({
      dispose: async (reason?: unknown) => {
        try {
          await this.#events.emit('disposing', { reason })
        } catch (cause) {
          logListenerError({
            logger: this.#logger,
            redacted: this.#redact != null,
            event: 'disposing',
            cause,
          })
        }

        this.#abortController.abort()

        const cleanupTimeout = this.#limiter.limits.cleanupTimeoutMs

        let gracefulTimer: ReturnType<typeof setTimeout> | undefined
        let gracefulDone: boolean
        try {
          gracefulDone = await Promise.race([
            Promise.all(
              this.#handling.map(async (handling) => {
                await handling.done
                await handling.transport.dispose()
              }),
            ).then(() => true),
            new Promise<boolean>((resolve) => {
              gracefulTimer = setTimeout(() => resolve(false), cleanupTimeout)
            }),
          ])
        } finally {
          clearTimeout(gracefulTimer)
        }

        if (!gracefulDone) {
          let forceTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              Promise.all(
                [...this.#handling].map((handling) => handling.transport.dispose().catch(() => {})),
              ),
              new Promise<void>((resolve) => {
                forceTimer = setTimeout(resolve, cleanupTimeout)
              }),
            ])
          } finally {
            clearTimeout(forceTimer)
          }
        }

        try {
          await this.#events.emit('disposed', { reason })
        } catch (cause) {
          logListenerError({
            logger: this.#logger,
            redacted: this.#redact != null,
            event: 'disposed',
            cause,
          })
        }
      },
      onDisposeError: (cause) => {
        logFailure({
          logger: this.#logger,
          redacted: this.#redact != null,
          message: 'failed to dispose server',
          cause,
        })
      },
      signal: params.signal,
    })
    this.#identity =
      params.identity != null && isSigningIdentity(params.identity) ? params.identity : undefined
    this.#omitSignedData = params.omitSignedData ?? false
    this.#signReply = params.signReply
    this.#abortController = new AbortController()
    this.#runtime = params.runtime ?? createRuntime()
    this.#onInvocation = params.onInvocation
    this.#redact = toRedactPredicate(params.redactProcedures)
    this.#handlers = params.handlers
    this.#streamHighWaterMark = streamHighWaterMark
    this.#cache = params.cache ?? createInMemoryDIDCache()
    this.#crypto = params.crypto
    this.#resolver = params.resolver
    this.#methods = params.methods
    const serverID = params.identity?.id
    this.#logger =
      params.logger ??
      getLogger(['enkaku', 'server'], { serverID: serverID ?? this.#runtime.getRandomID() })
    this.#events = new ServerEventEmitter({
      logger: this.#logger,
      redacted: this.#redact != null,
    })
    this.#tracer = params.tracer ?? defaultTracer

    const accessRules = (params as { accessRules?: AccessRules }).accessRules

    if (serverID == null) {
      if (accessRules != null) {
        throw new Error('Invalid server parameters: "accessRules" requires "identity"')
      }
      if ((params as { requireAuth?: boolean }).requireAuth !== false) {
        throw new Error(
          'Invalid server parameters: a server without "identity" must explicitly pass "requireAuth: false" to disable authentication',
        )
      }
      this.#accessControl = {
        requireAuth: false,
        access: {},
        encryptionPolicy: params.encryptionPolicy,
        verifyToken: params.verifyToken,
        cache: this.#cache,
        crypto: this.#crypto,
        resolver: this.#resolver,
        methods: this.#methods,
      }
    } else {
      this.#accessControl = {
        requireAuth: true,
        serverID,
        access: accessRules ?? {},
        encryptionPolicy: params.encryptionPolicy,
        verifyToken: params.verifyToken,
        cache: this.#cache,
        crypto: this.#crypto,
        resolver: this.#resolver,
        methods: this.#methods,
      }
    }

    this.#replay = resolveReplay(params.replay, this.#accessControl.requireAuth)

    this.#limiter = createResourceLimiter(params.limits)

    if (params.protocol != null) {
      this.#validator = createValidator(createClientMessageSchema(params.protocol), {
        allErrors: false,
      })
    } else {
      this.#logger.warn(
        'No protocol provided: message validation is disabled. Pass a protocol definition to enable runtime type checking.',
      )
    }

    for (const transport of params.transports ?? []) {
      this.handle(transport).catch((cause) => {
        if (this.#redact == null) {
          this.#logger.error('failed to handle transport', { cause })
        } else {
          this.#logger.error('failed to handle transport: {name}', { name: getErrorName(cause) })
        }
      })
    }
  }

  get activeTransportsCount(): number {
    return this.#handling.length
  }

  get events(): ServerEmitter {
    return this.#events
  }

  handle(transport: ServerTransportOf<Protocol>, options: HandleOptions = {}): Promise<void> {
    const accessRulesOverride = options.accessRules
    const logger =
      options.logger ??
      this.#logger.getChild('handler').with({ transportID: this.#runtime.getRandomID() })

    const encryptionPolicy = this.#accessControl.encryptionPolicy

    let accessControl: AccessControlParams
    if (accessRulesOverride === false) {
      accessControl = {
        requireAuth: false,
        access: this.#accessControl.access ?? {},
        encryptionPolicy,
        verifyToken: options.verifyToken ?? this.#accessControl.verifyToken,
        cache: this.#cache,
        crypto: this.#crypto,
        resolver: this.#resolver,
        methods: this.#methods,
      }
    } else if (accessRulesOverride != null) {
      const serverID = this.#accessControl.serverID
      if (serverID == null) {
        return Promise.reject(
          new Error('Server identity is required to enable access control on transport'),
        )
      }
      accessControl = {
        requireAuth: true,
        serverID,
        access: accessRulesOverride,
        encryptionPolicy,
        verifyToken: options.verifyToken ?? this.#accessControl.verifyToken,
        cache: this.#cache,
        crypto: this.#crypto,
        resolver: this.#resolver,
        methods: this.#methods,
      }
    } else {
      accessControl = {
        ...this.#accessControl,
        verifyToken: options.verifyToken ?? this.#accessControl.verifyToken,
      }
    }

    const done = handleMessages<Protocol>({
      events: this.#events,
      handlers: this.#handlers,
      limiter: this.#limiter,
      logger,
      onInvocation: options.onInvocation ?? this.#onInvocation,
      redact: this.#redact,
      identity: this.#identity,
      signReply: this.#signReply,
      omitSignedData: this.#omitSignedData,
      replay: this.#replay,
      runtime: this.#runtime,
      signal: this.#abortController.signal,
      streamHighWaterMark: this.#streamHighWaterMark,
      tracer: this.#tracer,
      transport,
      validator: this.#validator,
      ...accessControl,
    })
    const handling: HandlingTransport<Protocol> = { done, transport }
    this.#handling.push(handling)

    const transportID = this.#runtime.getRandomID()
    this.#events.fire('transportAdded', { transportID })
    logger.info('added')
    return done.then(() => {
      const index = this.#handling.indexOf(handling)
      if (index !== -1) {
        this.#handling.splice(index, 1)
      }
      logger.info('done')
      this.#events.fire('transportRemoved', { transportID })
    })
  }
}

export type ServeParams<Protocol extends ProtocolDefinition> = Omit<
  ServerBaseParams<Protocol>,
  'transports'
> & {
  transport: ServerTransportOf<Protocol>
} & ServerAccessOptions

export function serve<Protocol extends ProtocolDefinition>(
  params: ServeParams<Protocol>,
): Server<Protocol> {
  const { transport, ...rest } = params
  return new Server<Protocol>({ ...rest, transports: [transport] } as ServerParams<Protocol>)
}
