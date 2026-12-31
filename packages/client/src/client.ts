import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import type {
  AnyClientMessageOf,
  AnyClientPayloadOf,
  AnyProcedureDefinition,
  AnyRequestProcedureDefinition,
  AnyServerMessageOf,
  ChannelProcedureDefinition,
  ClientTransportOf,
  DataOf,
  EventProcedureDefinition,
  ProtocolDefinition,
  RequestProcedureDefinition,
  RequestType,
  ReturnOf,
  ServerMessage,
  StreamProcedureDefinition,
  UnknownReplyPayload,
} from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import type { CryptoProvider } from '@kokuin/crypto'
import {
  createUnsignedToken,
  type DIDDoc,
  type Identity,
  isSigningIdentity,
  normalizeDID,
} from '@kokuin/token'
import { Disposer, defer } from '@sozai/async'
import { b64uToUTF, toB64U } from '@sozai/codec'
import { formatErrorCode } from '@sozai/error'
import { EventEmitter } from '@sozai/event'
import { readJSON } from '@sozai/json'
import { getLogger, type Logger } from '@sozai/log'
import {
  AttributeKeys,
  injectW3CTraceContext as otelInjectTraceContext,
  type Span,
  SpanStatusCode,
  setSpanOnContext,
  type Tracer,
  withActiveContext,
  withSpan,
} from '@sozai/otel'
import { createRuntime, type Runtime } from '@sozai/runtime'
import { writeTo } from '@sozai/stream'

import { connectionFailure, toConnectionError } from './connection-error.js'
import { ConnectionError, RequestError, RequestTimeoutError } from './error.js'
import { ClientErrors } from './error-registry.js'
import type { ClientEmitter, ClientEvents } from './events.js'
import {
  checkReply,
  createReplyChecks,
  createReplyPipe,
  isDocumentRequest,
  type ReplyChecks,
} from './reply-values.js'
import { completeReplyVerification, peerDocument, verifyServerReply } from './reply-verification.js'
import { safeWrite, type WriteTarget } from './safe-write.js'

const defaultTracer = createTracer('client')

type FilterNever<T> = { [K in keyof T as T[K] extends never ? never : K]: T[K] }

export type AnyHeader = Record<string, unknown>

export type RequestMeta = {
  type: RequestType
  procedure: string
}

export type RequestCall<Result> = Promise<Result> &
  RequestMeta & {
    id: string
    abort: (reason?: string) => void
    signal: AbortSignal
  }

export type StreamCall<Receive, Result> = RequestCall<Result> & {
  close: () => void
  dispose: (reason?: string) => Promise<void>
  procedure: string
  readable: ReadableStream<Receive>
}

export type ChannelCall<Receive, Send, Result> = StreamCall<Receive, Result> & {
  send: (value: Send) => Promise<void>
  writable: WritableStream<Send>
}

type EventDefinitionOf<Definition> = Definition extends EventProcedureDefinition
  ? { Data: DataOf<Definition['data']> }
  : never

type RequestDefinitionOf<Definition> = Definition extends RequestProcedureDefinition
  ? {
      Param: DataOf<Definition['param']>
      Result: ReturnOf<Definition['result']>
    }
  : never

type StreamDefinitionOf<Definition> = Definition extends StreamProcedureDefinition
  ? {
      Param: Definition['param'] extends undefined ? never : DataOf<Definition['param']>
      Receive: DataOf<Definition['receive']>
      Result: ReturnOf<Definition['result']>
    }
  : never

type ChannelDefinitionOf<Definition> = Definition extends ChannelProcedureDefinition
  ? {
      Param: DataOf<Definition['param']>
      Receive: DataOf<Definition['receive']>
      Result: ReturnOf<Definition['result']>
      Send: DataOf<Definition['send']>
    }
  : never

export type EventDefinitionsType<Protocol extends ProtocolDefinition> = FilterNever<{
  [Procedure in keyof Protocol & string]: EventDefinitionOf<Protocol[Procedure]>
}>

export type RequestDefinitionsType<Protocol extends ProtocolDefinition> = FilterNever<{
  [Procedure in keyof Protocol & string]: RequestDefinitionOf<Protocol[Procedure]>
}>

export type StreamDefinitionsType<Protocol extends ProtocolDefinition> = FilterNever<{
  [Procedure in keyof Protocol & string]: StreamDefinitionOf<Protocol[Procedure]>
}>

export type ChannelDefinitionsType<Protocol extends ProtocolDefinition> = FilterNever<{
  [Procedure in keyof Protocol & string]: ChannelDefinitionOf<Protocol[Procedure]>
}>

export type ClientDefinitionsType<Protocol extends ProtocolDefinition> = {
  Channels: ChannelDefinitionsType<Protocol>
  Events: EventDefinitionsType<Protocol>
  Requests: RequestDefinitionsType<Protocol>
  Streams: StreamDefinitionsType<Protocol>
}

export type CallArgumentType<Procedure extends AnyProcedureDefinition> =
  Procedure extends EventProcedureDefinition
    ? Procedure['data']
    : Procedure extends AnyRequestProcedureDefinition
      ? Procedure['param']
      : never

export type RequestArguments<Param> = Param extends never
  ? [config?: { param?: never; signal?: AbortSignal }]
  : [config: { param: Param; signal?: AbortSignal }]

export type RequestOptions = {
  header?: AnyHeader
  id?: string
  signal?: AbortSignal
  timeout?: number
}

export type RequestClientArguments<Definition extends { Param: unknown }> =
  Definition['Param'] extends never
    ? [config?: RequestOptions & { param?: never }]
    : [config: RequestOptions & { param: Definition['Param'] }]

export type RequestClient<
  Protocol extends ProtocolDefinition,
  Requests extends RequestDefinitionsType<Protocol> = RequestDefinitionsType<Protocol>,
> = {
  request<
    Procedure extends keyof Requests & string,
    Definition extends Requests[Procedure] = Requests[Procedure],
  >(
    procedure: Procedure,
    ...args: RequestClientArguments<Definition>
  ): Promise<Definition['Result']>
}

export type AnyRequestArguments =
  [config?: RequestOptions & { param?: never }] | [config: RequestOptions & { param: unknown }]

type SigningInput = {
  payload: Record<string, unknown>
  header?: AnyHeader
}

type RequestController<Result> = AbortController &
  RequestMeta & {
    result: Promise<Result>
    ok: (value: Result) => void
    error: (error: Error) => void
    aborted: (signal: AbortSignal) => void
    header?: AnyHeader
    handedOff: boolean
    written: boolean
    verifyReply: boolean
    requestJTI?: string
    resend?: string
    handoff?: Promise<void>
    opened?: boolean
    writeFailed?: boolean
    resent?: boolean
    abortSignal?: AbortSignal
    readonly settled: boolean
  }

