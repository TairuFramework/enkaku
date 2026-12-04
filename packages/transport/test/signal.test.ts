import { createConnection } from '@sozai/stream'
import { describe, expect, test, vi } from 'vitest'

import { DirectTransports, Transport } from '../src/index.js'

describe('Transport external signal', () => {
  test('aborting params.signal disposes the transport', async () => {
    const [stream] = createConnection<string, string>()
    const controller = new AbortController()
    const transport = new Transport<string, string>({ stream, signal: controller.signal })

    const disposing = vi.fn()
    const disposed = vi.fn()
    transport.events.on('disposing', disposing)
    transport.events.on('disposed', disposed)

    expect(transport.signal.aborted).toBe(false)

    controller.abort()
    await transport.disposed

    expect(transport.signal.aborted).toBe(true)
    expect(disposing).toHaveBeenCalledTimes(1)
    expect(disposed).toHaveBeenCalledTimes(1)
  })

  test('the abort reason reaches the disposed event', async () => {
    const [stream] = createConnection<string, string>()
    const controller = new AbortController()
    const transport = new Transport<string, string>({ stream, signal: controller.signal })

    const disposed = vi.fn()
    transport.events.on('disposed', disposed)

    const reason = new Error('caller went away')
    controller.abort(reason)
    await transport.disposed

    expect(disposed).toHaveBeenCalledWith({ reason })
  })

  test('a signal already aborted before construction still disposes the transport', async () => {
    const [stream] = createConnection<string, string>()
    const controller = new AbortController()
    controller.abort()

    const transport = new Transport<string, string>({ stream, signal: controller.signal })

    const disposing = vi.fn()
    const disposed = vi.fn()
    transport.events.on('disposing', disposing)
    transport.events.on('disposed', disposed)

    await transport.disposed

    expect(disposing).toHaveBeenCalledTimes(1)
    expect(disposed).toHaveBeenCalledTimes(1)
  })
})

describe('DirectTransports external signal', () => {
  test('a signal already aborted before construction disposes both inner transports', async () => {
    const controller = new AbortController()
    controller.abort()

    const transports = new DirectTransports<string, string>({ signal: controller.signal })

    const clientDisposing = vi.fn()
    const clientDisposed = vi.fn()
    const serverDisposing = vi.fn()
    const serverDisposed = vi.fn()
    transports.client.events.on('disposing', clientDisposing)
    transports.client.events.on('disposed', clientDisposed)
    transports.server.events.on('disposing', serverDisposing)
    transports.server.events.on('disposed', serverDisposed)

    await transports.disposed

    expect(clientDisposing).toHaveBeenCalledTimes(1)
    expect(clientDisposed).toHaveBeenCalledTimes(1)
    expect(serverDisposing).toHaveBeenCalledTimes(1)
    expect(serverDisposed).toHaveBeenCalledTimes(1)
  })
})
