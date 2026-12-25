import { isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { type EnkakuErrorReason, EnkakuErrors } from '../src/index.js'

const PUBLIC = {
  HANDLER_FAILED: 'EK01',
  TOKEN_EXPIRED: 'EK03',
  ACCESS_DENIED: 'EK04',
  CONTROLLER_LIMIT: 'EK07',
  HANDLER_LIMIT: 'EK07',
  HANDLER_TIMEOUT: 'EK09',
  MESSAGE_TOO_LARGE: 'EK02',
  ENCRYPTION_REQUIRED: 'EK02',
  INVALID_MESSAGE: 'EK02',
  INVALID_MESSAGE_TIME: 'EK02',
  REPLAY_DETECTED: 'EK09',
  REQUEST_ABORTED: 'EK10',
  DOCUMENT_MISSING: 'EK06',
  NO_HANDLER: 'EK11',
}
const LOCAL = {
  INVALID_ERROR_REPLY: 'EK01',
  REPLY_UNSIGNED: 'EK09',
  REPLY_INVALID_SIGNATURE: 'EK09',
  REPLY_IDENTITY_MISMATCH: 'EK09',
  REPLY_UNBOUND: 'EK09',
  REPLY_UNKNOWN_TYPE: 'EK09',
  INVALID_REPLY: 'EK09',
  REQUEST_TIMEOUT: 'EK09',
  CONNECTION_FAILED: 'EK08',
  CONNECTION_LOST: 'EK09',
  CLIENT_CLOSED: 'EK10',
}

test('declares every reason with its code and visibility', () => {
  const errors = Object.keys(EnkakuErrors.definitions).map((reason) => {
    return EnkakuErrors.create(reason as EnkakuErrorReason)
  })
  const codes = (isPublic: boolean) => {
    return Object.fromEntries(
      errors.filter((e) => isPublicError(e) === isPublic).map((e) => [e.reason, e.code]),
    )
  }
  expect(codes(true)).toEqual(PUBLIC)
  expect(codes(false)).toEqual(LOCAL)
})