type StreamController<Receive, Result> = RequestController<Result> & {
  receive: WritableStreamDefaultWriter<Receive>
  fail?: (error: Error) => void
}

type AnyClientController =
  // biome-ignore lint/suspicious/noExplicitAny: what other way to type this?
  RequestController<any> | StreamController<any, any>

type CreateControllerParams = RequestMeta & {
  header?: AnyHeader
  verifyReply: boolean
}

function createController<T>(
  params: CreateControllerParams,
  onDone?: () => void,
): RequestController<T> {
  const deferred = defer<T>()
  let done = false
  const finish = () => {
    if (done) return
    done = true
    controller.resend = undefined
    onDone?.()
  }
  const controller = Object.assign(new AbortController(), params, {
    result: deferred.promise,
    handedOff: false,
    written: false,
    ok: (value: T) => {
      if (done) return
      if (controller.abortSignal != null) deferred.reject(controller.abortSignal.reason)
      else deferred.resolve(value)
      finish()
    },
    error: (error: Error) => {
      if (done) return
      deferred.reject(controller.abortSignal != null ? controller.abortSignal.reason : error)
      finish()
    },
    aborted: (signal: AbortSignal) => {
      deferred.reject(signal.reason)
      finish()
    },
  }) as RequestController<T>
  Object.defineProperty(controller, 'settled', { get: () => done, enumerable: false })
  return controller
}

