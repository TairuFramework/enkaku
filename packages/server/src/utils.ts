import { type AnyServerPayloadOf, EnkakuErrors, type ProtocolDefinition } from '@enkaku/protocol'
import { toPromise } from '@sozai/async'
import { type CodedError, formatErrorCode, parseErrorCode } from '@sozai/error'
import type { Logger } from '@sozai/log'

import { HandlerError } from './error.js'
import type {
  HandlerContext,
  HandlerController,
  HandlerErrorCategory,
  HandlerErrorMessageType,
  ReplyMetadata,
  ServerEmitter,
} from './types.js'

export type EmitHandlerErrorParams = {
  events: ServerEmitter
  category: HandlerErrorCategory
  error: CodedError
  payload: { typ: string } & Record<string, unknown>
}

export function emitHandlerError({
  events,
  category,
  error,
  payload,
}: EmitHandlerErrorParams): void {
  events.fire('handlerError', {
    error,
    payload,
    category,
    messageType: payload.typ as HandlerErrorMessageType,
  })
}

export function isRedacted(
  context: { redact?: (procedure: string) => boolean },
  procedure: string | undefined,
): boolean {
  return procedure != null && context.redact?.(procedure) === true
}

export function getErrorName(cause: unknown): string | undefined {
  return cause instanceof Error ? cause.name : undefined
}

type LogFailureParams = {
  logger: Logger
  redacted: boolean
  message: string
  cause: unknown
}

export function logFailure({ logger, redacted, message, cause }: LogFailureParams): void {
  if (redacted) {
    logger.warn(`${message}: {name}`, { name: getErrorName(cause) })
  } else {
    logger.warn(message, { cause })
  }
}

type LogListenerErrorParams = {
  logger: Logger
  redacted: boolean
  event: string
  cause: unknown
}

export function logListenerError({ logger, redacted, event, cause }: LogListenerErrorParams): void {
  if (redacted) {
    logger.warn('listener for {event} failed: {name}', { event, name: getErrorName(cause) })
  } else {
    logger.warn('listener for {event} failed', { event, cause })
  }
}

function canSend(controller: HandlerController | undefined): boolean {
  if (controller == null) {
    return false
  }
  const { signal } = controller
  return !signal.aborted || signal.reason === 'Close'
}

export function redactedErrorFields(error: CodedError) {
  const { code } = error
  const reason = parseErrorCode(formatErrorCode(error))?.reason
  return reason === undefined ? { code } : { code, reason }
}

type LogHandlerErrorRedactedParams = {
  logger: Logger
  payload: { typ: string; prc: string; rid: string }
  error: HandlerError
  name: string | undefined
  sendable: boolean
}

function logHandlerErrorRedacted(params: LogHandlerErrorRedactedParams): void {
  const { logger, payload, error, name, sendable } = params
  const properties = {
    type: payload.typ,
    procedure: payload.prc,
    rid: payload.rid,
    ...redactedErrorFields(error),
    name,
  }
  logger.warn('handler {procedure} (rid={rid}) threw {name} with code {code}', properties)
  if (sendable) {
    logger.trace('send error to {type} {procedure} with ID {rid}: {code}', properties)
  } else {
    logger.debug(
      'handler error for {type} {procedure} with ID {rid} cannot be sent to client: {code}',
      properties,
    )
  }
}

export type ExecuteHandlerParams<Protocol extends ProtocolDefinition> = {
  context: HandlerContext<Protocol>
  payload: { typ: string; prc: string; rid: string }
  execute: () => unknown
  beforeEnd?: () => Promise<void>
  reply?: ReplyMetadata
}

export async function executeHandler<Protocol extends ProtocolDefinition>(
  params: ExecuteHandlerParams<Protocol>,
): Promise<void> {
  const { context, payload, execute, beforeEnd, reply } = params
  const controller = context.controllers[payload.rid]
  const redacted = isRedacted(context, payload.prc)
  try {
    const val = await toPromise(execute)
    if (beforeEnd != null) {
      await beforeEnd()
    }
    if (canSend(controller)) {
      if (redacted) {
        context.logger.trace('send result to {type} {procedure} with ID {rid}', {
          type: payload.typ,
          procedure: payload.prc,
          rid: payload.rid,
        })
      } else {
        context.logger.trace('send result to {type} {procedure} with ID {rid}: {result}', {
          type: payload.typ,
          procedure: payload.prc,
          rid: payload.rid,
          result: val,
        })
      }
      await context.send(
        {
          typ: 'result',
          rid: payload.rid,
          val,
        } as unknown as AnyServerPayloadOf<Protocol>,
        { rid: payload.rid, reply },
      )
    }
  } catch (cause) {
    if (beforeEnd != null) {
      await beforeEnd()
    }
    const error = HandlerError.from(cause)
    if (redacted) {
      logHandlerErrorRedacted({
        logger: context.logger,
        payload,
        error,
        name: getErrorName(cause),
        sendable: canSend(controller),
      })
    } else {
      context.logger.warn('handler {procedure} (rid={rid}) threw: {message}', {
        procedure: payload.prc,
        rid: payload.rid,
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      })
    }
    if (canSend(controller)) {
      if (!redacted) {
        context.logger.trace('send error to {type} {procedure} with ID {rid}: {error}', {
          type: payload.typ,
          procedure: payload.prc,
          rid: payload.rid,
          error,
        })
      }
      await context.send(error.toPayload(payload.rid), {
        rid: payload.rid,
        reply,
      })
    } else if (!redacted) {
      context.logger.debug(
        'handler error for {type} {procedure} with ID {rid} cannot be sent to client: {error}',
        {
          type: payload.typ,
          procedure: payload.prc,
          rid: payload.rid,
          error,
        },
      )
    }
    emitHandlerError({ events: context.events, category: 'handler', error, payload })
  } finally {
    try {
      if (controller?.clientAborted === true && controller.signal.reason !== 'Close') {
        const error = new HandlerError(
          EnkakuErrors.params('REQUEST_ABORTED', { message: 'Request aborted' }),
        )
        await context.send(error.toPayload(payload.rid), {
          rid: payload.rid,
          reply,
        })
      }
    } finally {
      if (context.controllers[payload.rid] === controller) delete context.controllers[payload.rid]
    }
  }
}
