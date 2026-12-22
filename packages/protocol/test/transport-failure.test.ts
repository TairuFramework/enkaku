import { expect, test } from 'vitest'

import { getTransportFailure, markTransportFailure } from '../src/index.js'

test('the transport marker is local, non-enumerable and shared across package copies', () => {
  const message = { payload: { typ: 'error' } }
  const failure = {
    code: 'EK09',
    msg: 'proxy',
    data: { reason: 'HTTP_OUTCOME_UNKNOWN', status: 502 },
  }
  expect(markTransportFailure(message, failure)).toBe(message)
  expect(
    Object.getOwnPropertyDescriptor(message, Symbol.for('enkaku.transportFailure')),
  ).toMatchObject({
    enumerable: false,
    value: failure,
  })
  expect(getTransportFailure(message)).toBe(failure)
  expect(getTransportFailure(JSON.parse(JSON.stringify(message)))).toBeUndefined()
  expect(getTransportFailure(null)).toBeUndefined()
})
