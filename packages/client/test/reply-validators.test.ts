import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createValidator, type Schema } from '@sozai/schema'
import { expect, onTestFinished, test, vi } from 'vitest'

import { Client } from '../src/index.js'

const issueCounts = vi.hoisted((): Array<number> => [])

vi.mock('@sozai/schema', async (importOriginal) => {
  const original = await importOriginal<typeof import('@sozai/schema')>()
  return {
    ...original,
    createValidator: vi.fn((...args: Parameters<typeof original.createValidator>) => {
      const validator = original.createValidator(...args)
      return (value: unknown) => {
        const result = validator(value)
        issueCounts.push(result.issues?.length ?? 0)
        return result
      }
    }),
  }
})

function setup<const Protocol extends ProtocolDefinition>(protocol: Protocol) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const client = new Client<Protocol>({ transport: transports.client, protocol })
  onTestFinished(async () => {
    await client.dispose()
    await transports.dispose()
  })
  async function reply(rid: string, val: unknown) {
    await transports.server.read()
    const message = { payload: { typ: 'result', rid, val } }
    await transports.server.write(message as unknown as AnyServerMessageOf<Protocol>)
  }
  return { client, reply }
}

test('a large wrong value is refused at its first issue', async () => {
  const { client, reply } = setup({
    list: { type: 'request', result: { type: 'array', items: { type: 'string' } } },
  })
  issueCounts.length = 0
  const call = client.request('list')
  await reply(call.id, new Array(10_000).fill(1))
  await expect(call).rejects.toMatchObject({
    reason: 'INVALID_REPLY',
    data: { schemaPath: '#/items/type' },
  })
  expect(issueCounts).toEqual([1])
})

test('a schema that cannot be compiled is compiled once', async () => {
  const result = { type: 'string', $ref: '#/$defs/missing' } as { type: 'string' } & Schema
  const { client, reply } = setup({ broken: { type: 'request', result } })
  vi.mocked(createValidator).mockClear()
  const causes: Array<unknown> = []
  for (let i = 0; i < 3; i++) {
    const call = client.request('broken')
    await reply(call.id, 'text')
    const error = await call.catch((cause: unknown) => cause)
    expect(error).toMatchObject({ reason: 'INVALID_REPLY', cause: expect.any(Error) })
    causes.push((error as Error).cause)
  }
  expect(createValidator).toHaveBeenCalledTimes(1)
  expect(new Set(causes).size).toBe(1)
})
