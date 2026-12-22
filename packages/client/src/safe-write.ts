import { isBenignTeardownError } from '@sozai/async'

import { connectionFailure, toConnectionError } from './connection-error.js'
import { ConnectionError } from './error.js'
import type { ClientEmitter, ClientEvents } from './events.js'

export type WriteTarget = { openFailed?: boolean; write: (message: unknown) => Promise<void> }

export type SafeWriteParams = {
  transport: WriteTarget
  message: unknown
  rid?: string
  events: ClientEmitter
  signal: AbortSignal
  request?: ClientEvents['requestWritten']
  onHandoff?: () => void
  onWritten?: () => void
  onFailure?: (error: Error) => void
}

export async function safeWrite(params: SafeWriteParams): Promise<void> {
  const { transport, message, rid, events, signal, onFailure } = params
  try {
    params.onHandoff?.()
    await transport.write(message)
    params.onWritten?.()
    if (params.request != null) events.fire('requestWritten', params.request)
    return
  } catch (error) {
    if (isBenignTeardownError(error) && signal.aborted) {
      await events.emit('writeDropped', {
        rid,
        reason: 'disposing',
        error: error as Error,
      })
      if (rid == null && signal.reason instanceof ConnectionError) {
        throw connectionFailure(signal.reason.cause, !transport.openFailed)
      }
      return
    }
    await events.emit('writeFailed', { error: error as Error, rid })
    onFailure?.(error as Error)
    if (rid == null) {
      throw toConnectionError({ cause: error, handedOff: true, openFailed: transport.openFailed })
    }
  }
}
