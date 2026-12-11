import { createUnsignedToken, isSignedToken, randomIdentity } from '@kokuin/token'
import { createValidator, isType } from '@sozai/schema'
import { describe, expect, expectTypeOf, test } from 'vitest'

import {
  createMessageSchema,
  createResultMessageWithoutValueSchema,
  createServerMessageSchema,
  type ErrorReplyPayload,
  type ProtocolDefinition,
  type ResultReplyPayload,
} from '../src/index.js'

const protocol = {
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
  finish: { type: 'request', param: { type: 'string' } },
} as const satisfies ProtocolDefinition

const upgraded = createValidator(createServerMessageSchema(protocol))
const upgradedValueless = createValidator(createResultMessageWithoutValueSchema())
const result = { typ: 'result', rid: 'request-1', val: 'hello' }
const error = { typ: 'error', rid: 'request-1', code: 'FAILED', msg: 'Failed' }
const valueless = { typ: 'result', rid: 'request-1' }
const identity = randomIdentity()

describe('reply request binding', () => {
  test('accepts bound and legacy result and error replies', async () => {
    for (const legacy of [result, error]) {
      for (const payload of [legacy, { ...legacy, req: 'request-token-1' }]) {
        for (const reply of [
          createUnsignedToken({ payload }),
          await identity.signToken({ payload }),
        ]) {
          expect(isType(upgraded, reply)).toBe(true)
        }
      }
    }
  })

  test.each(['any', 'signed', 'unsigned'] as const)(
    'rejects unsigned and unbound signed valueless request results in %s schemas',
    async (type) => {
      const validator = createValidator(createServerMessageSchema(protocol, type))
      for (const payload of [valueless, { ...valueless, req: 'request-token-1' }]) {
        expect(isType(validator, createUnsignedToken({ payload }))).toBe(false)
      }
      expect(isType(validator, await identity.signToken({ payload: valueless }))).toBe(false)
      const bound = await identity.signToken({
        payload: { ...valueless, req: 'request-token-1' },
      })
      expect(isType(validator, bound)).toBe(type !== 'unsigned')
    },
  )

  test('accepts a valueless bound result', async () => {
    for (const payload of [valueless, { ...valueless, req: 'request-token-1' }]) {
      for (const reply of [
        createUnsignedToken({ payload }),
        await identity.signToken({ payload }),
      ]) {
        expect(isType(upgradedValueless, reply)).toBe(true)
        expect(isType(upgraded, reply)).toBe(isSignedToken(reply) && 'req' in payload)
      }
    }
  })

  test('bounds the request binding', async () => {
    for (const legacy of [result, error, valueless]) {
      for (const req of ['x'.repeat(128), 'x'.repeat(129), 123, null]) {
        const payload = { ...legacy, req }
        for (const reply of [
          createUnsignedToken({ payload }),
          await identity.signToken({ payload }),
        ]) {
          const expected = typeof req === 'string' && req.length === 128
          expect(isType(upgraded, reply)).toBe(
            expected && (legacy !== valueless || isSignedToken(reply)),
          )
          if (legacy === valueless) {
            expect(isType(upgradedValueless, reply)).toBe(expected)
          }
        }
      }
    }
  })

  test('exposes optional bindings in handwritten types', () => {
    expectTypeOf<ResultReplyPayload<string>['req']>().toEqualTypeOf<string | undefined>()
    expectTypeOf<ErrorReplyPayload<'FAILED', undefined>['req']>().toEqualTypeOf<
      string | undefined
    >()
  })
})

describe('reply binding regression guards', () => {
  test('preserves the old validator compatibility boundary', async () => {
    const oldValidator = createValidator({
      anyOf: [
        createMessageSchema({
          type: 'object',
          properties: {
            typ: { const: 'result' },
            rid: { type: 'string', maxLength: 128 },
            val: { type: 'string' },
            jti: { type: 'string', maxLength: 128 },
          },
          required: ['typ', 'rid', 'val'],
          additionalProperties: false,
        }),
        createMessageSchema({
          type: 'object',
          properties: {
            typ: { const: 'error' },
            rid: { type: 'string', maxLength: 128 },
            code: { type: 'string', maxLength: 128 },
            msg: { type: 'string', maxLength: 4096 },
            data: { type: 'object', maxProperties: 64 },
            jti: { type: 'string', maxLength: 128 },
          },
          required: ['typ', 'rid', 'code', 'msg'],
          additionalProperties: false,
        }),
      ],
    })
    for (const payload of [result, error]) {
      const bound = { ...payload, req: 'request-token-1' }
      for (const withReq of [
        createUnsignedToken({ payload: bound }),
        await identity.signToken({ payload: bound }),
      ]) {
        expect(isType(oldValidator, withReq)).toBe(false)
      }
      for (const legacy of [
        createUnsignedToken({ payload }),
        await identity.signToken({ payload }),
      ]) {
        expect(isType(oldValidator, legacy)).toBe(true)
      }
    }
  })

  test('keeps unsigned-only envelope validation explicit', async () => {
    const unsignedOnly = createValidator(createServerMessageSchema(protocol, 'unsigned'))
    for (const payload of [result, error]) {
      const signedReply = await identity.signToken({ payload })
      expect(isType(unsignedOnly, signedReply)).toBe(false)
      expect(isType(unsignedOnly, createUnsignedToken({ payload }))).toBe(true)
    }
  })
})

test.each(['stream', 'channel'] as const)(
  'preserves omitted valueless %s result variants',
  (type) => {
    const schema = createServerMessageSchema({
      messages: { type, receive: { type: 'string' }, send: { type: 'string' } },
    })
    const validator = createValidator(schema)
    expect(isType(validator, createUnsignedToken({ payload: valueless }))).toBe(false)
    expect(
      isType(
        validator,
        createUnsignedToken({ payload: { typ: 'receive', rid: 'request-1', val: 'hello' } }),
      ),
    ).toBe(true)
  },
)
