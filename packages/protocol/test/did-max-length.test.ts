import { createIdentity, MAX_PEER4_LONG_FORM_LENGTH } from '@kokuin/token'
import { createValidator, isType } from '@sozai/schema'
import { describe, expect, test } from 'vitest'

import { createSignedMessageSchema } from '../src/schemas/message.js'

describe('signed message DID claim length', () => {
  const payloadSchema = {
    type: 'object',
    properties: { typ: { type: 'string' }, prc: { type: 'string' }, rid: { type: 'string' } },
    required: ['typ', 'prc', 'rid'],
    additionalProperties: false,
  } as const

  test.each(['iss', 'sub', 'aud'] as const)(
    'admits a real three-key device long-form %s and enforces the peer4 bound',
    async (claim) => {
      const identity = await createIdentity({
        didMethod: 'peer:4',
        keys: [
          { purpose: 'write', alg: 'EdDSA' },
          { purpose: 'kem', alg: 'X-Wing' },
          { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
        ],
      })
      expect(identity.longForm.length).toBeGreaterThan(5680)

      const token = await identity.signToken({
        payload: { typ: 'request', prc: 'test/request', rid: '1' },
        embedLongForm: true,
      })
      expect(token.payload.iss).toBe(identity.longForm)

      const validator = createValidator({
        ...createSignedMessageSchema(payloadSchema),
        $id: 'did-max-length',
      })
      expect(identity.longForm.length).toBeLessThanOrEqual(MAX_PEER4_LONG_FORM_LENGTH)
      const withClaim = { ...token, payload: { ...token.payload, [claim]: identity.longForm } }
      expect(isType(validator, withClaim)).toBe(true)

      const atBound = {
        ...token,
        payload: { ...token.payload, [claim]: 'x'.repeat(MAX_PEER4_LONG_FORM_LENGTH) },
      }
      expect(isType(validator, atBound)).toBe(true)

      const overLong = {
        ...token,
        payload: { ...token.payload, [claim]: 'x'.repeat(MAX_PEER4_LONG_FORM_LENGTH + 1) },
      }
      expect(isType(validator, overLong)).toBe(false)
    },
  )
})
