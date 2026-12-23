import { EnkakuAttributeKeys } from '@enkaku/otel'
import type {
  AnyServerPayloadOf,
  ClientMessage,
  ProtocolDefinition,
  StreamPayloadOf,
} from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import { getActiveSpan } from '@sozai/otel'
import { createPipe, writeTo } from '@sozai/stream'

import type { HandlerContext, ReceiveType, RequestController, StreamHandler } from '../types.js'
import { executeHandler, isRedacted } from '../utils.js'

export type StreamMessageOf<
  Protocol extends ProtocolDefinition,
  Procedure extends keyof Protocol & string = keyof Protocol & string,
> = ClientMessage<StreamPayloadOf<Procedure, Protocol[Procedure]>>

export function handleStream<
  Protocol extends ProtocolDefinition,
  Procedure extends keyof Protocol & string,
>(ctx: HandlerContext<Protocol>, msg: StreamMessageOf<Protocol, Procedure>): Error | Promise<void> {
  const handler = ctx.handlers[msg.payload.prc] as unknown as StreamHandler<Protocol, Procedure>
  if (handler == null) {
    return EnkakuErrors.create('NO_HANDLER', {
      message: `No handler for procedure: ${msg.payload.prc}`,
    })
  }

  const param = msg.payload.prm
  const redacted = isRedacted(ctx, msg.payload.prc)
  if (param == null || redacted) {
    ctx.logger.trace('handle stream {procedure} with ID {rid}', {
      procedure: msg.payload.prc,
      rid: msg.payload.rid,
    })
  } else {
    ctx.logger.trace('handle stream {procedure} with ID {rid} and param: {param}', {
      procedure: msg.payload.prc,
      rid: msg.payload.rid,
      param,
    })
  }

  const activeSpan = getActiveSpan()

  const issuer = (msg.payload as Record<string, unknown>).iss as string | undefined
  const controller: RequestController = Object.assign(new AbortController(), {
    issuer,
    procedure: msg.payload.prc,
  })
  ctx.controllers[msg.payload.rid] = controller

  const receiveStream = createPipe<ReceiveType<Protocol, Procedure>>({
    highWaterMark: ctx.streamHighWaterMark ?? 1,
  })
  const pipePromise = receiveStream.readable.pipeTo(
    writeTo<ReceiveType<Protocol, Procedure>>(async (val) => {
      if (controller.signal.aborted) {
        return
      }
      if (activeSpan != null) {
        activeSpan.addEvent('stream.message.sent', {
          [EnkakuAttributeKeys.MESSAGE_DIRECTION]: 'send',
        })
      }
      if (redacted) {
        ctx.logger.trace('send value to stream {procedure} with ID {rid}', {
          procedure: msg.payload.prc,
          rid: msg.payload.rid,
        })
      } else {
        ctx.logger.trace('send value to stream {procedure} with ID {rid}: {val}', {
          procedure: msg.payload.prc,
          rid: msg.payload.rid,
          val,
        })
      }
      await ctx.send(
        {
          typ: 'receive',
          rid: msg.payload.rid,
          val,
        } as unknown as AnyServerPayloadOf<Protocol>,
        { rid: msg.payload.rid },
      )
    }),
  )

  void Promise.allSettled([pipePromise])

  const handlerContext = {
    message: msg,
    param: msg.payload.prm,
    signal: controller.signal,
    writable: receiveStream.writable,
  }

  return executeHandler({
    context: ctx,
    payload: msg.payload,
    // @ts-expect-error handler context types
    execute: () => handler(handlerContext),
    beforeEnd: () => receiveStream.drain(pipePromise),
  })
}
