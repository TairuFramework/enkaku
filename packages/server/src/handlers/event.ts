import {
  type ClientMessage,
  EnkakuErrors,
  type EventPayloadOf,
  type ProtocolDefinition,
} from '@enkaku/protocol'
import { toPromise } from '@sozai/async'
import { CodedError, isPublicError } from '@sozai/error'

import { HandlerError } from '../error.js'
import type { EventHandler, EventHandlerContext, HandlerContext } from '../types.js'
import { emitHandlerError, getErrorName, isRedacted, redactedErrorFields } from '../utils.js'

export type EventMessageOf<
  Protocol extends ProtocolDefinition,
  Procedure extends keyof Protocol & string = keyof Protocol & string,
> = ClientMessage<EventPayloadOf<Procedure, Protocol[Procedure]>>

export function handleEvent<
  Protocol extends ProtocolDefinition,
  Procedure extends keyof Protocol & string,
>(ctx: HandlerContext<Protocol>, msg: EventMessageOf<Protocol, Procedure>): Error | Promise<void> {
  const handler = ctx.handlers[msg.payload.prc] as EventHandler<Protocol, Procedure>
  if (handler == null) {
    return EnkakuErrors.create('NO_HANDLER', {
      message: `No handler for procedure: ${msg.payload.prc}`,
    })
  }

  const data = msg.payload.data
  const redacted = isRedacted(ctx, msg.payload.prc)
  if (redacted) {
    ctx.logger.trace('handle event {procedure}', { procedure: msg.payload.prc })
  } else if (data == null) {
    ctx.logger.trace('handle event {procedure} without data', {
      procedure: msg.payload.prc,
    })
  } else {
    ctx.logger.trace('handle event {procedure} with data: {data}', {
      procedure: msg.payload.prc,
      data: msg.payload.data,
    })
  }

  const handlerContext = { message: msg, data } as unknown as EventHandlerContext<
    Protocol,
    Procedure
  >
  return toPromise(() => handler(handlerContext)).catch((cause) => {
    let error: CodedError
    if (cause instanceof Error && !(cause instanceof HandlerError) && !isPublicError(cause)) {
      const { code, data } = EnkakuErrors.params('HANDLER_FAILED')
      error = new CodedError({ code, data, cause, message: cause.message })
    } else {
      error = HandlerError.from(cause)
    }

    if (redacted) {
      ctx.logger.debug('handler error for event {procedure}: {name} with code {code}', {
        procedure: msg.payload.prc,
        ...redactedErrorFields(error),
        name: getErrorName(cause),
      })
    } else if (data == null) {
      ctx.logger.debug('handler error for event {procedure} without data: {error}', {
        procedure: msg.payload.prc,
        error,
      })
    } else {
      ctx.logger.debug('handler error for event {procedure} with data {data}: {error}', {
        procedure: msg.payload.prc,
        data,
        error,
      })
    }

    emitHandlerError({ events: ctx.events, category: 'handler', error, payload: msg.payload })
  })
}
