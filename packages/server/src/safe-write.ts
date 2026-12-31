import type { AnyServerMessageOf, ProtocolDefinition, ServerTransportOf } from '@enkaku/protocol'
import { createUnsignedToken, type SigningIdentity } from '@kokuin/token'
import { isBenignTeardownError } from '@sozai/async'

import type { HandlerContext, ReplyMetadata, ServerReply } from './types.js'
import { logListenerError } from './utils.js'

export type SafeWriteParams<Protocol extends ProtocolDefinition> = {
  transport: ServerTransportOf<Protocol>
  payload: ServerReply<Protocol>
  reply?: ReplyMetadata
  identity?: SigningIdentity
  signReply?: boolean | ((procedure: string) => boolean)
  omitSignedData?: boolean
  rid?: string
  ctx: HandlerContext<Protocol>
}

export async function safeWrite<Protocol extends ProtocolDefinition>(
  params: SafeWriteParams<Protocol>,
): Promise<void> {
  const { transport, payload, rid, ctx, reply, identity, signReply } = params
  let writing = false
  try {
    const selected =
      reply?.signatureVerified === true &&
      reply.jti != null &&
      identity != null &&
      (typeof signReply === 'function' ? signReply(reply.procedure) : signReply === true)
    const token = selected
      ? await identity.signToken({
          ...(reply.shortIssuer ? { embedLongForm: false } : {}),
          payload: { ...payload, req: reply.jti, iat: Math.floor(Date.now() / 1000) },
        })
      : createUnsignedToken({ payload })
    writing = true
    let message: Omit<typeof token, 'data'> = token
    if (selected && params.omitSignedData) {
      const { data: _data, ...outgoing } = token
      message = outgoing
    }
    await transport.write(message as AnyServerMessageOf<Protocol>)
    return
  } catch (error) {
    const controller = rid != null ? ctx.controllers[rid] : undefined
    const controllerReason = controller?.signal.aborted ? controller.signal.reason : undefined
    const errorBenign = isBenignTeardownError(error)
    const reasonBenign = isBenignTeardownError(controllerReason)
    const disposing = ctx.signal.aborted
    const swallow =
      writing &&
      (errorBenign || reasonBenign) &&
      (disposing || (controller?.signal.aborted && reasonBenign))

    if (swallow) {
      const reason = disposing ? 'disposing' : controller?.signal.aborted ? 'aborted' : 'benign'
      try {
        await ctx.events.emit('writeDropped', { rid, reason, error: error as Error })
      } catch (cause) {
        logListenerError({
          logger: ctx.logger,
          redacted: ctx.redact != null,
          event: 'writeDropped',
          cause,
        })
      }
      return
    }

    try {
      await ctx.events.emit('writeFailed', { error: error as Error, rid })
    } catch (cause) {
      logListenerError({
        logger: ctx.logger,
        redacted: ctx.redact != null,
        event: 'writeFailed',
        cause,
      })
    }
    if (controller != null && !controller.signal.aborted) {
      controller.abort('Transport')
    }
  }
}
