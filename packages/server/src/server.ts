import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import {
  type AbortCallPayload,
  type AnyClientMessageOf,
  type AnyServerPayloadOf,
  type ClientMessage,
  createClientMessageSchema,
  ErrorCodes,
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
  verifyToken,
} from '@kokuin/token'
import { DisposeInterruption, Disposer, defer } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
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
import { type CallOpener, verifyCallMessage } from './call-message.js'
import { HandlerError, InvocationRejectedError, ReplySigningIdentityError } from './error.js'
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
  ServerEvents,
} from './types.js'
import { emitHandlerError, getErrorName, isRedacted } from './utils.js'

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

function recordSpanError(span: Span, error: Error, redacted: boolean): void {
  const message = redacted ? REDACTED_ERROR_MESSAGE : error.message
  span.setAttribute(EnkakuAttributeKeys.ERROR_MESSAGE, message)
  span.setStatus({ code: SpanStatusCode.ERROR, message })
  if (redacted) {
    const code = (error as { code?: unknown }).code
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
  const running: Record<string, Promise<void>> = Object.create(null)
  const pending: Record<string, Promise<void>> = Object.create(null)

  const cache = params.cache ?? createInMemoryDIDCache()
  type ActiveOpener = CallOpener & { handler?: Promise<void> }
  const openers: Record<string, ActiveOpener> = Object.create(null)
  const authenticating: Record<string, Promise<void>> = Object.create(null)

  function releaseOpener(rid: string, opener: ActiveOpener) {
    if (openers[rid] === opener) delete openers[rid]
  }

  type RawPayload = { prc?: unknown; rid?: unknown; typ?: unknown }

  function isRedactedMessage(raw: RawPayload): boolean {
    if (params.redact == null) {
      return false
    }
    const { rid, prc: procedure, typ } = raw
    const live = typeof rid === 'string' ? controllers[rid]?.procedure : undefined
    if (live != null) {
      return isRedacted(context, live)
    }
    if (typeof rid === 'string' && (typ === 'send' || typ === 'abort') && rid in pending) {
      return true
    }
    if (typeof procedure !== 'string' || !Object.hasOwn(handlers, procedure)) {
      return true
    }
    return isRedacted(context, procedure)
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

  async function authenticateLater<P extends LaterPayload>(
    message: ClientMessage<P>,
  ): Promise<SignedToken | undefined> {
    const { rid, typ } = message.payload
    await authenticating[rid]
    let verified: SignedToken
    try {
      if (!isSignedToken(message as Token)) {
        throw new Error(
          typ === 'abort' ? 'Abort message must be signed' : 'Channel send message must be signed',
        )
      }
      verified = await verifyCallMessage({
        token: message as SignedToken,
        opener: openers[rid],
        cache,
        crypto: params.crypto,
        resolver: params.resolver,
        methods: params.methods,
      })
    } catch (cause) {
      if (disposer.signal.aborted) return
      const error = new HandlerError({
        cause,
        code: ErrorCodes.ACCESS_DENIED,
        message: (cause as Error).message ?? 'Access denied',
      })
      context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid })
      emitHandlerError(events, 'auth', error, message.payload)
      return
    }
    if (replay != null) {
      let result: ReplayCheckResult
      try {
        result = await checkReplay(verified, replay)
      } catch (cause) {
        const error = new Error('Replay cache check failed', { cause })
        logger.warn('replay cache check failed', { cause })
        events.emit('transportError', { error })
        void disposer.dispose()
        return
      }
      if (disposer.signal.aborted) return
      if (!result.ok) {
        rejectReplay(rid, message.payload)
        return
      }
    }
    return verified
  }

  async function deliverInOrder<P extends LaterPayload>(
    message: ClientMessage<P>,
    deliver: (message: ClientMessage<P>, issuer?: string) => void,
  ): Promise<void> {
    const { payload } = message
    const { rid } = payload
    const verified = params.requireAuth ? await authenticateLater(message) : undefined
    if (disposer.signal.aborted || (params.requireAuth && verified == null)) return

    const prior = pending[rid]
    const run = () => {
      try {
        deliver(verified == null ? message : (verified as ClientMessage<P>), verified?.payload.iss)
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
    track(rid, prior == null ? run() : prior.then(run, run))
  }
  const encoder = new TextEncoder()

  function rejectReplay(rid: string, payload: { typ: string } & Record<string, unknown>): void {
    const error = new HandlerError({
      code: ErrorCodes.REPLAY_DETECTED,
      message: 'Replay detected',
    })
    context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid })
    emitHandlerError(events, 'auth', error, payload)
  }

  function abortRunningHandler(rid: string, reason: unknown): void {
    invocationControllers.get(rid)?.abort(reason)
    const controller = controllers[rid]
    if (controller == null) {
      return
    }
    controller.abort(reason)
    events.emit('handlerAbort', { rid, reason })
  }

  const unsubscribeRequestAborted = transport.events.on('requestAborted', ({ rid, reason }) => {
    abortRunningHandler(rid, reason)
  })

  const cleanupInterval = setInterval(
    () => {
      const expired = limiter.getExpiredControllers()
      for (const rid of expired) {
        const controller = controllers[rid]
        if (controller != null) {
          const opener = openers[rid]
          if (opener?.handler != null && opener.handler === running[rid]) releaseOpener(rid, opener)
          controller.abort('Timeout')
          events.emit('handlerAbort', { rid, reason: 'Timeout' })
          const error = new HandlerError({
            code: ErrorCodes.TIMEOUT,
            message: 'Request timeout',
          })
          if ('sendTimeout' in controller && controller.sendTimeout != null) {
            void controller.sendTimeout()
          } else {
            context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid })
          }
          events.emit('handlerTimeout', { rid })
          limiter.removeController(rid)
          limiter.releaseHandler()
          delete controllers[rid]
          delete running[rid]
        } else {
          limiter.removeController(rid)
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
        events.emit('handlerAbort', { rid, reason: interruption })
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
    signal,
  })

  type ReportInvalidMessageParams = {
    message: unknown
    raw: RawPayload
    cause: Error
    redacted: boolean
  }

  function reportInvalidMessage(report: ReportInvalidMessageParams): void {
    const { message, raw, cause, redacted } = report
    if (redacted) {
      const live = typeof raw.rid === 'string' ? controllers[raw.rid]?.procedure : undefined
      const known =
        typeof raw.prc === 'string' && Object.hasOwn(handlers, raw.prc) ? raw.prc : undefined
      const properties: Record<string, string> = {}
      if (typeof raw.typ === 'string') properties.type = raw.typ
      if (typeof raw.rid === 'string') properties.rid = raw.rid
      if ((live ?? known) != null) properties.procedure = (live ?? known) as string
      logger.debug('received invalid {type} message with ID {rid}', properties)
    } else {
      logger.debug('received invalid message', { error: cause })
    }
    events.emit('invalidMessage', {
      error: new Error('Invalid protocol message', { cause }),
      message,
    })
    const { rid, typ } = raw
    if (
      typeof rid === 'string' &&
      (typ === 'request' || typ === 'stream' || typ === 'channel' || typ === 'send')
    ) {
      const error = new HandlerError({
        code: ErrorCodes.INVALID_MESSAGE,
        message: 'Invalid protocol message',
      })
      context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid })
    }
  }

  const processMessage = validator
    ? (message: unknown) => {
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
              : result.message,
          })
          validationSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'Validation failed' })
          validationSpan.end()

          reportInvalidMessage({ message, raw, cause: result, redacted })
          return null
        }
        return (result as StandardSchemaV1.SuccessResult<AnyClientMessageOf<Protocol>>).value
      }
    : (message: unknown) => message as AnyClientMessageOf<Protocol>

  type ProcessHandlerParams = {
    message: ProcessMessageOf<Protocol>
    handle: () => Error | Promise<void>
    eventRID?: string
    reply?: ReplyMetadata
  }

  function processHandler({ message, handle, eventRID, reply }: ProcessHandlerParams) {
    const rid = message.payload.typ === 'event' ? (eventRID as string) : message.payload.rid

    const procedure = (message.payload as Record<string, unknown>).prc as string | undefined
    const longLived = procedure != null && limiter.limits.longLivedProcedures.includes(procedure)

    if (!limiter.canAddController()) {
      const error = new HandlerError({
        code: ErrorCodes.CONTROLLER_LIMIT,
        message: 'Server controller limit reached',
      })
      if (message.payload.typ !== 'event') {
        context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid, reply })
      }
      emitHandlerError(events, 'limit', error, message.payload)
      return
    }

    if (!longLived && limiter.activeHandlers >= limiter.limits.maxConcurrentHandlers) {
      const error = new HandlerError({
        code: ErrorCodes.HANDLER_LIMIT,
        message: 'Server handler limit reached',
      })
      if (message.payload.typ !== 'event') {
        context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid, reply })
      }
      emitHandlerError(events, 'limit', error, message.payload)
      return
    }

    limiter.addController(rid, longLived)
    limiter.acquireHandler(longLived)

    events.emit('handlerStart', {
      rid,
      procedure: (message.payload as Record<string, unknown>).prc as string,
      type: message.payload.typ as string,
    })

    const returned = handle()
    if (returned instanceof Error) {
      limiter.removeController(rid)
      limiter.releaseHandler(longLived)
      const error = HandlerError.from(returned, { code: ErrorCodes.HANDLER_ERROR })
      if (message.payload.typ !== 'event') {
        context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid, reply })
      }
      emitHandlerError(events, 'handler', error, message.payload)
    } else {
      running[rid] = returned
      returned
        .then(() => {
          events.emit('handlerEnd', {
            rid,
            procedure: (message.payload as Record<string, unknown>).prc as string,
          })
          if (running[rid] === returned) {
            limiter.removeController(rid)
            limiter.releaseHandler(longLived)
            delete running[rid]
          }
        })
        .catch((err: unknown) => {
          events.emit('handlerEnd', {
            rid,
            procedure: (message.payload as Record<string, unknown>).prc as string,
          })
          if (running[rid] === returned) {
            limiter.removeController(rid)
            limiter.releaseHandler(longLived)
            delete running[rid]
          }
          emitHandlerError(
            events,
            'handler',
            HandlerError.from(err, { code: ErrorCodes.HANDLER_ERROR }),
            message.payload,
          )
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
    message: ProcessMessageOf<Protocol>
    reply?: ReplyMetadata
  }

  function handleEncryptionViolation({ message, reply }: HandleEncryptionViolationParams): void {
    const error = new HandlerError({
      code: ErrorCodes.ENCRYPTION_REQUIRED,
      message: 'Encryption required but message is not encrypted',
    })
    if (message.payload.typ !== 'event') {
      context.send(error.toPayload(message.payload.rid) as AnyServerPayloadOf<Protocol>, {
        rid: message.payload.rid,
        reply,
      })
    }
    emitHandlerError(events, 'encryption', error, message.payload)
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
          if ('code' in handlerResult) {
            handlerSpan.setAttribute(
              EnkakuAttributeKeys.ERROR_CODE,
              (handlerResult as Record<string, unknown>).code as string,
            )
          }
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
            if ('code' in err) {
              handlerSpan.setAttribute(
                EnkakuAttributeKeys.ERROR_CODE,
                (err as Record<string, unknown>).code as string,
              )
            }
            recordSpanError(handlerSpan, err, redacted)
            handlerSpan.end()
          })

        return handlerResult
      })

      if (result instanceof Error) {
        if ('code' in result) {
          span.setAttribute(
            EnkakuAttributeKeys.ERROR_CODE,
            (result as Record<string, unknown>).code as string,
          )
        }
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
          if ('code' in err) {
            span.setAttribute(
              EnkakuAttributeKeys.ERROR_CODE,
              (err as Record<string, unknown>).code as string,
            )
          }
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
      const error = new HandlerError({
        cause,
        code: rejected ? cause.code : ErrorCodes.HANDLER_ERROR,
        message: rejected ? cause.message : 'Invocation hook failed',
      })
      if (!rejected) {
        if (redacted) {
          logger.warn('invocation hook failed for {procedure}: {name}', {
            procedure: payload.prc,
            rid,
            name: getErrorName(cause),
          })
        } else {
          logger.warn('invocation hook failed', { cause })
        }
      }
      span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, error.code)
      recordSpanError(span, error, redacted)
      span.end()
      if (payload.typ !== 'event') {
        context.send(error.toPayload(payload.rid) as AnyServerPayloadOf<Protocol>, {
          rid: payload.rid,
          reply,
        })
      }
      emitHandlerError(events, 'invocation', error, payload)
      return
    } finally {
      if (invocationControllers.get(rid) === controller) invocationControllers.delete(rid)
    }
    if (invocationSignal.aborted) {
      span.end()
      return
    }
    processHandler({ message, handle: wrapHandle({ span, handle, redacted }), eventRID, reply })
  }

  type HandleVerifiedMessageParams<TMessage extends ProcessMessageOf<Protocol>> = {
    message: TMessage
    reply?: ReplyMetadata
  }

  type ProcessParams<TMessage extends ProcessMessageOf<Protocol>> = {
    message: TMessage
    authenticated?: (opener: CallOpener) => void
    handle: (params: HandleVerifiedMessageParams<TMessage>) => Error | Promise<void>
    eventRID?: string
  }

  function process<TMessage extends ProcessMessageOf<Protocol>>(input: ProcessParams<TMessage>) {
    const { payload } = input.message
    if (!params.requireAuth || payload.typ === 'event') return processOpening(input)

    const { rid } = payload
    const gate = defer<void>()
    const priorAuth = authenticating[rid]
    const ready = priorAuth == null ? gate.promise : priorAuth.then(() => gate.promise)
    authenticating[rid] = ready
    void ready.then(() => {
      if (authenticating[rid] === ready) delete authenticating[rid]
    })
    let opener: ActiveOpener | undefined
    const release = () => {
      if (opener != null) releaseOpener(rid, opener)
    }
    const result = processOpening({
      ...input,
      authenticated: (verified) => {
        opener = verified
        openers[rid] ??= verified
        gate.resolve()
      },
      handle: (args) => {
        const handler = input.handle(args)
        if (opener != null && handler instanceof Promise) {
          opener.handler = handler
          openers[rid] = opener
          void handler.then(release, release)
        }
        return handler
      },
    })
    const opening = Promise.resolve(result).finally(() => {
      if (opener == null) gate.resolve()
      else if (opener.handler == null) release()
    })
    // A refused duplicate must not disconnect pending delivery from the original hook.
    const prior = pending[rid]
    return prior == null ? opening : Promise.allSettled([prior, opening]).then(() => {})
  }

  const processOpening = !params.requireAuth
    ? <TMessage extends ProcessMessageOf<Protocol>>({
        message,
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
          span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, 'EK_ENCRYPTION')
          span.setAttribute(EnkakuAttributeKeys.ERROR_MESSAGE, 'Encryption required')
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'Encryption required' })
          span.end()
          handleEncryptionViolation({ message })
          return
        }

        if (params.onInvocation != null) {
          return invokeHook({ message, span, handle, eventRID, getTransportContext })
        }
        processHandler({
          message,
          handle: wrapHandle({ span, handle, redacted: isRedacted(context, message.payload.prc) }),
          eventRID,
        })
      }
    : async <TMessage extends ProcessMessageOf<Protocol>>({
        authenticated,
        message,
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
            verified = await verifyToken({
              keyPurpose: 'write',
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
            if (
              message.payload.typ !== 'request' ||
              !isDIDDocumentMissingError(cause) ||
              cause.shortForm !== normalizeDID(token.payload.iss)
            ) {
              throw cause
            }

            const { rid } = message.payload
            const error = new HandlerError({
              code: ErrorCodes.DOCUMENT_MISSING,
              message: 'Sender identity document missing',
            })
            span.setAttribute(EnkakuAttributeKeys.AUTH_ALLOWED, false)
            span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, 'document_missing')
            span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, error.code)
            span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
            span.end()
            logger.debug('missing sender document for request {rid}', { rid })
            context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid })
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
          }
          // Later messages need the verified document, but delivery still waits for access.
          authenticated?.(opener)
          decision = await checkClientToken(
            params.serverID,
            params.access,
            message as unknown as SignedToken,
            {
              verifyToken: params.verifyToken,
              cache: params.cache,
              crypto: params.crypto,
              resolver: params.resolver,
              methods: params.methods,
            },
          )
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
          if (!redacted && !(cause as Error).message?.includes('unsigned')) {
            span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, (cause as Error).message)
          }

          const error = new HandlerError({
            cause,
            code: ErrorCodes.ACCESS_DENIED,
            message: (cause as Error).message ?? 'Access denied',
          })
          span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, error.code)
          recordSpanError(span, error, redacted)
          span.end()

          if (message.payload.typ !== 'event') {
            context.send(error.toPayload(message.payload.rid) as AnyServerPayloadOf<Protocol>, {
              rid: message.payload.rid,
              reply,
            })
          }
          emitHandlerError(events, 'auth', error, message.payload)
          return
        }

        if (!checkMessageEncryption(message)) {
          span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, 'encryption_required')
          span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, 'EK_ENCRYPTION')
          span.setAttribute(EnkakuAttributeKeys.ERROR_MESSAGE, 'Encryption required')
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'Encryption required' })
          span.end()
          handleEncryptionViolation({ message, reply })
          return
        }

        if (replay != null) {
          let replayResult: ReplayCheckResult
          try {
            replayResult = await checkReplay(message as unknown as SignedToken, replay)
          } catch (cause) {
            const error = new Error('Replay cache check failed', { cause })
            logger.warn('replay cache check failed', { cause })
            events.emit('transportError', { error })
            void disposer.dispose()
            return
          }
          if (!replayResult.ok) {
            span.setAttribute(EnkakuAttributeKeys.AUTH_REASON, replayResult.reason)
            span.setAttribute(EnkakuAttributeKeys.AUTH_ALLOWED, false)
            const error = new HandlerError({
              code: ErrorCodes.REPLAY_DETECTED,
              message: 'Replay detected',
            })
            span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, error.code)
            recordSpanError(span, error, redacted)
            span.end()
            if (message.payload.typ !== 'event') {
              context.send(error.toPayload(message.payload.rid) as AnyServerPayloadOf<Protocol>, {
                rid: message.payload.rid,
                reply,
              })
            }
            emitHandlerError(events, 'auth', error, message.payload)
            return
          }
        }

        const handle = () => callback({ message, reply })
        if (params.onInvocation != null) {
          await invokeHook({
            message,
            span,
            handle,
            eventRID,
            decision,
            reply,
            getTransportContext,
          })
          return
        }

        processHandler({ message, handle: wrapHandle({ span, handle, redacted }), eventRID, reply })
      }

  async function handleNext() {
    let next: ReadableStreamReadResult<AnyClientMessageOf<Protocol>>
    try {
      next = await transport.read()
    } catch (cause) {
      const error = new Error('Transport read failed', { cause })
      logger.warn('failed to read from transport', { cause })
      events.emit('transportError', { error })
      await disposer.dispose()
      return
    }
    if (next.done) {
      await disposer.dispose()
      return
    }

    if (disposer.signal.aborted) {
      logger.warn('dropped message received while disposing', {
        typ: (next.value as { payload?: { typ?: unknown } }).payload?.typ,
      })
      return
    }

    const msg = processMessage(next.value)
    if (msg != null) {
      const msgSize = encoder.encode(JSON.stringify(msg.payload)).byteLength
      if (msgSize > limiter.limits.maxMessageSize) {
        const error = new HandlerError({
          code: ErrorCodes.MESSAGE_TOO_LARGE,
          message: 'Message exceeds maximum size',
        })
        if ('rid' in msg.payload && msg.payload.rid != null) {
          const rid = msg.payload.rid as string
          context.send(error.toPayload(rid) as AnyServerPayloadOf<Protocol>, { rid })
        }
        emitHandlerError(events, 'limit', error, msg.payload)
        handleNext()
        return
      }
      switch (msg.payload.typ) {
        case 'abort': {
          await deliverInOrder(msg as ClientMessage<AbortCallPayload>, (message, abortIssuer) => {
            const abortPayload = message.payload
            const abortRID = abortPayload.rid
            const controller = controllers[abortRID]
            if (controller == null) {
              return
            }
            if (abortIssuer != null) {
              if (
                controller.issuer != null &&
                normalizeDID(abortIssuer) !== normalizeDID(controller.issuer)
              ) {
                const error = new HandlerError({
                  code: ErrorCodes.ACCESS_DENIED,
                  message: 'Abort issuer does not match owner',
                })
                context.send(error.toPayload(abortRID) as AnyServerPayloadOf<Protocol>, {
                  rid: abortRID,
                })
                emitHandlerError(events, 'auth', error, abortPayload)
                return
              }
            }
            if (!controller.signal.aborted) controller.clientAborted = true
            abortRunningHandler(abortRID, abortPayload.rsn)
          })
          break
        }
        case 'channel': {
          const message = msg as ChannelMessageOf<Protocol>
          track(
            message.payload.rid,
            process({
              message,
              handle: ({ message }) => {
                return handleChannel(context, message)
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
              message,
              handle: ({ message, reply }) => {
                return handleRequest({ context, message, reply })
              },
            }),
          )
          break
        }
        case 'send': {
          const send = msg as ClientMessage<SendCallPayload<string, unknown>>
          await deliverInOrder(send, (message, sendIssuer) => {
            const sendPayload = message.payload
            const sendRID = sendPayload.rid
            const controller = controllers[sendRID] as ChannelController | undefined
            if (controller == null) {
              logger.debug('received send for unknown channel {rid}', { rid: sendRID })
              return
            }
            if (sendIssuer != null) {
              if (
                controller.issuer != null &&
                normalizeDID(sendIssuer) !== normalizeDID(controller.issuer)
              ) {
                const error = new HandlerError({
                  code: ErrorCodes.ACCESS_DENIED,
                  message: 'Send issuer does not match channel owner',
                })
                context.send(error.toPayload(sendRID) as AnyServerPayloadOf<Protocol>, {
                  rid: sendRID,
                })
                emitHandlerError(events, 'auth', error, sendPayload)
                return
              }
            }
            if (!('writer' in controller) || sendPayload.prc !== controller.procedure) {
              reportInvalidMessage({
                message,
                raw: sendPayload,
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
              events.emit('writeFailed', { error, rid: sendRID })
            })
          })
          break
        }
        case 'stream': {
          const message = msg as unknown as StreamMessageOf<Protocol>
          track(
            message.payload.rid,
            process({
              message,
              handle: ({ message }) => handleStream(context, message),
            }),
          )
          break
        }
      }
    }

    if (!disposer.signal.aborted) handleNext()
  }
  handleNext()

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
        await this.#events.emit('disposing', { reason })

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

        await this.#events.emit('disposed', { reason })
      },
      signal: params.signal,
    })
    this.#identity =
      params.identity != null && isSigningIdentity(params.identity) ? params.identity : undefined
    this.#omitSignedData = params.omitSignedData ?? false
    this.#signReply = params.signReply
    this.#abortController = new AbortController()
    this.#events = new EventEmitter<ServerEvents>()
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
      this.#validator = createValidator(createClientMessageSchema(params.protocol))
    } else {
      this.#logger.warn(
        'No protocol provided: message validation is disabled. Pass a protocol definition to enable runtime type checking.',
      )
    }

    for (const transport of params.transports ?? []) {
      this.handle(transport)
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
    this.#events.emit('transportAdded', { transportID })
    logger.info('added')
    return done.then(() => {
      const index = this.#handling.indexOf(handling)
      if (index !== -1) {
        this.#handling.splice(index, 1)
      }
      logger.info('done')
      this.#events.emit('transportRemoved', { transportID })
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
