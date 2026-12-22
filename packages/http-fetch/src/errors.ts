import { CodedError } from '@sozai/error'
import { getHTTPStatusCategory } from '@sozai/http-util'

import { type HTTPTransportErrorReason, HTTPTransportErrors } from './error-registry.js'

function getHTTPErrorReason(status: number): HTTPTransportErrorReason {
  if (status === 409 || status === 499) return 'HTTP_OUTCOME_UNKNOWN'
  switch (getHTTPStatusCategory(status)) {
    case 'invalid':
      return 'HTTP_INVALID'
    case 'unauthenticated':
      return 'HTTP_UNAUTHENTICATED'
    case 'denied':
      return 'HTTP_DENIED'
    case 'notFound':
      return 'HTTP_NOT_FOUND'
    case 'limited':
      return 'HTTP_LIMITED'
    default:
      return 'HTTP_OUTCOME_UNKNOWN'
  }
}

type ResponseErrorOptions = { rid?: string; outcomeUnknown: boolean }

export class ResponseError extends CodedError {
  #response: Response

  constructor(response: Response, options?: string | ResponseErrorOptions) {
    const rid = typeof options === 'string' ? options : options?.rid
    const outcomeUnknown = typeof options === 'object' && options.outcomeUnknown
    const { status, statusText } = response
    super(
      HTTPTransportErrors.params(
        outcomeUnknown ? 'HTTP_OUTCOME_UNKNOWN' : getHTTPErrorReason(status),
        {
          message: `Transport request failed with status ${status} (${statusText})`,
          data: rid == null ? { status } : { status, rid },
        },
      ),
    )
    this.name = 'ResponseError'
    this.#response = response
  }

  get response(): Response {
    return this.#response
  }
}

export function isConnectionFailure(error: unknown, seen = new Set<object>()): boolean {
  let current = error
  while (current != null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    if (current instanceof AggregateError) {
      return (
        current.errors.length > 0 &&
        current.errors.every((entry: unknown) => isConnectionFailure(entry, new Set(seen)))
      )
    }
    if ('code' in current) {
      switch (current.code) {
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
        case 'UND_ERR_CONNECT_TIMEOUT':
          return true
        case 'ECONNREFUSED':
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
          return 'syscall' in current && current.syscall === 'connect'
      }
    }
    current = 'cause' in current ? current.cause : undefined
  }
  return false
}
