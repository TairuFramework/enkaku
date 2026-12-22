import { defineErrors } from '@sozai/error'

export const EnkakuErrors = defineErrors('EK', {
  HANDLER_FAILED: { category: 'internal', public: true },
  ACCESS_DENIED: { category: 'denied', public: true },
  CONTROLLER_LIMIT: { category: 'limited', public: true },
  HANDLER_LIMIT: { category: 'limited', public: true },
  HANDLER_TIMEOUT: { category: 'outcomeUnknown', public: true },
  MESSAGE_TOO_LARGE: { category: 'invalid', public: true },
  ENCRYPTION_REQUIRED: { category: 'invalid', public: true },
  INVALID_MESSAGE: { category: 'invalid', public: true },
  REPLAY_DETECTED: { category: 'invalid', public: true },
  REQUEST_ABORTED: { category: 'cancelled', public: true },
  DOCUMENT_MISSING: { category: 'conflict', public: true },
  NO_HANDLER: { category: 'unsupported', public: true },
  INVALID_ERROR_REPLY: 'internal',
  REPLY_UNSIGNED: 'invalid',
  REPLY_INVALID_SIGNATURE: 'invalid',
  REPLY_IDENTITY_MISMATCH: 'invalid',
  REPLY_UNBOUND: 'invalid',
  REQUEST_TIMEOUT: 'outcomeUnknown',
  CONNECTION_FAILED: 'unavailable',
  CONNECTION_LOST: 'outcomeUnknown',
  CLIENT_CLOSED: 'cancelled',
})

export type EnkakuErrorReason = keyof typeof EnkakuErrors.definitions
