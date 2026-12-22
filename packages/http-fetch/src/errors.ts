import { CodedError } from '@sozai/error'
import { getHTTPStatusCategory } from '@sozai/http-util'

import { type HTTPTransportErrorReason, HTTPTransportErrors } from './error-registry.js'

function getHTTPErrorReason(status: number): HTTPTransportErrorReason {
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

export class ResponseError extends CodedError {
  #response: Response

  constructor(response: Response, rid?: string) {
    const { status, statusText } = response
    super(
      HTTPTransportErrors.params(getHTTPErrorReason(status), {
        message: `Transport request failed with status ${status} (${statusText})`,
        data: rid == null ? { status } : { status, rid },
      }),
    )
    this.#response = response
  }

  get response(): Response {
    return this.#response
  }
}

const CONNECTION_FAILURES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
])

export function isConnectionFailure(error: unknown): boolean {
  const seen = new Set<object>()
  let current = error
  while (current != null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    if (
      'code' in current &&
      typeof current.code === 'string' &&
      CONNECTION_FAILURES.has(current.code)
    ) {
      return true
    }
    current = 'cause' in current ? current.cause : undefined
  }
  return false
}
