import { EnkakuErrors } from '@enkaku/protocol'
import { DisposeInterruption } from '@sozai/async'
import { findCodedErrors, isErrorObject } from '@sozai/error'

import { ConnectionError, RequestError } from './error.js'

export function connectionFailure(cause: unknown, handedOff: boolean): ConnectionError {
  const message =
    cause instanceof Error && !(cause instanceof DisposeInterruption)
      ? cause.message
      : 'Transport disposed'
  return new ConnectionError(
    EnkakuErrors.params(handedOff ? 'CONNECTION_LOST' : 'CONNECTION_FAILED', { cause, message }),
  )
}

export type ToConnectionErrorParams = {
  cause: unknown
  rid?: string
  handedOff: boolean
  openFailed?: boolean
  followup?: boolean
}

export function toConnectionError({
  cause,
  rid,
  handedOff,
  openFailed,
  followup,
}: ToConnectionErrorParams): RequestError {
  if (openFailed) return connectionFailure(cause, false)

  const match = findCodedErrors(cause).find(({ data }) => data.rid === rid)
  if (match && followup && match.category === 'unavailable') {
    return connectionFailure(cause, true)
  }
  if (match) {
    const { rid: _rid, ...data } = match.data
    const message = isErrorObject(match.error)
      ? match.error.message
      : cause instanceof Error
        ? cause.message
        : undefined
    return new RequestError({ code: match.code, data, message, cause })
  }

  return connectionFailure(cause, handedOff)
}
