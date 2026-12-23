import {
  type ClientMessage,
  EnkakuErrors,
  type ProtocolDefinition,
  type RequestPayloadOf,
} from '@enkaku/protocol'

import { HandlerError } from '../error.js'
import type { HandlerContext, ReplyMetadata, RequestController, RequestHandler } from '../types.js'
import { executeHandler, isRedacted } from '../utils.js'

export type RequestMessageOf<
  Protocol extends ProtocolDefinition,
  Procedure extends keyof Protocol & string = keyof Protocol & string,
> = ClientMessage<RequestPayloadOf<Procedure, Protocol[Procedure]>>

export type HandleRequestParams<
  Protocol extends ProtocolDefinition,
  Procedure extends keyof Protocol & string,
> = {
  context: HandlerContext<Protocol>
  message: RequestMessageOf<Protocol, Procedure>
  reply?: ReplyMetadata
}

export function handleRequest<
  Protocol extends ProtocolDefinition,
  Procedure extends keyof Protocol & string,
>({
  context: ctx,
  message: msg,
  reply,
}: HandleRequestParams<Protocol, Procedure>): Error | Promise<void> {
  const handler = ctx.handlers[msg.payload.prc] as unknown as RequestHandler<Protocol, Procedure>
  if (handler == null) {
    return EnkakuErrors.create('NO_HANDLER', {
      message: `No handler for procedure: ${msg.payload.prc}`,
    })
  }

  const param = msg.payload.prm
  const redacted = isRedacted(ctx, msg.payload.prc)
  if (param == null || redacted) {
    ctx.logger.trace('handle request {procedure} with ID {rid}', {
      procedure: msg.payload.prc,
      rid: msg.payload.rid,
    })
  } else {
    ctx.logger.trace('handle request {procedure} with ID {rid} and param: {param}', {
      procedure: msg.payload.prc,
      rid: msg.payload.rid,
      param,
    })
  }

  const issuer = (msg.payload as Record<string, unknown>).iss as string | undefined
  const controller: RequestController = Object.assign(new AbortController(), {
    issuer,
    procedure: msg.payload.prc,
    sendTimeout: () => {
      const error = new HandlerError(
        EnkakuErrors.params('HANDLER_TIMEOUT', { message: 'Request timeout' }),
      )
      return ctx.send(error.toPayload(msg.payload.rid), {
        rid: msg.payload.rid,
        reply,
      })
    },
  })
  ctx.controllers[msg.payload.rid] = controller

  const handlerContext = {
    message: msg,
    param: msg.payload.prm,
    signal: controller.signal,
  }
  return executeHandler({
    context: ctx,
    payload: msg.payload,
    reply,
    // @ts-expect-error handler context types
    execute: () => handler(handlerContext),
  })
}
