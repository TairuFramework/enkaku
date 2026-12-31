import type { AnyClientPayloadOf, ProtocolDefinition } from '@enkaku/protocol'
import {
  CapabilityErrors,
  createCapability,
  DENY_SET_UNAVAILABLE,
  type DelegationChainOptions,
} from '@kokuin/capability'
import { createIdentity, randomIdentity, stringifyToken, TokenErrors } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type AccessRule, checkClientToken } from '../src/access-control.js'

type Payload = AnyClientPayloadOf<ProtocolDefinition>

describe('access control', () => {
  describe('using server signer', () => {
    test('server signer can access all procedures', async () => {
      const signer = randomIdentity()
      const token = await signer.signToken({ payload: { prc: 'enkaku:test/test' } as Payload })
      await expect(checkClientToken({ serverID: signer.id, rules: {}, token })).resolves.toEqual({
        verifyDelegation: expect.any(Function),
      })
    })

    test('with delegation', async () => {
      const serverSigner = await createIdentity({
        keys: [
          { purpose: 'write', alg: 'EdDSA' },
          { purpose: 'kem', alg: 'X-Wing' },
          { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
        ],
      })
      const clientSigner = randomIdentity()
      const delegation = await createCapability({
        signer: serverSigner,
        payload: {
          aud: clientSigner.id,
          sub: serverSigner.id,
          act: 'enkaku:graph/*',
          res: serverSigner.id,
        },
      })
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
          sub: serverSigner.id,
          cap: stringifyToken(delegation),
        } as unknown as Payload,
      })
      await expect(
        checkClientToken({ serverID: serverSigner.id, rules: {}, token }),
      ).resolves.toEqual({
        verifyDelegation: expect.any(Function),
      })
    })

    test('audience check', async () => {
      const signer = randomIdentity()
      const token = await signer.signToken({
        payload: {
          prc: 'enkaku:test/test',
          aud: 'did:test:123',
        } as unknown as Payload,
      })
      await expect(async () => {
        await checkClientToken({ serverID: signer.id, rules: {}, token })
      }).rejects.toThrow('Invalid audience')
    })

    test('expiration check', async () => {
      const signer = randomIdentity()
      const token = await signer.signToken({
        payload: {
          prc: 'enkaku:test/test',
          exp: 1000,
        } as unknown as Payload,
      })
      await expect(async () => {
        await checkClientToken({ serverID: signer.id, rules: {}, token })
      }).rejects.toThrow('Invalid token: expired')
    })
  })

  describe('public access', () => {
    test('can execute allowed procedures', async () => {
      const serverSigner = randomIdentity()
      const clientSigner = randomIdentity()
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
        } as unknown as Payload,
      })
      await expect(
        checkClientToken({
          serverID: serverSigner.id,
          rules: { 'enkaku:graph/test': { allow: true } },
          token,
        }),
      ).resolves.toEqual({ verifyDelegation: expect.any(Function) })
    })
  })

  describe('AccessRule with encryption', () => {
    test('config with allow: true acts as public access', async () => {
      const serverSigner = randomIdentity()
      const clientSigner = randomIdentity()
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
        } as unknown as Payload,
      })
      const config: AccessRule = { allow: true, encryption: 'required' }
      await expect(
        checkClientToken({
          serverID: serverSigner.id,
          rules: { 'enkaku:graph/test': config },
          token,
        }),
      ).resolves.toEqual({ verifyDelegation: expect.any(Function) })
    })

    test('config with allow-list works like array access', async () => {
      const serverSigner = randomIdentity()
      const clientSigner = randomIdentity()
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
        } as unknown as Payload,
      })
      const config: AccessRule = {
        allow: [clientSigner.id],
        encryption: 'required',
      }
      await expect(
        checkClientToken({
          serverID: serverSigner.id,
          rules: { 'enkaku:graph/test': config },
          token,
        }),
      ).resolves.toEqual({ verifyDelegation: expect.any(Function) })
    })
  })

  describe('allow-list access', () => {
    test('can execute allowed procedures', async () => {
      const serverSigner = randomIdentity()
      const clientSigner = randomIdentity()
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
        } as unknown as Payload,
      })
      await expect(
        checkClientToken({
          serverID: serverSigner.id,
          rules: { 'enkaku:graph/test': { allow: [clientSigner.id] } },
          token,
        }),
      ).resolves.toEqual({ verifyDelegation: expect.any(Function) })
    })

    test('with delegation', async () => {
      const serverSigner = randomIdentity()
      const delegationSigner = await createIdentity({
        keys: [
          { purpose: 'write', alg: 'EdDSA' },
          { purpose: 'kem', alg: 'X-Wing' },
          { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
        ],
      })
      const clientSigner = randomIdentity()
      const delegation = await createCapability({
        signer: delegationSigner,
        payload: {
          aud: clientSigner.id,
          sub: delegationSigner.id,
          act: 'enkaku:graph/*',
          res: serverSigner.id,
        },
      })
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
          sub: delegationSigner.id,
          cap: stringifyToken(delegation),
        } as unknown as Payload,
      })
      await expect(
        checkClientToken({
          serverID: serverSigner.id,
          rules: { 'enkaku:graph/test': { allow: [delegationSigner.id] } },
          token,
        }),
      ).resolves.toEqual({ verifyDelegation: expect.any(Function) })
    })
  })

  describe('verifyToken hook', () => {
    test('checkClientToken passes verifyToken option to checkCapability', async () => {
      const serverSigner = randomIdentity()
      const delegationSigner = await createIdentity({
        keys: [
          { purpose: 'write', alg: 'EdDSA' },
          { purpose: 'kem', alg: 'X-Wing' },
          { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
        ],
      })
      const clientSigner = randomIdentity()

      const delegation = await createCapability({
        signer: delegationSigner,
        payload: {
          aud: clientSigner.id,
          sub: delegationSigner.id,
          act: 'enkaku:graph/*',
          res: serverSigner.id,
        },
      })
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
          sub: delegationSigner.id,
          cap: stringifyToken(delegation),
        } as unknown as Payload,
      })

      const verifyToken = vi.fn()

      await checkClientToken({
        serverID: serverSigner.id,
        rules: { 'enkaku:graph/test': { allow: [delegationSigner.id] } },
        token,
        options: { verifyToken },
      })

      expect(verifyToken).toHaveBeenCalledTimes(1)
    })

    test('checkClientToken rejects when verifyToken hook throws', async () => {
      const serverSigner = randomIdentity()
      const delegationSigner = await createIdentity({
        keys: [
          { purpose: 'write', alg: 'EdDSA' },
          { purpose: 'kem', alg: 'X-Wing' },
          { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
        ],
      })
      const clientSigner = randomIdentity()

      const delegation = await createCapability({
        signer: delegationSigner,
        payload: {
          aud: clientSigner.id,
          sub: delegationSigner.id,
          act: 'enkaku:graph/*',
          res: serverSigner.id,
        },
      })
      const token = await clientSigner.signToken({
        payload: {
          prc: 'enkaku:graph/test',
          aud: serverSigner.id,
          sub: delegationSigner.id,
          cap: stringifyToken(delegation),
        } as unknown as Payload,
      })

      const verifyToken = vi.fn(() => {
        throw new Error('Token revoked')
      })

      await expect(
        checkClientToken({
          serverID: serverSigner.id,
          rules: { 'enkaku:graph/test': { allow: [delegationSigner.id] } },
          token,
          options: { verifyToken },
        }),
      ).rejects.toThrow('Token revoked')
    })
  })
})

