import { EnkakuErrors } from '@enkaku/protocol'
import { DisposeInterruption } from '@sozai/async'
import { findCodedErrors, isErrorObject } from '@sozai/error'

import { ConnectionError, RequestError } from './error.js'

export type ToConnectionErrorParams = { cause: unknown; rid: string; handedOff: boolean }

function connectFailed(error: unknown): boolean {
  let cause = error
  const seen = new Set<object>()
  while (cause != null && typeof cause === 'object' && !seen.has(cause)) {
    if ('syscall' in cause && cause.syscall === 'connect') return true
    seen.add(cause)
    cause = 'cause' in cause ? cause.cause : undefined
  }
  return false
}

export function connectionFailure(cause: unknown, handedOff: boolean): ConnectionError {
  const message =
    cause instanceof Error && !(cause instanceof DisposeInterruption)
      ? cause.message
      : 'Transport disposed'
  return new ConnectionError(
    EnkakuErrors.params(handedOff ? 'CONNECTION_LOST' : 'CONNECTION_FAILED', { cause, message }),
  )
}

export function toConnectionError(params: ToConnectionErrorParams): RequestError {
  return classifyFailure(params, 'initial')
}

type FailureParams = { cause: unknown; rid?: string; handedOff: boolean }

export function classifyFailure(
  { cause, rid, handedOff }: FailureParams,
  source: 'initial' | 'shared' | 'followup',
): RequestError {
  const errors = findCodedErrors(cause)
  const match = rid == null ? undefined : errors.find(({ data }) => data.rid === rid)
  if (match && source === 'followup' && match.category === 'unavailable') {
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

  return connectionFailure(
    cause,
    handedOff && (source !== 'initial' || errors.length > 0 || !connectFailed(cause)),
  )
}
