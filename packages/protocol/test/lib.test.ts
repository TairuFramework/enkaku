import { createUnsignedToken } from '@kokuin/token'
import { createValidator, isType } from '@sozai/schema'
import { describe, expect, test } from 'vitest'

import {
  createClientMessageSchema,
  createServerMessageSchema,
  type ProtocolDefinition,
} from '../src/index.js'

const protocol = {
  'test/event': {
    type: 'event',
    data: { type: 'object', properties: { foo: { type: 'string' } }, additionalProperties: false },
  },
  'test/request': {
    type: 'request',
    result: { type: 'string' },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string', const: 'TEST' },
        message: { type: 'string' },
      },
      required: ['code', 'message'],
      additionalProperties: false,
    },
  },
  'test/stream': {
    type: 'stream',
    param: { type: 'number' },
    receive: { type: 'number' },
  },
  'test/channel': {
    type: 'channel',
    param: { type: 'number' },
    send: { type: 'string' },
    receive: { type: 'number' },
  },
} as const satisfies ProtocolDefinition

describe('protocol messages validation', () => {
  test('only requests accept a boolean doc flag', () => {
    const schema = createClientMessageSchema({
      ...protocol,
      'test/echo': { type: 'request', param: { type: 'number' }, result: { type: 'number' } },
    })
    const validator = createValidator({ ...schema, $id: 'client-doc' })
    const accepts = (payload: Record<string, unknown>) =>
      isType(validator, createUnsignedToken({ payload }))

    const request = { typ: 'request', prc: 'test/request', rid: '1' }
    expect(accepts({ ...request, doc: true })).toBe(true)
    expect(accepts({ ...request, prc: 'test/echo', prm: 1, doc: true })).toBe(true)
    expect(accepts({ ...request, doc: 'yes' })).toBe(false)
    expect(accepts({ typ: 'stream', prc: 'test/stream', rid: '1', prm: 1, doc: true })).toBe(false)
    expect(accepts({ typ: 'channel', prc: 'test/channel', rid: '1', prm: 1, doc: true })).toBe(
      false,
    )
    expect(accepts({ typ: 'event', prc: 'test/event', data: { foo: 'bar' }, doc: true })).toBe(
      false,
    )
  })

  test('createClientMessageSchema()', () => {
    const schema = createClientMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'client' })

    const validAbort = createUnsignedToken({ payload: { typ: 'abort', rid: '1' } })
    expect(isType(validator, validAbort)).toBe(true)

    const invalidAbort = createUnsignedToken({ payload: { typ: 'abort' } })
    expect(isType(validator, invalidAbort)).toBe(false)

    const validEvent = createUnsignedToken({
      payload: {
        typ: 'event',
        prc: 'test/event',
        data: { foo: 'bar' },
      },
    })
    expect(isType(validator, validEvent)).toBe(true)

    const invalidEvent = createUnsignedToken({
      payload: {
        typ: 'event',
        prc: 'test/event',
        data: { foo: 'bar', invalid: true },
      },
    })
    expect(isType(validator, invalidEvent)).toBe(false)

    const validRequest = createUnsignedToken({
      payload: {
        typ: 'request',
        prc: 'test/request',
        rid: '1',
      },
    })
    expect(isType(validator, validRequest)).toBe(true)

    const invalidRequest = createUnsignedToken({
      payload: {
        typ: 'request',
        prc: 'test/request',
      },
    })
    expect(isType(validator, invalidRequest)).toBe(false)

    const validStream = createUnsignedToken({
      payload: {
        typ: 'stream',
        prc: 'test/stream',
        rid: '1',
        prm: 1,
      },
    })
    expect(isType(validator, validStream)).toBe(true)

    const invalidStream = createUnsignedToken({
      payload: {
        typ: 'stream',
        prc: 'test/other',
        rid: '1',
      },
    })
    expect(isType(validator, invalidStream)).toBe(false)

    const validSend = createUnsignedToken({
      payload: { typ: 'send', prc: 'test/channel', rid: '1', val: '1' },
    })
    expect(isType(validator, validSend)).toBe(true)

    const invalidSend = createUnsignedToken({ payload: { typ: 'send', val: '1' } })
    expect(isType(validator, invalidSend)).toBe(false)
  })

  test('createServerMessageSchema()', () => {
    const schema = createServerMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'server' })

    const validResult = createUnsignedToken({
      payload: {
        typ: 'result',
        rid: '1',
        val: 'test',
      },
    })
    expect(isType(validator, validResult)).toBe(true)

    const invalidResult = createUnsignedToken({ payload: { typ: 'result', val: 'test' } })
    expect(isType(validator, invalidResult)).toBe(false)

    const validReceive = createUnsignedToken({
      payload: {
        typ: 'receive',
        rid: '1',
        val: 1,
      },
    })
    expect(isType(validator, validReceive)).toBe(true)

    const invalidReceive = createUnsignedToken({
      payload: {
        typ: 'receive',
        rid: '1',
        val: { test: true },
      },
    })
    expect(isType(validator, invalidReceive)).toBe(false)
  })
})

