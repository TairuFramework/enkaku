import { type AnyServerPayloadOf, EnkakuErrors, type ProtocolDefinition } from '@enkaku/protocol'
import { toPromise } from '@sozai/async'
import type { CodedError } from '@sozai/error'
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

export function emitHandlerError(
  events: ServerEmitter,
  category: HandlerErrorCategory,
  error: CodedError,
  payload: { typ: string } & Record<string, unknown>,
): void {
  events.emit('handlerError', {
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

function canSend(controller: HandlerController | undefined): boolean {
  if (controller == null) {
    return false
  }
  const { signal } = controller
  return !signal.aborted || signal.reason === 'Close'
}

type LogHandlerErrorRedactedParams = {
  logger: Logger
  payload: { typ: string; prc: string; rid: string }
  code: string
  reason: string
  name: string | undefined
  sendable: boolean
}

function logHandlerErrorRedacted(params: LogHandlerErrorRedactedParams): void {
  const { logger, payload, code, reason, name, sendable } = params
  const properties = {
    type: payload.typ,
    procedure: payload.prc,
    rid: payload.rid,
    code,
    reason,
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
        code: error.code,
        reason: error.reason,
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
    emitHandlerError(context.events, 'handler', error, payload)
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
      delete context.controllers[payload.rid]
    }
  }
}
