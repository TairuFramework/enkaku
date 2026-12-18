import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import type { Identity } from '@kokuin/token'
import { afterEach, expect, test } from 'vitest'

import { Client } from '../src/index.js'

const protocol = {
  request: { type: 'request', result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function createClient(identity: Promise<Identity>): Client<Protocol> {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const client = new Client<Protocol>({ transport: transports.client, identity })
  cleanups.push(async () => {
    await client.dispose()
    await transports.dispose()
  })
  return client
}

async function captureUnhandledRejections(run: () => Promise<void>): Promise<Array<unknown>> {
  const rejections: Array<unknown> = []
  const onRejection = (reason: unknown) => {
    rejections.push(reason)
  }
  process.on('unhandledRejection', onRejection)
  try {
    await run()
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  return rejections
}

test('a pending identity that rejects before any call is not an unhandled rejection', async () => {
  const identity = Promise.withResolvers<Identity>()
  const failure = new Error('identity unavailable')

  const rejections = await captureUnhandledRejections(async () => {
    createClient(identity.promise)
    identity.reject(failure)
  })

  expect(rejections).toEqual([])
})

test('a call after the identity rejected fails with the identity error', async () => {
  const identity = Promise.withResolvers<Identity>()
  const failure = new Error('identity unavailable')
  const client = createClient(identity.promise)
  identity.reject(failure)

  await expect(client.request('request')).rejects.toBe(failure)
})
