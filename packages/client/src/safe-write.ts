import { isBenignTeardownError } from '@sozai/async'
import type { Logger } from '@sozai/log'

import { connectionFailure, toConnectionError } from './connection-error.js'
import { ConnectionError } from './error.js'
import type { ClientEmitter, ClientEvents } from './events.js'

export type WriteTarget = { openFailed?: boolean; write: (message: unknown) => Promise<void> }

export type SafeWriteParams = {
  transport: WriteTarget
  message: unknown
  rid?: string
  events: ClientEmitter
  logger: Logger
  signal: AbortSignal
  request?: ClientEvents['requestWritten']
  onHandoff?: () => void
  onWritten?: () => void
  onEventFailure?: (error: Error) => void
  onFailure?: (error: Error) => void
}

export async function safeWrite(params: SafeWriteParams): Promise<void> {
  const { transport, message, rid, events, logger, signal, onFailure } = params
  try {
    params.onHandoff?.()
    await transport.write(message)
    params.onWritten?.()
    if (params.request != null) events.fire('requestWritten', params.request)
    return
  } catch (error) {
    const dropped = isBenignTeardownError(error) && signal.aborted
    let eventError: Error | undefined
    if (rid == null) {
      if (!dropped) {
        eventError = toConnectionError({
          cause: error,
          handedOff: true,
          openFailed: transport.openFailed,
        })
      } else if (signal.reason instanceof ConnectionError) {
        eventError = connectionFailure(signal.reason.cause, !transport.openFailed)
      }
      if (eventError) params.onEventFailure?.(eventError)
    }

    if (dropped) {
      try {
        await events.emit('writeDropped', { rid, reason: 'disposing', error: error as Error })
      } catch (cause) {
        logger.warn('listener for {event} failed', { event: 'writeDropped', cause })
      }
    } else {
      try {
        await events.emit('writeFailed', { error: error as Error, rid })
      } catch (cause) {
        logger.warn('listener for {event} failed', { event: 'writeFailed', cause })
      }
      if (rid != null) onFailure?.(error as Error)
    }
    if (eventError) throw eventError
  }
}
