import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type ProcedureHandlers, type RequestHandler, serve } from '../src/index.js'

describe('encryption policy enforcement', () => {
  const expiresAt = Math.floor(Date.now() / 1000) + 300

  const protocol = {
    test: {
      type: 'request',
      result: { type: 'string' },
    },
    notify: {
      type: 'event',
      data: { type: 'object' },
    },
  } as const satisfies ProtocolDefinition
  type Protocol = typeof protocol

  test('rejects request when encryptionPolicy is required and message is not encrypted', async () => {
    const handler = vi.fn<RequestHandler<Protocol, 'test'>>(() => 'OK')
    const notifyHandler = vi.fn()
    const handlers = {
      test: handler,
      notify: notifyHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const signer = randomIdentity()
    serve<Protocol>({
      handlers,
      identity: signer,
      encryptionPolicy: 'required',
      transport: transports.server,
    })

    const message = (await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: '1',
        iat: Math.floor(Date.now() / 1000),
      },
    })) as unknown as AnyClientMessageOf<Protocol>
    await transports.client.write(message)
    const read = await transports.client.read()

    expect(read.value?.payload.typ).toBe('error')
    expect(read.value?.payload).toMatchObject({
      code: 'EK02',
      data: { reason: 'ENCRYPTION_REQUIRED' },
    })
    expect(handler).not.toHaveBeenCalled()

    await transports.dispose()
  })

  test('allows request when encryptionPolicy is optional and message is not encrypted', async () => {
    const handler = vi.fn<RequestHandler<Protocol, 'test'>>(() => 'OK')
    const notifyHandler = vi.fn()
    const handlers = {
      test: handler,
      notify: notifyHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const signer = randomIdentity()
    serve<Protocol>({
      handlers,
      identity: signer,
      encryptionPolicy: 'optional',
      transport: transports.server,
    })

    const message = (await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: '1',
        iat: Math.floor(Date.now() / 1000),
      },
    })) as unknown as AnyClientMessageOf<Protocol>
    await transports.client.write(message)
    const read = await transports.client.read()

    expect(read.value?.payload.typ).toBe('result')
    expect((read.value?.payload as Record<string, unknown> | undefined)?.val).toBe('OK')

    await transports.dispose()
  })

  test('allows request when no encryptionPolicy is set', async () => {
    const handler = vi.fn<RequestHandler<Protocol, 'test'>>(() => 'OK')
    const notifyHandler = vi.fn()
    const handlers = {
      test: handler,
      notify: notifyHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const signer = randomIdentity()
    serve<Protocol>({
      handlers,
      identity: signer,
      transport: transports.server,
    })

    const message = (await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: '1',
        iat: Math.floor(Date.now() / 1000),
      },
    })) as unknown as AnyClientMessageOf<Protocol>
    await transports.client.write(message)
    const read = await transports.client.read()

    expect(read.value?.payload.typ).toBe('result')
    expect((read.value?.payload as Record<string, unknown> | undefined)?.val).toBe('OK')

    await transports.dispose()
  })

  test('rejects event when encryptionPolicy is required', async () => {
    const handler = vi.fn()
    const notifyHandler = vi.fn()
    const handlers = {
      test: handler,
      notify: notifyHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const signer = randomIdentity()

    const server = serve<Protocol>({
      handlers,
      identity: signer,
      encryptionPolicy: 'required',
      transport: transports.server,
    })
    const handlerErrorEvent = server.events.once('handlerError')

    const message = await signer.signToken({
      payload: {
        typ: 'event',
        aud: signer.id,
        prc: 'notify',
        data: 'hello',
        exp: expiresAt,
      } as const,
    })
    await transports.client.write(message as unknown as AnyClientMessageOf<Protocol>)

    const emitted = await handlerErrorEvent
    expect(notifyHandler).not.toHaveBeenCalled()
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK02', data: { reason: 'ENCRYPTION_REQUIRED' } }),
        category: 'encryption',
        messageType: 'event',
      }),
    )

    await server.dispose()
    await transports.dispose()
  })

  test('emits handlerError with category encryption on request encryption violation', async () => {
    const handler = vi.fn<RequestHandler<Protocol, 'test'>>(() => 'OK')
    const notifyHandler = vi.fn()
    const handlers = {
      test: handler,
      notify: notifyHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const signer = randomIdentity()

    const server = serve<Protocol>({
      handlers,
      identity: signer,
      encryptionPolicy: 'required',
      transport: transports.server,
    })
    const handlerErrorEvent = server.events.once('handlerError')

    const message = (await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: 'r1',
        iat: Math.floor(Date.now() / 1000),
      },
    })) as unknown as AnyClientMessageOf<Protocol>
    await transports.client.write(message)

    const read = await transports.client.read()
    expect(read.value?.payload.typ).toBe('error')
    expect(read.value?.payload).toMatchObject({
      code: 'EK02',
      data: { reason: 'ENCRYPTION_REQUIRED' },
    })

    const emitted = await handlerErrorEvent
    expect(handler).not.toHaveBeenCalled()
    expect(emitted).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK02', data: { reason: 'ENCRYPTION_REQUIRED' } }),
        category: 'encryption',
        messageType: 'request',
      }),
    )

    await server.dispose()
    await transports.dispose()
  })

  test('per-procedure encryption policy overrides global policy', async () => {
    const handler = vi.fn<RequestHandler<Protocol, 'test'>>(() => 'OK')
    const notifyHandler = vi.fn()
    const handlers = {
      test: handler,
      notify: notifyHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    const signer = randomIdentity()
    serve<Protocol>({
      handlers,
      identity: signer,
      encryptionPolicy: 'required',
      accessRules: {
        test: { allow: true, encryption: 'none' },
      },
      transport: transports.server,
    })

    const message = (await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: '1',
        iat: Math.floor(Date.now() / 1000),
      },
    })) as unknown as AnyClientMessageOf<Protocol>
    await transports.client.write(message)
    const read = await transports.client.read()

    expect(read.value?.payload.typ).toBe('result')
    expect((read.value?.payload as Record<string, unknown> | undefined)?.val).toBe('OK')

    await transports.dispose()
  })

  test('public server enforces encryption policy', async () => {
    const handler = vi.fn<RequestHandler<Protocol, 'test'>>(() => 'OK')
    const notifyHandler = vi.fn()
    const handlers = {
      test: handler,
      notify: notifyHandler,
    } as unknown as ProcedureHandlers<Protocol>

    const transports = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    serve<Protocol>({
      requireAuth: false,
      handlers,
      encryptionPolicy: 'required',
      transport: transports.server,
    })

    const signer = randomIdentity()
    const message = (await signer.signToken({
      payload: {
        typ: 'request',
        prc: 'test',
        rid: '1',
        iat: Math.floor(Date.now() / 1000),
      },
    })) as unknown as AnyClientMessageOf<Protocol>
    await transports.client.write(message)
    const read = await transports.client.read()

    expect(read.value?.payload.typ).toBe('error')
    expect(read.value?.payload).toMatchObject({
      code: 'EK02',
      data: { reason: 'ENCRYPTION_REQUIRED' },
    })
    expect(handler).not.toHaveBeenCalled()

    await transports.dispose()
  })
})
