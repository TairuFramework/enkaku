import type { ProtocolDefinition } from '@enkaku/protocol'
import { createUnsignedToken } from '@kokuin/token'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import { describe, expect, test, vi } from 'vitest'

import { HandlerError } from '../src/error.js'
import { handleEvent } from '../src/handlers/event.js'
import type { HandlerContext, ServerEvents } from '../src/types.js'

const protocol = {
  test: {
    type: 'event',
    data: {
      type: 'object',
      properties: { test: { type: 'boolean' } },
      required: ['test'],
      additionalProperties: false,
    },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('handleEvent()', () => {
  const clientToken = createUnsignedToken({
    payload: {
      typ: 'event',
      prc: 'test',
      data: { test: true },
    } as const,
  })

  test('synchronously returns an ErrorRejection if the handler is missing', () => {
    const payload = { typ: 'event', prc: 'unknown' }
    const returned = handleEvent({ handlers: {} } as unknown as HandlerContext<Protocol>, {
      // @ts-expect-error
      payload,
    })
    expect(returned).toBeInstanceOf(Error)
    expect((returned as Error).message).toBe('No handler for procedure: unknown')
  })

  test('sends an ErrorRejection if the handler fails but resolves the returned promise', async () => {
    const errorCause = new Error('Failed!')
    const events = new EventEmitter<ServerEvents>()
    const handler = vi.fn(() => {
      throw errorCause
    })
    const logger = {
      debug: vi.fn(),
      trace: vi.fn(),
    } as unknown as Logger
    const handlerError = events.once('handlerError')

    await expect(
      handleEvent(
        {
          events,
          handlers: { test: handler },
          logger,
        } as unknown as HandlerContext<Protocol>,
        clientToken,
      ),
    ).resolves.toBeUndefined()
    expect(logger.trace).toHaveBeenCalledWith('handle event {procedure} with data: {data}', {
      procedure: 'test',
      data: { test: true },
    })

    const emittedError = await handlerError
    expect(emittedError.error.message).toBe('Failed!')
    expect(HandlerError.from(emittedError.error).toPayload('r1')).toEqual({
      typ: 'error',
      rid: 'r1',
      code: 'EK01',
      msg: 'Handler execution failed',
      data: { reason: 'HANDLER_FAILED' },
    })
    expect(emittedError.payload).toEqual(clientToken.payload)
    expect(emittedError).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EK01', data: { reason: 'HANDLER_FAILED' } }),
        category: 'handler',
        messageType: 'event',
      }),
    )
    expect(logger.debug).toHaveBeenCalledWith(
      'handler error for event {procedure} with data {data}: {error}',
      {
        procedure: 'test',
        data: { test: true },
        error: emittedError.error,
      },
    )
  })

  test('successfully calls the event handler', async () => {
    const payload = { typ: 'event', prc: 'test', data: { test: true } } as const
    const events = new EventEmitter<ServerEvents>()
    const handler = vi.fn()
    const logger = {
      trace: vi.fn(),
    } as unknown as Logger
    const handlerErrorListener = vi.fn()
    events.on('handlerError', handlerErrorListener)

    await expect(
      handleEvent(
        {
          events,
          handlers: { test: handler },
          logger,
        } as unknown as HandlerContext<Protocol>,
        clientToken,
      ),
    ).resolves.toBeUndefined()
    expect(logger.trace).toHaveBeenCalledWith('handle event {procedure} with data: {data}', {
      procedure: 'test',
      data: { test: true },
    })
    expect(handler).toHaveBeenCalledWith({
      message: createUnsignedToken({ payload }),
      data: { test: true },
    })
    expect(handlerErrorListener).not.toHaveBeenCalled()
  })
})
