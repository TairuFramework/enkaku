import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createIdentity, randomIdentity, verifyToken } from '@kokuin/token'
import { expect, onTestFinished, test, vi } from 'vitest'

import { serve } from '../src/index.js'

vi.mock('@kokuin/token', { spy: true })

const protocol = {
  ping: { type: 'request', param: { type: 'null' }, result: { type: 'string' } },
} as const

test.each(['write', 'authority'] as const)(
  'RPC verification selects the write key for a multi-key %s signature',
  async (signer) => {
    const peer = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const verification = vi.mocked(verifyToken)
    verification.mockClear()
    const handler = vi.fn(async () => 'pong')
    const transports = new DirectTransports<
      AnyServerMessageOf<typeof protocol>,
      AnyClientMessageOf<typeof protocol>
    >()
    const identity = randomIdentity()
    const server = serve<typeof protocol>({
      identity,
      handlers: { ping: handler },
      accessRules: { ping: { allow: true } },
      transport: transports.server,
    })
    onTestFinished(async () => {
      await server.dispose()
      await transports.dispose()
    })
    const payload = {
      iss: peer.longForm,
      typ: 'request' as const,
      prc: 'ping' as const,
      prm: null,
      rid: 'peer-rpc',
      aud: identity.id,
      exp: Math.floor(Date.now() / 1000) + 300,
    }
    const message = await (signer === 'write'
      ? peer.signToken({ payload, embedLongForm: true })
      : peer.signAuthorityToken({ payload, embedLongForm: true }))
    await transports.client.write(message)
    const reply = await transports.client.read()
    expect(verification).toHaveBeenCalledWith(expect.objectContaining({ keyPurpose: 'write' }))
    if (signer === 'write') {
      expect(reply.value?.payload).toMatchObject({ typ: 'result', val: 'pong' })
      expect(handler).toHaveBeenCalledOnce()
    } else {
      expect(reply.value?.payload).toMatchObject({
        typ: 'error',
        code: 'EK04',
        data: { reason: 'ACCESS_DENIED' },
      })
      expect(handler).not.toHaveBeenCalled()
    }
  },
)
