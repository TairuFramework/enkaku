import { defineErrors } from '@sozai/error'

export const HTTPTransportErrors = defineErrors('EK', {
  HTTP_INVALID: 'invalid',
  HTTP_UNAUTHENTICATED: 'unauthenticated',
  HTTP_DENIED: 'denied',
  HTTP_NOT_FOUND: 'notFound',
  HTTP_LIMITED: 'limited',
  HTTP_OUTCOME_UNKNOWN: 'outcomeUnknown',
})

export type HTTPTransportErrorReason = keyof typeof HTTPTransportErrors.definitions
