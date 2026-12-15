import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import * as token from '@kokuin/token'
import { createIdentity, randomIdentity } from '@kokuin/token'
import { expect, onTestFinished, test, vi } from 'vitest'

import { serve } from '../src/index.js'

const protocol = {
  ping: { type: 'request', param: { type: 'null' }, result: { type: 'string' } },
} as const

test.each(['write', 'authority'] as const)(
  'RPC verification selects the write key for a device %s signature',
  async (signer) => {
    const device = await createIdentity({
      keys: [
        { purpose: 'write', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
        { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
      ],
    })
    const verification = vi.spyOn(token, 'verifyToken')
    onTestFinished(() => verification.mockRestore())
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
      iss: device.longForm,
      typ: 'request' as const,
      prc: 'ping' as const,
      prm: null,
      rid: 'device-rpc',
      aud: identity.id,
      exp: Math.floor(Date.now() / 1000) + 300,
    }
    const message = await (signer === 'write'
      ? device.signToken({ payload, embedLongForm: true })
      : device.signAuthorityToken({ payload, embedLongForm: true }))
    await transports.client.write(message)
    const reply = await transports.client.read()
    expect(verification).toHaveBeenCalledWith(expect.objectContaining({ payloadType: 'rpc' }))
    if (signer === 'write') {
      expect(reply.value?.payload).toMatchObject({ typ: 'result', val: 'pong' })
      expect(handler).toHaveBeenCalledOnce()
    } else {
      expect(reply.value?.payload).toMatchObject({ typ: 'error', code: 'EK02' })
      expect(handler).not.toHaveBeenCalled()
    }
  },
)
