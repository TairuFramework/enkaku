import type { ProtocolDefinition } from '@enkaku/protocol'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import { describe, expect, test, vi } from 'vitest'

import { HandlerError } from '../src/error.js'
import type { HandlerContext, ServerEvents } from '../src/types.js'
import { executeHandler } from '../src/utils.js'
import { TestErrors } from './error-registry.js'

const protocol = {
  test: {
    type: 'request',
    param: {
      type: 'object',
      properties: { test: { type: 'boolean' } },
      required: ['test'],
      additionalProperties: false,
    },
    result: { type: 'string' },
  },
} as const satisfies ProtocolDefinition
type Protocol = typeof protocol

describe('executeHandler()', () => {
  const payload = { typ: 'request', rid: '1', prc: 'test', prm: { test: true } } as const

  test('sends an error response and emits in case of error', async () => {
    const error = new HandlerError(TestErrors.params('STALE', { message: 'Request failed' }))
    const controllers = { '1': new AbortController() }
    const events = new EventEmitter<ServerEvents>()
    const handler = vi.fn(() => {
      throw error
    })
    const logger = {
      trace: vi.fn(),
      warn: vi.fn(),
    } as unknown as Logger
    const send = vi.fn().mockResolvedValue(undefined)
    const handlerError = events.once('handlerError')

    await executeHandler({
      context: {
        controllers,
        events,
        handlers: { test: handler },
        logger,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    expect(send).toHaveBeenCalledWith(
      {
        typ: 'error',
        rid: '1',
        code: error.code,
        data: { reason: 'STALE' },
        msg: 'Request failed',
      },
      { rid: '1' },
    )

    const emittedError = await handlerError
    expect(emittedError.error.message).toBe('Request failed')
    expect(emittedError.payload).toEqual(payload)
    expect(emittedError).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'KB06', data: { reason: 'STALE' } }),
        category: 'handler',
        messageType: 'request',
      }),
    )
    expect(controllers).toEqual({})
    expect(logger.trace).toHaveBeenCalledWith(
      'send error to {type} {procedure} with ID {rid}: {error}',
      {
        type: 'request',
        procedure: payload.prc,
        rid: payload.rid,
        error,
      },
    )
  })

  test('sends an error response if the abort signal is triggered with the "Close" reason', async () => {
    const error = new HandlerError(TestErrors.params('STALE', { message: 'Request failed' }))
    const controllers = { '1': new AbortController() }
    const events = new EventEmitter<ServerEvents>()
    const handler = vi.fn(() => {
      return new Promise<string>((_, reject) => {
        setTimeout(() => {
          reject(error)
        }, 100)
      })
    })
    const logger = {
      trace: vi.fn(),
      warn: vi.fn(),
    } as unknown as Logger
    const send = vi.fn().mockResolvedValue(undefined)
    const handlerError = events.once('handlerError')

    const requestPromise = executeHandler({
      context: {
        controllers,
        events,
        handlers: { test: handler },
        logger,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    controllers['1']?.abort('Close')
    await requestPromise

    expect(send).toHaveBeenCalledWith(
      {
        typ: 'error',
        rid: '1',
        code: error.code,
        data: { reason: 'STALE' },
        msg: 'Request failed',
      },
      { rid: '1' },
    )

    const emittedError = await handlerError
    expect(emittedError.error.message).toBe('Request failed')
    expect(emittedError.payload).toEqual(payload)
    expect(emittedError).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'KB06', data: { reason: 'STALE' } }),
        category: 'handler',
        messageType: 'request',
      }),
    )
    expect(controllers).toEqual({})
    expect(logger.trace).toHaveBeenCalledWith(
      'send error to {type} {procedure} with ID {rid}: {error}',
      {
        type: 'request',
        procedure: payload.prc,
        rid: payload.rid,
        error,
      },
    )
  })

  test('does not send an error response if the abort signal is triggered with a reason other than "Close"', async () => {
    const error = new HandlerError(TestErrors.params('STALE', { message: 'Request failed' }))
    const controllers = { '1': new AbortController() }
    const events = new EventEmitter<ServerEvents>()
    const handler = vi.fn(() => {
      return new Promise<string>((_, reject) => {
        setTimeout(() => {
          reject(error)
        }, 100)
      })
    })
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    } as unknown as Logger
    const send = vi.fn().mockResolvedValue(undefined)
    const handlerError = events.once('handlerError')

    const requestPromise = executeHandler({
      context: {
        controllers,
        events,
        handlers: { test: handler },
        logger,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    controllers['1']?.abort()
    await requestPromise

    expect(send).not.toHaveBeenCalled()
    const emittedError = await handlerError
    expect(emittedError.error.message).toBe('Request failed')
    expect(emittedError.payload).toEqual(payload)
    expect(emittedError).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'KB06', data: { reason: 'STALE' } }),
        category: 'handler',
        messageType: 'request',
      }),
    )
    expect(controllers).toEqual({})
    expect(logger.debug).toHaveBeenCalledWith(
      'handler error for {type} {procedure} with ID {rid} cannot be sent to client: {error}',
      {
        type: 'request',
        procedure: payload.prc,
        rid: payload.rid,
        error,
      },
    )
  })

  test('sends a result response with the handler returned value', async () => {
    const controllers = { '1': new AbortController() }
    const handler = vi.fn(() => 'OK')
    const logger = {
      trace: vi.fn(),
    } as unknown as Logger
    const reject = vi.fn()
    const send = vi.fn().mockResolvedValue(undefined)

    await executeHandler({
      context: {
        controllers,
        handlers: { test: handler },
        logger,
        reject,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    expect(send).toHaveBeenCalledWith({ typ: 'result', rid: '1', val: 'OK' }, { rid: '1' })
    expect(reject).not.toHaveBeenCalled()
    expect(controllers).toEqual({})
    expect(logger.trace).toHaveBeenCalledWith(
      'send result to {type} {procedure} with ID {rid}: {result}',
      {
        type: 'request',
        procedure: payload.prc,
        rid: payload.rid,
        result: 'OK',
      },
    )
  })

  test('sends a result response if the abort signal is triggered with the "Close" reason', async () => {
    const controllers = { '1': new AbortController() }
    const handler = vi.fn(() => {
      return new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve('OK')
        }, 100)
      })
    })
    const logger = {
      trace: vi.fn(),
    } as unknown as Logger
    const reject = vi.fn()
    const send = vi.fn().mockResolvedValue(undefined)

    const requestPromise = executeHandler({
      context: {
        controllers,
        handlers: { test: handler },
        logger,
        reject,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    controllers['1']?.abort('Close')
    await requestPromise

    expect(send).toHaveBeenCalledWith({ typ: 'result', rid: '1', val: 'OK' }, { rid: '1' })
    expect(reject).not.toHaveBeenCalled()
    expect(controllers).toEqual({})
    expect(logger.trace).toHaveBeenCalledWith(
      'send result to {type} {procedure} with ID {rid}: {result}',
      {
        type: 'request',
        procedure: payload.prc,
        rid: payload.rid,
        result: 'OK',
      },
    )
  })

  test('does not send a result response if the abort signal is triggered with a reason other than "Close"', async () => {
    const controllers = { '1': new AbortController() }
    const handler = vi.fn(() => {
      return new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve('OK')
        }, 100)
      })
    })
    const logger = {
      trace: vi.fn(),
    } as unknown as Logger
    const reject = vi.fn()
    const send = vi.fn().mockResolvedValue(undefined)

    const requestPromise = executeHandler({
      context: {
        controllers,
        handlers: { test: handler },
        logger,
        reject,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    controllers['1']?.abort()
    await requestPromise

    expect(send).not.toHaveBeenCalled()
    expect(reject).not.toHaveBeenCalled()
    expect(controllers).toEqual({})
    expect(logger.trace).not.toHaveBeenCalled()
  })

  test('sends generic error message for non-HandlerError exceptions', async () => {
    const controllers = { '1': new AbortController() }
    const events = new EventEmitter<ServerEvents>()
    const handler = vi.fn(() => {
      throw new Error('Connection failed: postgres://admin:secret@internal-db:5432/users')
    })
    const logger = {
      trace: vi.fn(),
      warn: vi.fn(),
    } as unknown as Logger
    const send = vi.fn().mockResolvedValue(undefined)

    await executeHandler({
      context: {
        controllers,
        events,
        handlers: { test: handler },
        logger,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        typ: 'error',
        rid: '1',
        msg: 'Handler execution failed',
      }),
      { rid: '1' },
    )
    expect(logger.warn).toHaveBeenCalledWith(
      'handler {procedure} (rid={rid}) threw: {message}',
      expect.objectContaining({
        procedure: 'test',
        rid: '1',
        message: 'Connection failed: postgres://admin:secret@internal-db:5432/users',
      }),
    )
  })

  test('preserves error message for HandlerError exceptions', async () => {
    const error = new HandlerError(TestErrors.params('STALE', { message: 'User not found' }))
    const controllers = { '1': new AbortController() }
    const events = new EventEmitter<ServerEvents>()
    const handler = vi.fn(() => {
      throw error
    })
    const logger = {
      trace: vi.fn(),
      warn: vi.fn(),
    } as unknown as Logger
    const send = vi.fn().mockResolvedValue(undefined)

    await executeHandler({
      context: {
        controllers,
        events,
        handlers: { test: handler },
        logger,
        send,
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => handler(),
    })
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        typ: 'error',
        rid: '1',
        msg: 'User not found',
      }),
      { rid: '1' },
    )
  })

  test('calls beforeEnd before sending result on success', async () => {
    const controllers = { '1': new AbortController() }
    const logger = { trace: vi.fn() } as unknown as Logger
    const send = vi.fn().mockResolvedValue(undefined)
    const callOrder: Array<string> = []

    await executeHandler({
      context: {
        controllers,
        handlers: {},
        logger,
        send: (...args: Array<unknown>) => {
          callOrder.push('send')
          return send(...args)
        },
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => 'OK',
      beforeEnd: async () => {
        callOrder.push('beforeEnd')
      },
    })

    expect(callOrder).toEqual(['beforeEnd', 'send'])
    expect(send).toHaveBeenCalledWith({ typ: 'result', rid: '1', val: 'OK' }, { rid: '1' })
  })

  test('calls beforeEnd before sending error on failure', async () => {
    const controllers = { '1': new AbortController() }
    const events = new EventEmitter<ServerEvents>()
    const logger = { trace: vi.fn(), warn: vi.fn() } as unknown as Logger
    const send = vi.fn().mockResolvedValue(undefined)
    const callOrder: Array<string> = []

    await executeHandler({
      context: {
        controllers,
        events,
        handlers: {},
        logger,
        send: (...args: Array<unknown>) => {
          callOrder.push('send')
          return send(...args)
        },
      } as unknown as HandlerContext<Protocol>,
      payload,
      execute: () => {
        throw new Error('boom')
      },
      beforeEnd: async () => {
        callOrder.push('beforeEnd')
      },
    })

    expect(callOrder).toEqual(['beforeEnd', 'send'])
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ typ: 'error', rid: '1' }), {
      rid: '1',
    })
  })
})
