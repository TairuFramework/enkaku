import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import { expect, onTestFinished, test, vi } from 'vitest'

import { serve } from '../src/index.js'

const issueCounts = vi.hoisted((): Array<number> => [])

vi.mock('@sozai/schema', async (importOriginal) => {
  const original = await importOriginal<typeof import('@sozai/schema')>()
  return {
    ...original,
    createValidator: (...args: Parameters<typeof original.createValidator>) => {
      const validator = original.createValidator(...args)
      return (value: unknown) => {
        const result = validator(value)
        issueCounts.push(result.issues?.length ?? 0)
        return result
      }
    },
  }
})

const protocol = {
  list: {
    type: 'request',
    param: { type: 'array', items: { type: 'string' } },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

test('a refused message has as many issues with one wrong item as with 10,000', async () => {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const server = serve<Protocol>({
    protocol,
    requireAuth: false,
    transport: transports.server,
    handlers: { list: () => 'ok' },
  })
  onTestFinished(async () => {
    await server.dispose()
    await transports.dispose()
  })
  for (const length of [1, 10_000]) {
    const payload = { typ: 'request', prc: 'list', rid: 'r', prm: new Array(length).fill(1) }
    await transports.client.write(
      createUnsignedToken({ payload }) as unknown as AnyClientMessageOf<Protocol>,
    )
    expect((await transports.client.read()).value?.payload).toMatchObject({ code: 'EK02' })
  }
  expect(issueCounts).toHaveLength(2)
  expect(issueCounts[1]).toBe(issueCounts[0])
  expect(issueCounts[0]).toBeGreaterThan(0)
})
