export const ErrorCodes = {
  HANDLER_ERROR: 'EK01',
  ACCESS_DENIED: 'EK02',
  CONTROLLER_LIMIT: 'EK03',
  HANDLER_LIMIT: 'EK04',
  TIMEOUT: 'EK05',
  MESSAGE_TOO_LARGE: 'EK06',
  ENCRYPTION_REQUIRED: 'EK07',
  INVALID_MESSAGE: 'EK08',
  REPLAY_DETECTED: 'EK09',
  REQUEST_ABORTED: 'EK10',
} as const

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]
