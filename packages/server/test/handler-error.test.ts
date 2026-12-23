import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { fromErrorObject, toErrorObject } from '@sozai/error'
import { expect, test } from 'vitest'

import { type ProcedureHandlers, serve } from '../src/index.js'
import { TestErrors } from './error-registry.js'

type Protocol = {
  known: { type: 'request'; param: { type: 'string' }; result: { type: 'string' } }
}

async function call(handler: (() => never) | undefined) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const server = serve<Protocol>({
    requireAuth: false,
    handlers: { known: handler } as ProcedureHandlers<Protocol>,
    transport: transports.server,
  })
  try {
    await transports.client.write(
      createUnsignedToken({ payload: { typ: 'request', prc: 'known', rid: 'r1', prm: 'hi' } }),
    )
    return (await transports.client.read()).value?.payload
  } finally {
    await server.dispose()
    await transports.dispose()
  }
}

const generic = {
  code: 'EK01',
  msg: 'Handler execution failed',
  data: { reason: 'HANDLER_FAILED' },
}

test('sends a public error from another namespace', async () => {
  const error = TestErrors.create('STALE', { message: 'Pull first', data: { modelID: 'm' } })
  expect(
    await call(() => {
      throw error
    }),
  ).toMatchObject({
    code: 'KB06',
    msg: 'Pull first',
    data: { reason: 'STALE', modelID: 'm' },
  })
})

test.each([
  ['a plain error', new Error('/private/path')],
  ['an internal coded error', TestErrors.create('SECRET', { message: 'private' })],
  ['a wrapped public error', new Error('private', { cause: TestErrors.create('STALE') })],
  ['an error received from a peer', fromErrorObject(toErrorObject(TestErrors.create('STALE')))],
  ['a string', 'private'],
])('hides %s', async (_name, error) => {
  expect(
    await call(() => {
      throw error
    }),
  ).toEqual({ typ: 'error', rid: 'r1', ...generic })
})

test('reports a missing handler', async () => {
  expect(await call(undefined)).toMatchObject({
    code: 'EK11',
    data: { reason: 'NO_HANDLER' },
    msg: 'No handler for procedure: known',
  })
})