describe('H-06: additional properties rejection', () => {
  test('rejects client payload with extra fields', () => {
    const schema = createClientMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'client-h06' })

    const abortWithExtra = createUnsignedToken({
      payload: { typ: 'abort', rid: '1', extra: 'field' },
    })
    expect(isType(validator, abortWithExtra)).toBe(false)

    const requestWithExtra = createUnsignedToken({
      payload: {
        typ: 'request',
        prc: 'test/request',
        rid: '1',
        extra: 'field',
      },
    })
    expect(isType(validator, requestWithExtra)).toBe(false)

    const eventWithExtra = createUnsignedToken({
      payload: {
        typ: 'event',
        prc: 'test/event',
        data: { foo: 'bar' },
        extra: 'field',
      },
    })
    expect(isType(validator, eventWithExtra)).toBe(false)

    const sendWithExtra = createUnsignedToken({
      payload: {
        typ: 'send',
        prc: 'test/channel',
        rid: '1',
        val: '1',
        extra: 'field',
      },
    })
    expect(isType(validator, sendWithExtra)).toBe(false)
  })

  test('rejects server payload with extra fields', () => {
    const schema = createServerMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'server-h06' })

    const resultWithExtra = createUnsignedToken({
      payload: {
        typ: 'result',
        rid: '1',
        val: 'test',
        extra: 'field',
      },
    })
    expect(isType(validator, resultWithExtra)).toBe(false)

    const receiveWithExtra = createUnsignedToken({
      payload: {
        typ: 'receive',
        rid: '1',
        val: 1,
        extra: 'field',
      },
    })
    expect(isType(validator, receiveWithExtra)).toBe(false)

    const errorWithExtra = createUnsignedToken({
      payload: {
        typ: 'error',
        rid: '1',
        code: 'ERR',
        msg: 'test',
        extra: 'field',
      },
    })
    expect(isType(validator, errorWithExtra)).toBe(false)
  })

  test('rejects unsigned message wrapper with extra fields', () => {
    const schema = createClientMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'wrapper-h06' })

    const token = createUnsignedToken({ payload: { typ: 'abort', rid: '1' } })
    const withExtra = { ...token, extraField: 'value' }
    expect(isType(validator, withExtra)).toBe(false)
  })

  test('still accepts valid messages without extra fields', () => {
    const clientSchema = createClientMessageSchema(protocol)
    const clientValidator = createValidator({ ...clientSchema, $id: 'client-h06-valid' })

    expect(
      isType(clientValidator, createUnsignedToken({ payload: { typ: 'abort', rid: '1' } })),
    ).toBe(true)
    expect(
      isType(
        clientValidator,
        createUnsignedToken({ payload: { typ: 'request', prc: 'test/request', rid: '1' } }),
      ),
    ).toBe(true)
    expect(
      isType(
        clientValidator,
        createUnsignedToken({ payload: { typ: 'event', prc: 'test/event', data: { foo: 'bar' } } }),
      ),
    ).toBe(true)
    expect(
      isType(
        clientValidator,
        createUnsignedToken({ payload: { typ: 'send', prc: 'test/channel', rid: '1', val: '1' } }),
      ),
    ).toBe(true)

    const serverSchema = createServerMessageSchema(protocol)
    const serverValidator = createValidator({ ...serverSchema, $id: 'server-h06-valid' })

    expect(
      isType(
        serverValidator,
        createUnsignedToken({ payload: { typ: 'result', rid: '1', val: 'test' } }),
      ),
    ).toBe(true)
    expect(
      isType(
        serverValidator,
        createUnsignedToken({ payload: { typ: 'receive', rid: '1', val: 1 } }),
      ),
    ).toBe(true)
    expect(
      isType(
        serverValidator,
        createUnsignedToken({ payload: { typ: 'error', rid: '1', code: 'ERR', msg: 'test' } }),
      ),
    ).toBe(true)
  })

  test('accepts messages with optional jti field', () => {
    const schema = createClientMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'client-h06-jti' })

    const abortWithJti = createUnsignedToken({
      payload: { typ: 'abort', rid: '1', jti: 'abc-123' },
    })
    expect(isType(validator, abortWithJti)).toBe(true)
  })
})

