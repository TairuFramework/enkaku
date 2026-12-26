import { Client } from '@enkaku/client'
import { ClientTransport, type ClientTransportParams } from '@enkaku/http-fetch'
import { ServerTransport } from '@enkaku/http-serve'
import type { ProtocolDefinition } from '@enkaku/protocol'
import { type ProcedureHandlers, serve } from '@enkaku/server'
import { type ServerType, serve as serveHTTP } from '@hono/node-server'
import { describe, expect, test, vi } from 'vitest'

async function createContext<Protocol extends ProtocolDefinition>(
  handlers: ProcedureHandlers<Protocol>,
  transportParams: Omit<ClientTransportParams, 'url'>,
) {
  const serverTransport = new ServerTransport<Protocol>()
  serve<Protocol>({ handlers, requireAuth: false, transport: serverTransport })
  const { httpServer, port } = await new Promise<{ httpServer: ServerType; port: number }>(
    (resolve) => {
      const httpServer = serveHTTP(
        { fetch: serverTransport.fetch, hostname: '127.0.0.1', port: 0 },
        ({ port }) => resolve({ httpServer, port }),
      )
    },
  )
  const clientTransport = new ClientTransport<Protocol>({
    ...transportParams,
    url: `http://127.0.0.1:${port}`,
  })
  const client = new Client<Protocol>({ transport: clientTransport })

  return {
    client,
    dispose: async () => {
      httpServer.close()
      await Promise.all([clientTransport.dispose(), serverTransport.dispose()])
    },
  }
}

const protocol = {
  withheld: {
    type: 'request',
    param: { type: 'number' },
    result: { type: 'string' },
  },
  responding: {
    type: 'request',
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition

describe('HTTP request cancellation', () => {
  test.each(['abort()', 'config.signal', 'timeout: 300'] as const)(
    'four withheld requests aborted, fifth succeeds with %s',
    async (cancellation) => {
      const handlerSignals: Array<AbortSignal> = []
      const { client, dispose } = await createContext<typeof protocol>(
        {
          withheld: ({ param, signal }) => {
            const index = param - 1
            handlerSignals[index] = signal
            return new Promise<string>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  resolve('ABORTED')
                },
                { once: true },
              )
            })
          },
          responding: () => 'OK',
        },
        { cancelOnAbort: true },
      )

      try {
        const controllers = Array.from({ length: 4 }, () => new AbortController())
        const reason = 'cancel withheld request'
        const calls = controllers.map((controller, param) => {
          return client.request('withheld', {
            param: param + 1,
            ...(cancellation === 'config.signal' ? { signal: controller.signal } : {}),
            ...(cancellation === 'timeout: 300' ? { timeout: 300 } : {}),
          })
        })
        const rejected = calls.map((call) => {
          return cancellation === 'timeout: 300'
            ? expect(call).rejects.toMatchObject({
                name: 'RequestTimeoutError',
                code: 'EK09',
                reason: 'REQUEST_TIMEOUT',
                data: { procedure: 'withheld', timeoutMs: 300 },
              })
            : expect(call).rejects.toBe(reason)
        })

        await vi.waitFor(() => expect(handlerSignals.filter(Boolean)).toHaveLength(4), {
          timeout: 1000,
        })
        if (cancellation === 'abort()') {
          for (const call of calls) {
            call.abort(reason)
          }
        } else if (cancellation === 'config.signal') {
          for (const controller of controllers) {
            controller.abort(reason)
          }
        }

        await Promise.all(rejected)
        await vi.waitFor(() => expect(handlerSignals.every((signal) => signal.aborted)).toBe(true))
        expect(handlerSignals).toHaveLength(4)
        expect(handlerSignals.every((signal) => signal.aborted)).toBe(true)
        await expect(client.request('responding')).resolves.toBe('OK')
      } finally {
        await dispose()
      }
    },
  )
})
