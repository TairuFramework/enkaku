import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { type ProcedureHandlers, type RequestHandler, serve } from '@enkaku/server'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { context, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

const protocol = {
  'test.greet': {
    type: 'request',
    param: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('end-to-end tracing', () => {
  let exporter: InMemorySpanExporter
  let provider: TracerProvider

  beforeAll(() => {
    exporter = new InMemorySpanExporter()
    provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    })
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
    trace.setGlobalTracerProvider(provider)
  })

  beforeEach(() => {
    exporter.reset()
  })

  afterAll(async () => {
    await provider.shutdown()
    trace.disable()
    context.disable()
  })

  test.each([false, true])(
    'traces a request with signed data omission %s',
    async (omitSignedData) => {
      const serverIdentity = randomIdentity()
      const clientIdentity = randomIdentity()

      const transports = new DirectTransports<
        AnyServerMessageOf<Protocol>,
        AnyClientMessageOf<Protocol>
      >()

      const handler: RequestHandler<Protocol, 'test.greet'> = (ctx) => {
        return `Hello, ${ctx.param.name}!`
      }
      const handlers = { 'test.greet': handler } as ProcedureHandlers<Protocol>

      const server = serve<Protocol>({
        identity: serverIdentity,
        omitSignedData,
        handlers,
        transport: transports.server,
        accessRules: { '*': { allow: [clientIdentity.id] } },
      })

      const client = new Client<Protocol>({
        transport: transports.client,
        identity: clientIdentity,
        omitSignedData,
        serverID: serverIdentity.id,
      })

      const result = await client.request('test.greet', { param: { name: 'World' } })
      expect(result).toBe('Hello, World!')

      await client.dispose()
      await server.dispose()
      await transports.dispose()

      await provider.forceFlush()

      const spans = exporter.getFinishedSpans()
      const spanNames = spans.map((s) => s.name)

      expect(spanNames).toContain('enkaku.client.call')
      expect(spanNames).toContain('kokuin.token.sign')
      expect(spanNames).toContain('enkaku.server.handle')

      const clientSpan = spans.find((s) => s.name === 'enkaku.client.call')
      const serverSpan = spans.find((s) => s.name === 'enkaku.server.handle')
      expect(clientSpan).toBeDefined()
      expect(serverSpan).toBeDefined()
      expect(serverSpan?.spanContext().traceId).toBe(clientSpan?.spanContext().traceId)
    },
  )

  test.each([false, true])(
    'traces auth failure with signed data omission %s',
    async (omitSignedData) => {
      const serverIdentity = randomIdentity()
      const unknownClientIdentity = randomIdentity()

      const transports = new DirectTransports<
        AnyServerMessageOf<Protocol>,
        AnyClientMessageOf<Protocol>
      >()

      const handler: RequestHandler<Protocol, 'test.greet'> = (ctx) => {
        return `Hello, ${ctx.param.name}!`
      }
      const handlers = { 'test.greet': handler } as ProcedureHandlers<Protocol>

      const server = serve<Protocol>({
        identity: serverIdentity,
        omitSignedData,
        handlers,
        transport: transports.server,
        accessRules: { '*': { allow: [] } },
      })

      const client = new Client<Protocol>({
        transport: transports.client,
        identity: unknownClientIdentity,
        omitSignedData,
        serverID: serverIdentity.id,
      })

      await expect(client.request('test.greet', { param: { name: 'World' } })).rejects.toThrow()

      await client.dispose()
      await server.dispose()
      await transports.dispose()

      await provider.forceFlush()

      const spans = exporter.getFinishedSpans()

      const serverSpan = spans.find((s) => s.name === 'enkaku.server.handle')
      expect(serverSpan).toBeDefined()

      const attrs = serverSpan?.attributes
      expect(attrs?.['enkaku.auth.did']).toBe(unknownClientIdentity.id)
      expect(attrs?.['enkaku.auth.allowed']).toBe(false)
    },
  )
})
