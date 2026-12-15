import type { AnyClientPayloadOf, ProtocolDefinition } from '@enkaku/protocol'
import { createCapability } from '@kokuin/capability'
import { createIdentity, randomIdentity, stringifyToken } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import { type AccessRule, checkClientToken } from '../src/access-control.js'

type Payload = AnyClientPayloadOf<ProtocolDefinition>

describe('access control', () => {
  describe('using server signer', () => {
    test('server signer can access all procedures', async () => {
      const signer = randomIdentity()
      const token = await signer.signToken({ payload: { prc: 'enkaku:test/test' } as Payload })
      await expect(checkClientToken(signer.id, {}, token)).resolves.toEqual({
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
      await expect(checkClientToken(serverSigner.id, {}, token)).resolves.toEqual({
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
        await checkClientToken(signer.id, {}, token)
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
        await checkClientToken(signer.id, {}, token)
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
        checkClientToken(serverSigner.id, { 'enkaku:graph/test': { allow: true } }, token),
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
        checkClientToken(serverSigner.id, { 'enkaku:graph/test': config }, token),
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
        checkClientToken(serverSigner.id, { 'enkaku:graph/test': config }, token),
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
        checkClientToken(
          serverSigner.id,
          { 'enkaku:graph/test': { allow: [clientSigner.id] } },
          token,
        ),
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
        checkClientToken(
          serverSigner.id,
          { 'enkaku:graph/test': { allow: [delegationSigner.id] } },
          token,
        ),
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

      await checkClientToken(
        serverSigner.id,
        { 'enkaku:graph/test': { allow: [delegationSigner.id] } },
        token,
        { verifyToken },
      )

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
        checkClientToken(
          serverSigner.id,
          { 'enkaku:graph/test': { allow: [delegationSigner.id] } },
          token,
          { verifyToken },
        ),
      ).rejects.toThrow('Token revoked')
    })
  })
})