function normalizeTimeout(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

type CreateRequestParams<Result> = {
  id: string
  controller: RequestController<Result>
  signal: AbortSignal
  sent: Promise<unknown>
  onSendError?: () => void
}

function createRequest<Result>({
  controller,
  sent,
  onSendError,
  ...call
}: CreateRequestParams<Result>): RequestCall<Result> {
  const abort = (reason?: string) => {
    controller.abort(reason)
  }
  void sent.catch((error) => {
    if (!controller.settled) {
      onSendError?.()
      controller.error(error as RequestError)
    }
  })
  return Object.assign(controller.result, call, {
    type: controller.type,
    procedure: controller.procedure,
    abort,
  })
}

type CreateStreamParams<Receive, Result> = CreateRequestParams<Result> & {
  readable: ReadableStream<Receive>
}

function createStream<Receive, Result>({
  readable,
  ...requestParams
}: CreateStreamParams<Receive, Result>): Omit<StreamCall<Receive, Result>, 'dispose'> {
  const request = createRequest(requestParams)
  return Object.assign(request, { close: () => request.abort('Close'), readable })
}

type CreateMessage<Protocol extends ProtocolDefinition> = (
  payload: AnyClientPayloadOf<Protocol>,
  header?: Record<string, unknown>,
) => AnyClientMessageOf<Protocol> | Promise<AnyClientMessageOf<Protocol>>

type GetCreateMessageParams = {
  identity?: Identity | Promise<Identity>
  aud?: string
  getRandomID: () => string
  now?: () => number
  embedLongForm: (type: string) => boolean | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readSignedPart(encoded: string): Record<string, unknown> {
  return readJSON({ text: b64uToUTF(encoded), check: isRecord }).orThrow()
}

function getCreateMessage<Protocol extends ProtocolDefinition>({
  identity,
  aud,
  getRandomID,
  now = Date.now,
  embedLongForm,
}: GetCreateMessageParams): {
  createMessage: CreateMessage<Protocol>
  resign?: (data: string) => Promise<unknown>
} {
  if (identity == null) {
    return { createMessage: (payload, header) => createUnsignedToken({ payload, header }) }
  }

  const identityPromise = Promise.resolve(identity)
  void identityPromise.catch(() => {})
  const sign = (
    { payload, header }: SigningInput,
    type: AnyClientPayloadOf<Protocol>['typ'] | 'resend',
  ) => {
    return identityPromise.then(async (id) => {
      if (!isSigningIdentity(id)) {
        throw new Error('Identity does not support signing')
      }
      return id.signToken<Record<string, unknown>>({
        payload:
          type === 'resend'
            ? payload
            : { jti: getRandomID(), iat: Math.floor(now() / 1000), ...payload },
        header,
        embedLongForm: type === 'resend' ? true : embedLongForm(type),
      })
    })
  }

  const createMessage: CreateMessage<Protocol> = (payload, header) => {
    return sign({ payload: aud ? { aud, ...payload } : payload, header }, payload.typ) as Promise<
      AnyClientMessageOf<Protocol>
    >
  }
  return {
    createMessage,
    async resign(data) {
      const [encodedHeader, encodedPayload] = data.split('.')
      if (!encodedHeader || !encodedPayload) throw new Error('Invalid signed data')
      const header = readSignedPart(encodedHeader)
      const { iss: _iss, ...payload } = readSignedPart(encodedPayload)
      return sign({ payload, header }, 'resend')
    },
  }
}

const INVALID_REQUEST_ID = '(invalid)'

type AbortCallParams = {
  rid: string
  controller: AnyClientController
  reason: unknown
  transportFailure: boolean
}

type RefuseReplyParams = {
  rid: string
  typ: UnknownReplyPayload['typ']
  controller: AnyClientController
  error: RequestError
}

type AssertAvailableIDParams = {
  rid: string
  verifyReply: boolean
}

type NotifyAbortParams = {
  rid: string
  reason: unknown
  header?: AnyHeader
  owner?: AnyClientController
}

type EndSpanOnResultParams = {
  span: Span
  controller: AnyClientController
  meta: { rid: string; procedure: string }
  providedSignal?: AbortSignal
}

type WriteParams<Protocol extends ProtocolDefinition> = {
  payload: AnyClientPayloadOf<Protocol>
  header?: AnyHeader
  rid?: string
  owner?: AnyClientController
  onHandoff?: () => void
  onEventFailure?: (error: Error) => void
}

export type ClientParams<Protocol extends ProtocolDefinition> = {
  protocol?: Protocol
  runtime?: Runtime
  // biome-ignore lint/suspicious/noConfusingVoidType: return type
  handleTransportDisposed?: (signal: AbortSignal) => ClientTransportOf<Protocol> | void
  // biome-ignore lint/suspicious/noConfusingVoidType: return type
  handleTransportError?: (error: Error) => ClientTransportOf<Protocol> | void
  logger?: Logger
  tracer?: Tracer
  transport: ClientTransportOf<Protocol>
  serverID?: string
  crypto?: CryptoProvider
  verifyReply?: boolean | ((procedure: string) => boolean)
  identity?: Identity | Promise<Identity>
  now?: () => number
  requestTimeoutMs?: number
  abortCleanupTimeout?: number
  embedLongForm?: boolean
  omitSignedData?: boolean
}

export class Client<
  Protocol extends ProtocolDefinition,
  ClientDefinitions extends ClientDefinitionsType<Protocol> = ClientDefinitionsType<Protocol>,
> extends Disposer {
  #controllers: Record<string, AnyClientController> = Object.create(null)
  #tombstones = new Map<
    string,
    {
      procedure: string
      terminal: Exclude<ClientEvents['lateReply']['terminal'], 'unknown'>
      at: number
    }
  >()
  #replyChecks?: ReplyChecks
  #omitSignedData: boolean
  #createMessage: CreateMessage<Protocol>
  #resign?: (data: string) => Promise<unknown>
  #runtime: Runtime
  #spans: Record<string, Span> = Object.create(null)
  // biome-ignore lint/suspicious/noConfusingVoidType: return type
  #handleTransportDisposed?: (signal: AbortSignal) => ClientTransportOf<Protocol> | void
  // biome-ignore lint/suspicious/noConfusingVoidType: return type
  #handleTransportError?: (error: Error) => ClientTransportOf<Protocol> | void
  #logger: Logger
  #tracer: Tracer
  #transport: ClientTransportOf<Protocol>
  #events: ClientEmitter
  #pendingEvents = new Set<(reason: unknown, openFailed?: boolean) => void>()
  #requestTimeoutMs?: number
  #abortCleanupTimeout: number
  #serverID?: string
  #serverDocument?: DIDDoc
  #crypto?: CryptoProvider
  #serverConfirmed = false
  #verifiedServerID?: string
  #verifyReply: boolean | ((procedure: string) => boolean)

  constructor(params: ClientParams<Protocol>) {
    super({
      dispose: async (reason?: unknown) => {
        try {
          await this.#events.emit('disposing', { reason })
        } catch (cause) {
          this.#logger.warn('disposing listener failed', { cause })
        }
        if (reason instanceof ConnectionError) this.#abortControllers(reason.cause, true)
        else this.#abortControllers(reason)
        await this.#transport.dispose(reason)
        await this.#events.emit('disposed', { reason })
        this.#logger.debug('disposed')
      },
    })
    this.#serverID = params.serverID
    this.#crypto = params.crypto
    this.#verifyReply = params.verifyReply ?? false
    if (this.#verifyReply !== false) {
      if (params.serverID == null) {
        throw new Error('Reply verification requires a configured serverID')
      }
      if (
        params.identity == null ||
        !('id' in params.identity) ||
        !isSigningIdentity(params.identity)
      ) {
        throw new Error('Reply verification requires a resolved signing identity')
      }
      try {
        this.#serverDocument = peerDocument(params.serverID)
      } catch (cause) {
        throw ClientErrors.create('INVALID_SERVER_ID', {
          message: 'Reply verification requires a valid serverID',
          cause,
        })
      }
    }
    this.#runtime = params.runtime ?? createRuntime()
    const { createMessage, resign } = getCreateMessage<Protocol>({
      identity: params.identity,
      aud: params.serverID == null ? undefined : normalizeDID(params.serverID),
      getRandomID: this.#runtime.getRandomID,
      now: params.now,
      embedLongForm: (type) => {
        if (params.embedLongForm != null) return params.embedLongForm
        if (type === 'send') return this.#serverID == null ? undefined : false
        if (type === 'request' || type === 'abort') return this.#serverConfirmed ? undefined : true
        return true
      },
    })
    this.#replyChecks = params.protocol == null ? undefined : createReplyChecks(params.protocol)
    this.#omitSignedData = params.omitSignedData === true
    this.#createMessage = createMessage
    this.#resign = resign
    this.#handleTransportDisposed = params.handleTransportDisposed
    this.#handleTransportError = params.handleTransportError
    this.#logger =
      params.logger ?? getLogger(['enkaku', 'client'], { clientID: this.#runtime.getRandomID() })
    this.#events = new EventEmitter<ClientEvents>({ logger: this.#logger })
    this.#tracer = params.tracer ?? defaultTracer
    this.#transport = params.transport
    this.#requestTimeoutMs = params.requestTimeoutMs
    this.#abortCleanupTimeout =
      params.abortCleanupTimeout != null &&
      Number.isFinite(params.abortCleanupTimeout) &&
      params.abortCleanupTimeout >= 0
        ? Math.min(params.abortCleanupTimeout, 2_147_483_647)
        : 0
    this.#setupTransport()
  }

  #abortControllers(reason?: unknown, transportFailure = false): void {
    const openFailed = this.#transport.openFailed
    if (transportFailure) {
      for (const fail of this.#pendingEvents) fail(reason, openFailed)
    }
    for (const [rid, controller] of Object.entries(this.#controllers)) {
      this.#abortCall({ rid, controller, reason, transportFailure })
    }
    this.#controllers = Object.create(null)
  }

  #abortCall({ rid, controller, reason, transportFailure }: AbortCallParams): void {
    controller.abort(
      transportFailure
        ? toConnectionError({
            cause: reason,
            rid,
            handedOff: controller.handedOff,
            openFailed: this.#transport.openFailed,
            followup: controller.resent,
          })
        : reason,
    )
    controller.aborted(controller.abortSignal ?? controller.signal)
  }

  #setupTransport(): void {
    const transport = this.#transport
    const onFailure = (cause: unknown) => {
      this.#logger.warn('failed to handle transport', { cause })
      if (this.#transport !== transport) return
      this.abort(connectionFailure(cause, false))
    }
    const onDisposed = () => {
      if (this.signal.aborted || this.#transport !== transport) {
        return
      }
      const newTransport = this.#handleTransportDisposed?.(transport.signal)
      if (newTransport == null) {
        this.#logger.debug('transport disposed')
        this.abort(connectionFailure(transport.signal.reason, false))
      } else {
        this.#logger.debug('using new transport provided by transport disposed handler')
        this.#abortControllers(transport.signal.reason, true)
        this.#transport = newTransport
        this.#verifiedServerID = undefined
        this.#serverConfirmed = false
        this.#events.fire('transportReplaced', {})
        this.#setupTransport()
      }
    }
    transport.disposed.then(onDisposed).catch(onFailure)
    this.#read().catch(onFailure)
  }

  #pruneTombstones(now: number): void {
    for (const [rid, tombstone] of this.#tombstones) {
      if (now - tombstone.at < 600_000 && this.#tombstones.size <= 1000) break
      this.#tombstones.delete(rid)
    }
  }

  #recordTerminal(
    meta: { rid: string; procedure: string },
    terminal: Exclude<ClientEvents['lateReply']['terminal'], 'unknown'>,
  ): void {
    const at = Date.now()
    this.#tombstones.delete(meta.rid)
    this.#tombstones.set(meta.rid, { procedure: meta.procedure, terminal, at })
    this.#pruneTombstones(at)
  }

  #endSpanOnResult({ span, controller, meta, providedSignal }: EndSpanOnResultParams): void {
    controller.result.then(
      () => {
        this.#recordTerminal(meta, 'completed')
        span.setStatus({ code: SpanStatusCode.OK })
        span.end()
        this.#events.fire('requestEnd', { ...meta, status: 'ok' })
        delete this.#spans[meta.rid]
      },
      (error) => {
        const signal = providedSignal?.aborted ? providedSignal : controller.signal
        this.#recordTerminal(
          meta,
          signal.reason instanceof RequestTimeoutError
            ? 'timeout'
            : signal.aborted
              ? 'aborted'
              : 'completed',
        )
        if (error instanceof RequestError) {
          span.setAttribute(EnkakuAttributeKeys.ERROR_CODE, formatErrorCode(error))
          span.setAttribute(EnkakuAttributeKeys.ERROR_MESSAGE, error.message)
        }
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error),
        })
        span.recordException(error instanceof Error ? error : new Error(String(error)))
        span.end()
        const status: 'ok' | 'error' | 'aborted' =
          error === 'Close' ||
          error === 'Dispose' ||
          (error as { name?: string } | null)?.name === 'AbortError'
            ? 'aborted'
            : 'error'
        this.#events.fire('requestEnd', { ...meta, status })
        delete this.#spans[meta.rid]
      },
    )
  }

  async #read() {
    const transport = this.#transport
    while (true) {
      if (this.#transport !== transport) {
        return
      }
      let msg: AnyServerMessageOf<Protocol>
      try {
        const next = await transport.read()
        if (next.done) {
          if (!this.signal.aborted && this.#transport === transport) {
            void transport.dispose()
          }
          return
        }
        msg = next.value
      } catch (cause) {
        if (this.signal.aborted || this.#transport !== transport) {
          return
        }
        this.#logger.debug('failed to read from transport', { cause })
        const error = new Error('Transport read failed', { cause })
        this.#events.fire('transportError', { error })
        const newTransport = this.#handleTransportError?.(error)
        if (newTransport == null) {
          this.#logger.debug('aborting following unhandled transport error', { cause })
          this.abort(connectionFailure(error, false))
        } else {
          this.#logger.debug('using new transport provided by transport error handler')
          this.#abortControllers(error, true)
          this.#transport = newTransport
          this.#verifiedServerID = undefined
          this.#serverConfirmed = false
          this.#events.fire('transportReplaced', {})
          this.#setupTransport()
        }
        return
      }

      if (this.#transport !== transport) return

      try {
        const replyID: unknown = msg.payload.rid
        const knownID = typeof replyID === 'string' ? replyID : undefined
        const controller = knownID == null ? undefined : this.#controllers[knownID]
        if (controller == null) {
          const rid = knownID ?? INVALID_REQUEST_ID
          const now = Date.now()
          this.#pruneTombstones(now)
          const tombstone = knownID == null ? undefined : this.#tombstones.get(knownID)
          this.#events.fire('lateReply', {
            rid,
            procedure: tombstone?.procedure ?? null,
            terminal: tombstone?.terminal ?? 'unknown',
            sinceTerminalMs: tombstone == null ? null : now - tombstone.at,
          })
          this.#logger.warn('controller not found for request {rid}', { rid })
          continue
        }

        const checks = this.#replyChecks
        const reply = msg.payload as UnknownReplyPayload
        const resend = controller.resend
        if (
          msg.payload.typ === 'error' &&
          isDocumentRequest({ checks, payload: reply }) &&
          controller.type === 'request' &&
          !controller.settled &&
          controller.abortSignal == null &&
          this.#resign != null &&
          resend != null
        ) {
          const rid = msg.payload.rid
          if (controller.resent) {
            controller.error(RequestError.fromPayload(msg.payload))
            delete this.#controllers[rid]
          } else {
            this.#serverConfirmed = false
            controller.resent = true
            void this.#resend({ rid, controller, transport, signed: this.#resign(resend) })
          }
          continue
        }

        if (controller.verifyReply && this.#serverID != null) {
          const rid = msg.payload.rid
          let settling = false
          void completeReplyVerification({
            outcome: verifyServerReply({
              message: msg as ServerMessage,
              serverID: this.#serverID,
              document: this.#serverDocument,
              requestJTI: controller.requestJTI,
              crypto: this.#crypto,
            }),
            isCurrent: (outcome) => {
              return (
                this.#transport === transport &&
                this.#controllers[rid] === controller &&
                !controller.settled &&
                ((controller.abortSignal == null && !controller.signal.aborted) ||
                  (outcome.verified &&
                    outcome.payload.typ === 'error' &&
                    EnkakuErrors.is(outcome.payload, 'REQUEST_ABORTED') &&
                    controller.abortSignal != null))
              )
            },
            onVerified: ({ serverID, payload, document }) => {
              settling = true
              this.#serverDocument ??= document
              this.#verifiedServerID = serverID
              const invalid = checkReply({ checks, call: controller, payload })
              if (invalid != null) {
                this.#refuseReply({ rid, typ: payload.typ, controller, error: invalid })
                return
              }
              if (payload.typ === 'error') {
                const error = RequestError.fromPayload(payload)
                this.#logger.debug('error reply for {type} {procedure} with ID {rid}: {error}', {
                  type: controller.type,
                  procedure: controller.procedure,
                  rid,
                  error,
                })
                if (EnkakuErrors.is(payload, 'REQUEST_ABORTED') && controller.abortSignal != null) {
                  controller.aborted(controller.abortSignal)
                } else {
                  controller.error(error)
                }
              } else if (payload.typ === 'result') {
                this.#serverConfirmed = true
                this.#logger.trace('result reply for {type} {procedure} with ID {rid}: {result}', {
                  type: controller.type,
                  procedure: controller.procedure,
                  rid,
                  result: payload.val,
                })
                controller.ok(payload.val)
              }
              delete this.#controllers[rid]
            },
            onFailure: (error) => {
              settling = true
              controller.error(error)
              delete this.#controllers[rid]
            },
          }).catch((cause: unknown) => {
            if (
              this.#transport !== transport ||
              this.#controllers[rid] !== controller ||
              controller.settled ||
              (!settling && (controller.abortSignal != null || controller.signal.aborted))
            )
              return

            controller.error(
              cause instanceof Error ? cause : new Error('Reply settlement failed', { cause }),
            )
            delete this.#controllers[rid]
          })
          continue
        }

        const invalid =
          reply.typ === 'receive' && controller.abortSignal != null
            ? undefined
            : checkReply({ checks, call: controller, payload: reply })
        if (invalid != null) {
          this.#refuseReply({ rid: reply.rid, typ: reply.typ, controller, error: invalid })
          continue
        }

        switch (msg.payload.typ) {
          case 'error': {
            const error = RequestError.fromPayload(msg.payload)
            this.#logger.debug('error reply for {type} {procedure} with ID {rid}: {error}', {
              type: controller.type,
              procedure: controller.procedure,
              rid: msg.payload.rid,
              error,
            })
            if (EnkakuErrors.is(msg.payload, 'REQUEST_ABORTED') && controller.abortSignal != null) {
              controller.aborted(controller.abortSignal)
            } else {
              controller.error(error)
            }
            delete this.#controllers[msg.payload.rid]
            break
          }
          case 'receive': {
            if (controller.abortSignal != null) break
            this.#serverConfirmed = true
            this.#logger.trace('receive reply for {type} {procedure} with ID {rid}: {receive}', {
              type: controller.type,
              procedure: controller.procedure,
              rid: msg.payload.rid,
              receive: msg.payload.val,
            })
            const receiveSpan = this.#spans[msg.payload.rid]
            if (receiveSpan != null) {
              receiveSpan.addEvent('stream.message.received', {
                [EnkakuAttributeKeys.MESSAGE_DIRECTION]: 'receive',
              })
            }
            void (controller as StreamController<unknown, unknown>).receive
              ?.write(msg.payload.val)
              .catch(() => {})
            break
          }
          case 'result':
            this.#serverConfirmed = true
            this.#logger.trace('result reply for {type} {procedure} with ID {rid}: {result}', {
              type: controller.type,
              procedure: controller.procedure,
              rid: msg.payload.rid,
              result: msg.payload.val,
            })
            controller.ok(msg.payload.val)
            delete this.#controllers[msg.payload.rid]
            break
          default: {
            const { rid, typ } = msg.payload as { rid: string; typ?: unknown }
            const name = typeof typ === 'string' && checks == null ? typ.slice(0, 128) : typeof typ
            this.#logger.warn('unknown reply type {name} for {type} {procedure} with ID {rid}', {
              name,
              type: controller.type,
              procedure: controller.procedure,
              rid,
            })
            if (controller.type !== 'request') break
            controller.error(
              new RequestError(
                EnkakuErrors.params('REPLY_UNKNOWN_TYPE', {
                  data: { type: name },
                  message: `Unknown reply type: ${name}`,
                }),
              ),
            )
            delete this.#controllers[rid]
          }
        }
      } catch (cause) {
        this.#logger.warn('failed to handle server message', { cause })
      }
    }
  }

  #refuseReply({ rid, typ, controller, error }: RefuseReplyParams): void {
    this.#logger.warn('invalid reply for {type} {procedure} with ID {rid}', {
      type: controller.type,
      procedure: controller.procedure,
      rid,
    })
    if (this.signal.aborted) {
      const { reason } = this.signal
      const transportFailure = reason instanceof ConnectionError
      this.#abortCall({
        rid,
        controller,
        reason: transportFailure ? reason.cause : reason,
        transportFailure,
      })
      delete this.#controllers[rid]
      return
    }
    if ('receive' in controller && controller.abortSignal == null) {
      if (typ === 'receive') {
        this.#notifyAbort({
          rid,
          reason: error.reason,
          header: controller.header,
          owner: controller,
        })
      }
      controller.fail?.(error)
    }
    controller.error(error)
    delete this.#controllers[rid]
  }

  #assertAvailableID({ rid, verifyReply }: AssertAvailableIDParams): void {
    const existing = this.#controllers[rid]
    if (existing != null && (verifyReply || existing.verifyReply)) {
      throw new Error(`Request ID is already active: ${rid}`)
    }
  }

  #wireMessage(message: unknown): unknown {
    if (
      this.#omitSignedData &&
      message != null &&
      typeof message === 'object' &&
      'data' in message
    ) {
      const { data: _data, ...wire } = message
      return wire
    }
    return message
  }

  async #resend({
    rid,
    controller,
    transport,
    signed,
  }: {
    rid: string
    controller: AnyClientController
    transport: ClientTransportOf<Protocol>
    signed: Promise<unknown>
  }): Promise<void> {
    const onFailure = (cause: unknown) => {
      if (!controller.settled) {
        controller.abort(
          toConnectionError({ cause, rid, handedOff: controller.handedOff, followup: true }),
        )
      }
    }
    try {
      const message = await signed
      if (
        controller.settled ||
        controller.abortSignal != null ||
        this.signal.aborted ||
        this.#transport !== transport ||
        this.#controllers[rid] !== controller
      ) {
        return
      }
      await safeWrite({
        transport: transport as WriteTarget,
        message: this.#wireMessage(message),
        rid,
        events: this.#events,
        logger: this.#logger,
        signal: this.signal,
        onFailure,
      })
    } catch (cause) {
      onFailure(cause)
    }
  }

  async #write(params: WriteParams<Protocol>): Promise<void> {
    const { owner, payload } = params
    if (owner == null || owner.type === 'request' || (payload.typ === 'abort' && !owner.opened)) {
      return (await this.#startWrite(params))?.done
    }

    if (payload.typ === 'send' && (owner.settled || owner.abortSignal != null)) return
    const transport = this.#transport
    const prior = owner.handoff
    const handoff = defer<void>()
    owner.handoff = handoff.promise
    try {
      if (prior != null) await prior
      if (transport !== this.#transport) return
      if (payload.typ === 'send' && !owner.opened) return
      return (await this.#startWrite(params))?.done
    } finally {
      handoff.resolve()
    }
  }

  #assertOpen(): void {
    if (!this.signal.aborted) return
    const cause = this.signal.reason
    const options = { message: 'Client aborted', cause }
    throw cause instanceof ConnectionError
      ? new ConnectionError(EnkakuErrors.params('CONNECTION_FAILED', options))
      : new RequestError(EnkakuErrors.params('CLIENT_CLOSED', options))
  }

  async #startWrite({
    payload,
    header,
    rid,
    owner,
    onHandoff,
    onEventFailure,
  }: WriteParams<Protocol>) {
    this.#assertOpen()
    const baseHeader = header ?? {}
    const enrichedHeader = otelInjectTraceContext(baseHeader)
    const finalHeader = Object.keys(enrichedHeader).length > 0 ? enrichedHeader : undefined
    const selectedRequest = owner?.verifyReply === true && payload.typ === 'request'
    const challenge = selectedRequest
      ? toB64U(crypto.getRandomValues(new Uint8Array(16)))
      : undefined
    let transport: ClientTransportOf<Protocol>
    let message: AnyClientMessageOf<Protocol>
    do {
      transport = this.#transport
      message = await this.#createMessage(
        selectedRequest
          ? { ...payload, jti: challenge, ...(this.#serverDocument == null ? {} : { doc: true }) }
          : payload,
        finalHeader,
      )
      if (payload.typ === 'send' && owner?.writeFailed) return
      const beforeAbort = payload.typ === 'send' && owner?.abortSignal != null
      if (owner?.settled && payload.typ !== 'abort' && !beforeAbort) return
      const isStopping = payload.typ === 'abort' || owner?.abortSignal != null
      if (isStopping && transport !== this.#transport) return
      this.#assertOpen()
    } while (transport !== this.#transport)
    if (selectedRequest) {
      if (!('jti' in message.payload) || message.payload.jti !== challenge) {
        throw new Error('Signed request challenge does not match')
      }
      owner.requestJTI = challenge
    }
    if (
      owner != null &&
      payload.typ === 'request' &&
      'jti' in message.payload &&
      typeof message.payload.jti === 'string' &&
      'iat' in message.payload &&
      typeof message.payload.iat === 'number'
    ) {
      owner.resend = message.data
    }
    if (owner != null && (payload.typ === 'channel' || payload.typ === 'stream'))
      owner.opened = true
    const done = safeWrite({
      transport: transport as WriteTarget,
      message: this.#wireMessage(message),
      rid,
      events: this.#events,
      logger: this.#logger,
      signal: this.signal,
      request:
        owner != null &&
        (payload.typ === 'request' || payload.typ === 'stream' || payload.typ === 'channel')
          ? { rid: payload.rid, procedure: owner.procedure, type: owner.type }
          : undefined,
      onHandoff: () => {
        onHandoff?.()
        if (owner != null && payload.typ !== 'abort' && payload.typ !== 'send')
          owner.handedOff = true
      },
      onWritten: () => {
        if (
          owner != null &&
          (payload.typ === 'request' || payload.typ === 'stream' || payload.typ === 'channel')
        ) {
          owner.written = true
        }
      },
      onEventFailure,
      onFailure: (error) => {
        if (owner == null || rid == null) return
        owner.writeFailed = true
        if (!owner.settled) {
          owner.abort(
            toConnectionError({
              cause: error,
              rid,
              handedOff: owner.handedOff,
              openFailed: transport.openFailed,
              followup: payload.typ === 'send' || payload.typ === 'abort' || owner.resent,
            }),
          )
        }
      },
    })
    return { done }
  }

  #notifyAbort({ rid, reason, header, owner }: NotifyAbortParams): void {
    void (async () => {
      try {
        await this.#write({
          payload: {
            typ: 'abort',
            rid,
            rsn: reason,
          } as unknown as AnyClientPayloadOf<Protocol>,
          header,
          rid,
          owner,
        })
      } catch (error) {
        if (!this.signal.aborted) {
          this.#events.fire('requestError', { rid, error: error as Error })
        }
      }
    })()
  }

  #handleSignal<Result>(
    rid: string,
    controller: RequestController<Result>,
    providedSignal?: AbortSignal,
  ): AbortSignal {
    const signal = providedSignal
      ? AbortSignal.any([controller.signal, providedSignal])
      : controller.signal
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined
    const settleAbort = () => {
      controller.aborted(signal)
      if (this.#controllers[rid] === controller) delete this.#controllers[rid]
    }
    const onAbort = () => {
      if (controller.settled) return
      controller.abortSignal = signal
      const reason = signal.reason?.name ?? signal.reason
      this.#logger.trace('abort {type} {procedure} with ID {rid} and reason: {reason}', {
        type: controller.type,
        procedure: controller.procedure,
        rid,
        reason,
      })
      this.#notifyAbort({ rid, reason, header: controller.header, owner: controller })
      if (
        this.#abortCleanupTimeout === 0 ||
        signal.reason instanceof RequestTimeoutError ||
        !controller.written ||
        this.signal.aborted ||
        this.#transport.signal.aborted
      ) {
        settleAbort()
      } else {
        cleanupTimer = setTimeout(settleAbort, this.#abortCleanupTimeout)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      clearTimeout(cleanupTimer)
    }
    void controller.result.then(cleanup, cleanup)
    return signal
  }

  get streamActivity(): ClientTransportOf<Protocol>['streamActivity'] {
    return this.#transport.streamActivity
  }

  get verifiedServerID(): string | undefined {
    return this.#verifiedServerID
  }

  get events(): ClientEmitter {
    return this.#events
  }

  async sendEvent<
    Procedure extends keyof ClientDefinitions['Events'] & string,
    T extends ClientDefinitions['Events'][Procedure] = ClientDefinitions['Events'][Procedure],
  >(
    procedure: Procedure,
    ...args: T['Data'] extends never
      ? [config?: { data?: never; header?: AnyHeader }]
      : [config: { data: T['Data']; header?: AnyHeader }]
  ): Promise<void> {
    const config = args[0] ?? {}
    return withSpan({
      tracer: this.#tracer,
      name: EnkakuSpanNames.CLIENT_CALL,
      options: {
        attributes: {
          [AttributeKeys.RPC_SYSTEM]: 'enkaku',
          [AttributeKeys.RPC_PROCEDURE]: procedure,
          [AttributeKeys.RPC_TYPE]: 'event',
        },
      },
      fn: async () => {
        const data = config.data
        const payload = data
          ? { typ: 'event', prc: procedure, data }
          : { typ: 'event', prc: procedure }
        if (data == null) {
          this.#logger.trace('send event {procedure} without data', { procedure })
        } else {
          this.#logger.trace('send event {procedure} with data: {data}', { procedure, data })
        }
        const pending = defer<void>()
        let handedOff = false
        const fail = (cause: unknown, openFailed?: boolean) => {
          if (!handedOff && !this.signal.aborted) return
          pending.reject(connectionFailure(cause, handedOff && !openFailed))
        }
        this.#pendingEvents.add(fail)
        try {
          const sent = this.#write({
            payload: payload as unknown as AnyClientPayloadOf<Protocol>,
            header: config.header,
            onEventFailure: pending.reject,
            onHandoff: () => {
              handedOff = true
            },
          })
          await Promise.race([sent, pending.promise])
        } finally {
          this.#pendingEvents.delete(fail)
        }
      },
    })
  }

  request<
    Procedure extends keyof ClientDefinitions['Requests'] & string,
    T extends ClientDefinitions['Requests'][Procedure] = ClientDefinitions['Requests'][Procedure],
  >(
    procedure: Procedure,
    ...args: RequestClientArguments<T>
  ): RequestCall<T['Result']> & Promise<T['Result']> {
    const config = args[0] ?? {}
    const rid = config.id ?? this.#runtime.getRandomID()
    const verifyReply =
      typeof this.#verifyReply === 'function' ? this.#verifyReply(procedure) : this.#verifyReply
    this.#assertAvailableID({ rid, verifyReply })

    const span = this.#tracer.startSpan(EnkakuSpanNames.CLIENT_CALL, {
      attributes: {
        [AttributeKeys.RPC_SYSTEM]: 'enkaku',
        [AttributeKeys.RPC_PROCEDURE]: procedure,
        [AttributeKeys.RPC_REQUEST_ID]: rid,
        [AttributeKeys.RPC_TYPE]: 'request',
      },
    })
    const spanCtx = setSpanOnContext(undefined, span)

    const controller = createController<T['Result']>({
      type: 'request',
      verifyReply,
      procedure,
      header: config.header,
    })

    const providedSignal = config.signal
    if (providedSignal?.aborted) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'Aborted before send' })
      span.end()
      this.#logger.debug('reject aborted request {procedure} with ID {rid}', { procedure, rid })
      return createRequest({
        id: rid,
        controller,
        signal: providedSignal,
        sent: Promise.reject(providedSignal.reason),
      })
    }

    this.#controllers[rid] = controller
    const prm = config.param
    const payload =
      prm !== undefined
        ? { typ: 'request', rid, prc: procedure, prm }
        : { typ: 'request', rid, prc: procedure }
    if (prm === undefined) {
      this.#logger.trace('send request {procedure} with ID {rid}', { procedure, rid })
    } else {
      this.#logger.trace('send request {procedure} with ID {rid} and param: {param}', {
        procedure,
        rid,
        param: prm,
      })
    }
    this.#events.fire('requestStart', { rid, procedure, type: controller.type })
    const sent = withActiveContext(spanCtx, () =>
      this.#write({
        payload: payload as unknown as AnyClientPayloadOf<Protocol>,
        header: config.header,
        rid,
        owner: controller,
      }),
    )

    this.#endSpanOnResult({ span, controller, meta: { rid, procedure }, providedSignal })

    const signal = this.#handleSignal(rid, controller, providedSignal)

    const effectiveTimeout = normalizeTimeout(
      'timeout' in config ? (config as { timeout?: number }).timeout : this.#requestTimeoutMs,
    )
    if (effectiveTimeout > 0) {
      const startedAt = Date.now()
      const timeoutTimer = setTimeout(() => {
        if (!controller.settled) {
          this.#events.fire('requestTimeout', {
            rid,
            procedure,
            budgetMs: effectiveTimeout,
            elapsedMs: Date.now() - startedAt,
            written: controller.written,
          })
          controller.abort(new RequestTimeoutError(procedure, effectiveTimeout))
        }
      }, effectiveTimeout)
      void controller.result.then(
        () => clearTimeout(timeoutTimer),
        () => clearTimeout(timeoutTimer),
      )
    }

    return createRequest({
      id: rid,
      controller,
      signal,
      sent,
      onSendError: () => {
        if (this.#controllers[rid] === controller) delete this.#controllers[rid]
      },
    })
  }

  createStream<
    Procedure extends keyof ClientDefinitions['Streams'] & string,
    T extends ClientDefinitions['Streams'][Procedure] = ClientDefinitions['Streams'][Procedure],
  >(
    procedure: Procedure,
    ...args: T['Param'] extends never
      ? [
          config?: {
            header?: AnyHeader
            id?: string
            param?: never
            signal?: AbortSignal
          },
        ]
      : [
          config: {
            header?: AnyHeader
            id?: string
            param: T['Param']
            signal?: AbortSignal
          },
        ]
  ): StreamCall<T['Receive'], T['Result']> {
    const config = args[0] ?? {}
    const rid = config.id ?? this.#runtime.getRandomID()
    const verifyReply =
      typeof this.#verifyReply === 'function' ? this.#verifyReply(procedure) : this.#verifyReply
    if (verifyReply) {
      throw new Error('Reply verification only supports requests')
    }
    this.#assertAvailableID({ rid, verifyReply })

    const span = this.#tracer.startSpan(EnkakuSpanNames.CLIENT_CALL, {
      attributes: {
        [AttributeKeys.RPC_SYSTEM]: 'enkaku',
        [AttributeKeys.RPC_PROCEDURE]: procedure,
        [AttributeKeys.RPC_REQUEST_ID]: rid,
        [AttributeKeys.RPC_TYPE]: 'stream',
      },
    })
    const spanCtx = setSpanOnContext(undefined, span)

    const receive = createReplyPipe<T['Receive']>(this.#replyChecks)
    const writer = receive.writable.getWriter()
    const controller: StreamController<T['Receive'], T['Result']> = Object.assign(
      createController<T['Result']>(
        { type: 'stream', procedure, header: config.header, verifyReply },
        () => void writer.close().catch(() => {}),
      ),
      { receive: writer, fail: receive.fail },
    )

    const providedSignal = config.signal
    if (providedSignal?.aborted) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'Aborted before send' })
      span.end()
      this.#logger.debug('reject aborted stream creation {procedure} with ID {rid}', {
        procedure,
        rid,
      })
      void writer.close().catch(() => {})
      const call = createStream({
        id: rid,
        controller,
        signal: providedSignal,
        sent: Promise.reject(providedSignal.reason),
        readable: receive.readable,
      })
      void call.catch(() => {})
      return Object.assign(call, { dispose: () => Promise.resolve() })
    }

    this.#controllers[rid] = controller
    this.#spans[rid] = span
    const prm = config.param
    const payload =
      prm !== undefined
        ? { typ: 'stream', rid, prc: procedure, prm }
        : { typ: 'stream', rid, prc: procedure }
    if (prm === undefined) {
      this.#logger.trace('create stream {procedure} with ID {rid}', { procedure, rid })
    } else {
      this.#logger.trace('create stream {procedure} with ID {rid} and param: {param}', {
        procedure,
        rid,
        param: prm,
      })
    }
    this.#events.fire('requestStart', { rid, procedure, type: controller.type })
    const sent = withActiveContext(spanCtx, () =>
      this.#write({
        payload: payload as unknown as AnyClientPayloadOf<Protocol>,
        header: config.header,
        rid,
        owner: controller,
      }),
    )

    this.#endSpanOnResult({ span, controller, meta: { rid, procedure }, providedSignal })

    const signal = this.#handleSignal(rid, controller, providedSignal)

    const call = createStream({
      id: rid,
      controller,
      signal,
      sent,
      readable: receive.readable,
      onSendError: () => {
        if (this.#controllers[rid] === controller) delete this.#controllers[rid]
      },
    })
    void call.catch(() => {})
    let disposed: Promise<void> | undefined
    const dispose = (reason = 'Dispose'): Promise<void> => {
      if (disposed != null) return disposed
      if (!controller.settled) {
        controller.abort(reason)
        controller.aborted(controller.abortSignal ?? controller.signal)
      }
      if (this.#controllers[rid] === controller) delete this.#controllers[rid]
      disposed = Promise.resolve()
      return disposed
    }
    return Object.assign(call, { dispose })
  }

  createChannel<
    Procedure extends keyof ClientDefinitions['Channels'] & string,
    T extends ClientDefinitions['Channels'][Procedure] = ClientDefinitions['Channels'][Procedure],
  >(
    procedure: Procedure,
    ...args: T['Param'] extends never
      ? [
          config?: {
            header?: AnyHeader
            id?: string
            param?: never
            signal?: AbortSignal
          },
        ]
      : [
          config: {
            header?: AnyHeader
            id?: string
            param: T['Param']
            signal?: AbortSignal
          },
        ]
  ): ChannelCall<T['Receive'], T['Send'], T['Result']> {
    const config = args[0] ?? {}
    const rid = config.id ?? this.#runtime.getRandomID()
    const verifyReply =
      typeof this.#verifyReply === 'function' ? this.#verifyReply(procedure) : this.#verifyReply
    if (verifyReply) {
      throw new Error('Reply verification only supports requests')
    }
    this.#assertAvailableID({ rid, verifyReply })

    const span = this.#tracer.startSpan(EnkakuSpanNames.CLIENT_CALL, {
      attributes: {
        [AttributeKeys.RPC_SYSTEM]: 'enkaku',
        [AttributeKeys.RPC_PROCEDURE]: procedure,
        [AttributeKeys.RPC_REQUEST_ID]: rid,
        [AttributeKeys.RPC_TYPE]: 'channel',
      },
    })
    const spanCtx = setSpanOnContext(undefined, span)

    const receive = createReplyPipe<T['Receive']>(this.#replyChecks)
    const writer = receive.writable.getWriter()
    const controller: StreamController<T['Receive'], T['Result']> = Object.assign(
      createController<T['Result']>(
        { type: 'channel', procedure, header: config.header, verifyReply },
        () => void writer.close().catch(() => {}),
      ),
      { receive: writer, fail: receive.fail },
    )

    const providedSignal = config.signal
    if (providedSignal?.aborted) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'Aborted before send' })
      span.end()
      this.#logger.debug('reject aborted channel creation {procedure} with ID {rid}', {
        procedure,
        rid,
      })
      void writer.close().catch(() => {})
      const send = async (_val: T['Send']) => {}
      const call = Object.assign(
        createStream({
          id: rid,
          controller,
          signal: providedSignal,
          sent: Promise.reject(providedSignal.reason),
          readable: receive.readable,
        }),
        { send, writable: writeTo(send) },
      )
      void call.catch(() => {})
      return Object.assign(call, { dispose: () => Promise.resolve() })
    }

    this.#controllers[rid] = controller
    this.#spans[rid] = span
    const prm = config.param
    const payload =
      prm !== undefined
        ? { typ: 'channel', rid, prc: procedure, prm }
        : { typ: 'channel', rid, prc: procedure }
    if (prm === undefined) {
      this.#logger.trace('create channel {procedure} with ID {rid}', { procedure, rid })
    } else {
      this.#logger.trace('create channel {procedure} with ID {rid} and param: {param}', {
        procedure,
        rid,
        param: prm,
      })
    }
    this.#events.fire('requestStart', { rid, procedure, type: controller.type })
    const sent = withActiveContext(spanCtx, () =>
      this.#write({
        payload: payload as unknown as AnyClientPayloadOf<Protocol>,
        header: config.header,
        rid,
        owner: controller,
      }),
    )

    this.#endSpanOnResult({ span, controller, meta: { rid, procedure }, providedSignal })

    const signal = this.#handleSignal(rid, controller, providedSignal)

    let disposed: Promise<void> | undefined
    const send = async (val: T['Send']) => {
      if (disposed != null) {
        throw new Error('Channel disposed')
      }
      const channelSpan = this.#spans[rid]
      if (channelSpan != null) {
        channelSpan.addEvent('channel.message.sent', {
          [EnkakuAttributeKeys.MESSAGE_DIRECTION]: 'send',
        })
      }
      this.#logger.trace('send value to channel {procedure} with ID {rid}: {value}', {
        procedure,
        rid,
        value: val,
      })
      await this.#write({
        payload: {
          typ: 'send',
          prc: procedure,
          rid,
          val,
        } as unknown as AnyClientPayloadOf<Protocol>,
        header: config.header,
        rid,
        owner: controller,
      })
    }

    const call = Object.assign(
      createStream({
        id: rid,
        controller,
        signal,
        sent,
        readable: receive.readable,
        onSendError: () => {
          if (this.#controllers[rid] === controller) delete this.#controllers[rid]
        },
      }),
      { send, writable: writeTo(send) },
    )
    void call.catch(() => {})
    const dispose = (reason = 'Dispose'): Promise<void> => {
      if (disposed != null) return disposed
      if (!controller.settled) {
        controller.abort(reason)
        controller.aborted(controller.abortSignal ?? controller.signal)
      }
      if (this.#controllers[rid] === controller) delete this.#controllers[rid]
      disposed = Promise.resolve()
      return disposed
    }
    return Object.assign(call, { dispose })
  }
}