describe('H-05: string length constraints', () => {
  test('rejects client messages with oversized rid', () => {
    const schema = createClientMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'client-h05-rid' })

    const oversizedRid = 'x'.repeat(200)

    const abortOversized = createUnsignedToken({ payload: { typ: 'abort', rid: oversizedRid } })
    expect(isType(validator, abortOversized)).toBe(false)

    const requestOversized = createUnsignedToken({
      payload: {
        typ: 'request',
        prc: 'test/request',
        rid: oversizedRid,
      },
    })
    expect(isType(validator, requestOversized)).toBe(false)
  })

  test('rejects client messages with oversized jti', () => {
    const schema = createClientMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'client-h05-jti' })

    const oversizedJti = 'x'.repeat(200)
    const abort = createUnsignedToken({ payload: { typ: 'abort', rid: '1', jti: oversizedJti } })
    expect(isType(validator, abort)).toBe(false)
  })

  test('rejects abort with oversized rsn', () => {
    const schema = createClientMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'client-h05-rsn' })

    const oversizedRsn = 'x'.repeat(2000)
    const abort = createUnsignedToken({ payload: { typ: 'abort', rid: '1', rsn: oversizedRsn } })
    expect(isType(validator, abort)).toBe(false)
  })

  test('rejects error messages with oversized code or msg', () => {
    const schema = createServerMessageSchema(protocol)
    const validator = createValidator({ ...schema, $id: 'server-h05-error' })

    const errorOversizedCode = createUnsignedToken({
      payload: {
        typ: 'error',
        rid: '1',
        code: 'x'.repeat(200),
        msg: 'test',
      },
    })
    expect(isType(validator, errorOversizedCode)).toBe(false)

    const errorOversizedMsg = createUnsignedToken({
      payload: {
        typ: 'error',
        rid: '1',
        code: 'ERR',
        msg: 'x'.repeat(5000),
      },
    })
    expect(isType(validator, errorOversizedMsg)).toBe(false)
  })

  test('accepts messages within length limits', () => {
    const clientSchema = createClientMessageSchema(protocol)
    const clientValidator = createValidator({ ...clientSchema, $id: 'client-h05-valid' })

    expect(
      isType(
        clientValidator,
        createUnsignedToken({
          payload: {
            typ: 'abort',
            rid: 'abc-123',
            jti: 'jti-456',
            rsn: 'user cancelled',
          },
        }),
      ),
    ).toBe(true)

    const serverSchema = createServerMessageSchema(protocol)
    const serverValidator = createValidator({ ...serverSchema, $id: 'server-h05-valid' })

    expect(
      isType(
        serverValidator,
        createUnsignedToken({
          payload: {
            typ: 'error',
            rid: '1',
            code: 'NOT_FOUND',
            msg: 'Resource not found',
          },
        }),
      ),
    ).toBe(true)
  })
})

describe('events without data', () => {
  const dataless = {
    'test/ping': { type: 'event' },
    'test/request': { type: 'request', result: { type: 'string' } },
  } as const satisfies ProtocolDefinition

  test('accepts an event without data', () => {
    const validator = createValidator({
      ...createClientMessageSchema(dataless),
      $id: 'client-dataless',
    })
    const ping = createUnsignedToken({ payload: { typ: 'event', prc: 'test/ping' } })
    expect(isType(validator, ping)).toBe(true)
  })

  test('rejects data on an event that declares none', () => {
    const validator = createValidator({
      ...createClientMessageSchema(dataless),
      $id: 'client-dataless-extra',
    })
    const ping = createUnsignedToken({
      payload: { typ: 'event', prc: 'test/ping', data: { foo: 'bar' } },
    })
    expect(isType(validator, ping)).toBe(false)
  })
})
