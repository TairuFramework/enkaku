import { defineErrors } from '@sozai/error'

export const EnkakuErrors = defineErrors('EK', {
  HANDLER_FAILED: { category: 'internal', public: true },
  TOKEN_EXPIRED: { category: 'unauthenticated', public: true },
  ACCESS_DENIED: { category: 'denied', public: true },
  CONTROLLER_LIMIT: { category: 'limited', public: true },
  HANDLER_LIMIT: { category: 'limited', public: true },
  HANDLER_TIMEOUT: { category: 'outcomeUnknown', public: true },
  MESSAGE_TOO_LARGE: { category: 'invalid', public: true },
  ENCRYPTION_REQUIRED: { category: 'invalid', public: true },
  INVALID_MESSAGE: { category: 'invalid', public: true },
  INVALID_MESSAGE_TIME: { category: 'invalid', public: true },
  REPLAY_DETECTED: { category: 'outcomeUnknown', public: true },
  REQUEST_ABORTED: { category: 'cancelled', public: true },
  DOCUMENT_MISSING: { category: 'conflict', public: true },
  NO_HANDLER: { category: 'unsupported', public: true },
  INVALID_ERROR_REPLY: 'internal',
  REPLY_UNSIGNED: 'outcomeUnknown',
  REPLY_INVALID_SIGNATURE: 'outcomeUnknown',
  REPLY_IDENTITY_MISMATCH: 'outcomeUnknown',
  REPLY_UNBOUND: 'outcomeUnknown',
  REPLY_UNKNOWN_TYPE: 'outcomeUnknown',
  INVALID_REPLY: 'outcomeUnknown',
  REQUEST_TIMEOUT: 'outcomeUnknown',
  CONNECTION_FAILED: 'unavailable',
  CONNECTION_LOST: 'outcomeUnknown',
  CLIENT_CLOSED: 'cancelled',
})

export type EnkakuErrorReason = keyof typeof EnkakuErrors.definitions