describe('delegation decisions', () => {
  async function checkDelegation(options: DelegationChainOptions) {
    const subject = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const client = randomIdentity()
    const serverID = randomIdentity().id
    const cap = await createCapability({
      signer: subject,
      payload: { aud: client.id, sub: subject.id, act: 'ping', res: serverID },
    })
    const token = await client.signToken({
      payload: { prc: 'ping', aud: serverID, sub: subject.id, cap: stringifyToken(cap) },
    })
    const decision = await checkClientToken({
      serverID,
      rules: { ping: { allow: async ({ verifyDelegation }) => !(await verifyDelegation()) } },
      token,
      options,
    })

    return decision.verifyDelegation()
  }

  test.each([
    [
      CapabilityErrors.create('INVALID_CAPABILITY', {
        message: 'Invalid capability: permission mismatch',
      }),
      false,
    ],
    [CapabilityErrors.create('CAPABILITY_EXPIRED', { message: 'Invalid token: expired' }), false],
    [CapabilityErrors.create('DENY_SET_UNAVAILABLE', { message: DENY_SET_UNAVAILABLE }), false],
    [TokenErrors.create('INVALID_PAYLOAD', { message: 'Invalid payload: no capability' }), false],
    [TokenErrors.create('INVALID_TOKEN', { message: 'Invalid token data' }), false],
    [CapabilityErrors.create('TOKEN_REVOKED', { message: 'Token revoked: parent' }), 'throw'],
    [
      CapabilityErrors.create('INVALID_PATTERN', { message: 'Invalid pattern: empty string' }),
      'throw',
    ],
    [TokenErrors.create('TOKEN_EXPIRED', { message: 'Token expired' }), 'throw'],
    [TokenErrors.create('TOKEN_NOT_YET_VALID', { message: 'Token not yet valid' }), 'throw'],
    [TokenErrors.create('INVALID_SIGNATURE', { message: 'Invalid signature' }), 'throw'],
    [
      TokenErrors.create('MISSING_SIGNATURE', {
        message: 'Missing signature for token with signed header',
      }),
      'throw',
    ],
    [TokenErrors.create('UNSUPPORTED_TOKEN', { message: 'Unsupported token' }), 'throw'],
    [
      TokenErrors.create('UNSUPPORTED_ALGORITHM', { message: 'Unsupported signature algorithm' }),
      'throw',
    ],
    [TokenErrors.create('INVALID_DID', { message: 'Invalid DID format' }), 'throw'],
    [TokenErrors.create('KEY_NOT_FOUND', { message: 'Key not found' }), 'throw'],
    [
      TokenErrors.create('KEY_RELATIONSHIP_MISMATCH', { message: 'Key relationship mismatch' }),
      'throw',
    ],
    [TokenErrors.create('ISSUER_KEY_NOT_FOUND', { message: 'Issuer key not found' }), 'throw'],
    [
      TokenErrors.create('ISSUER_UNRESOLVABLE', { message: 'Unknown DID: did:test:issuer' }),
      'throw',
    ],
    [TokenErrors.create('ISSUER_RESOLUTION_FAILED', { message: 'Lookup failed' }), 'throw'],
    [
      TokenErrors.create('DID_DOCUMENT_MISSING', {
        message: 'DID document missing: did:test:issuer',
      }),
      'throw',
    ],
  ] as const)('%s gives %s', async (error, expected) => {
    const result = checkDelegation({
      verifyToken: async () => {
        throw error
      },
    })

    if (expected === false) {
      await expect(result).resolves.toBe(false)
    } else {
      await expect(result).rejects.toBe(error)
    }
  })

  test.each(['verifyToken', 'resolveDenySet', 'wrapped capability'])(
    'raises a plain error from %s',
    async (source) => {
      const error =
        source === 'wrapped capability'
          ? new Error('Hook failed', { cause: CapabilityErrors.create('INVALID_CAPABILITY') })
          : new Error('Invalid capability: refused')
      const reject = async () => {
        throw error
      }
      const options =
        source === 'resolveDenySet'
          ? { methods: [{ method: 'peer', resolve: vi.fn(), resolveDenySet: reject }] }
          : { verifyToken: reject }

      await expect(checkDelegation(options)).rejects.toBe(error)
    },
  )
})
