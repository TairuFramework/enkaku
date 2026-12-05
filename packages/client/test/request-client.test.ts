import type { ProtocolDefinition } from '@enkaku/protocol'
import { expectTypeOf, test } from 'vitest'

import type { Client, RequestClient, RequestClientArguments } from '../src/index.js'

type Protocol = {
  echo: { type: 'request'; param: { type: 'string' }; result: { type: 'number' } }
  ping: { type: 'request'; result: { type: 'boolean' } }
  notify: { type: 'event'; data: { type: 'object' } }
}

function wrap<Protocol extends ProtocolDefinition>(
  connect: () => Promise<Client<Protocol>>,
): RequestClient<Protocol> {
  return {
    request: async (procedure, ...args) => {
      const client = await connect()
      return await client.request(procedure, ...args)
    },
  }
}

void wrap

test('clients and async wrappers satisfy the promise request contract', () => {
  expectTypeOf<Client<Protocol>>().toExtend<RequestClient<Protocol>>()
})

function checkedCalls(client: RequestClient<Protocol>) {
  expectTypeOf(client.request('echo', { param: 'hello' })).toEqualTypeOf<Promise<number>>()
  expectTypeOf(client.request('ping')).toEqualTypeOf<Promise<boolean>>()
  expectTypeOf(client.request).parameter(0).toEqualTypeOf<'echo' | 'ping'>()
  expectTypeOf<Record<string, never>>().not.toExtend<RequestClientArguments<{ Param: string }>[0]>()
  expectTypeOf(client.request<'echo'>)
    .parameter(1)
    .not.toExtend<{ param: number }>()
  expectTypeOf<{ param: number }>().not.toExtend<RequestClientArguments<{ Param: string }>[0]>()
  expectTypeOf<[{ param: number }]>().not.toExtend<RequestClientArguments<{ Param: string }>>()
}

void checkedCalls
