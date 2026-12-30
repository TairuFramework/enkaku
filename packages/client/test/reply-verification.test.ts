import type { AnyClientMessageOf, AnyServerMessageOf, UnknownReplyPayload } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import {
  createIdentity,
  createUnsignedToken,
  decodeMultibase,
  decodePeer4,
  encodeMultibase,
  multihashSHA256,
  normalizeDID,
  randomIdentity,
  type SigningIdentity,
} from '@kokuin/token'
import { defer } from '@sozai/async'
import { getLogger } from '@sozai/log'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { Client, type ClientParams, RequestError, ServerAuthenticationError } from '../src/index.js'
import { verifyServerReply } from '../src/reply-verification.js'

const protocol = {
  echo: { type: 'request', result: { type: 'string' } },
  empty: { type: 'request' },
} as const

type Protocol = typeof protocol

type SetupParams = Partial<ClientParams<Protocol>> & { signer?: SigningIdentity }

function setup({ signer = randomIdentity(), ...params }: SetupParams = {}) {
  const transports = new DirectTransports<
    AnyServerMessageOf<Protocol>,
    AnyClientMessageOf<Protocol>
  >()
  const client = new Client<Protocol>({
    transport: transports.client,
    serverID: signer.id,
    identity: randomIdentity(),
    verifyReply: true,
    ...params,
  })
  onTestFinished(async () => {
    await client.dispose()
    await transports.dispose()
  })
  async function read() {
    const next = await transports.server.read()
    if (next.value == null) throw new Error('Missing request')
    return next.value
  }
  async function signed(
    message: AnyClientMessageOf<Protocol>,
    extra: Record<string, unknown> = {},
  ) {
    return signer.signToken({
      embedLongForm: 'doc' in message.payload && message.payload.doc === true ? false : undefined,
      payload: {
        typ: 'result' as const,
        rid: message.payload.rid,
        req: 'jti' in message.payload ? message.payload.jti : undefined,
        val: 'ok',
        iss: signer.id,
        ...extra,
      },
    })
  }
  async function write(message: unknown) {
    await transports.server.write(message as AnyServerMessageOf<Protocol>)
  }
  return { client, transports, read, signed, write, signer }
}

function peerIdentity() {
  return createIdentity({
    keys: [
      { purpose: 'write', alg: 'EdDSA' },
      { purpose: 'kem', alg: 'X-Wing' },
      { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
    ],
    didMethod: 'peer:4',
  })
}

describe('reply authentication', () => {
  test('a settlement exception rejects the verified call and releases its ID', async () => {
    const fixture = setup()
    const call = fixture.client.request('echo', { id: 'reusable' })
    const error = new Error('settlement')
    const spy = vi.spyOn(RequestError, 'fromPayload').mockImplementationOnce(() => {
      throw error
    })
    onTestFinished(() => {
      spy.mockRestore()
    })
    const rejected = expect(call).rejects.toBe(error)
    await fixture.write(
      await fixture.signed(await fixture.read(), {
        typ: 'error',
        code: 'EK04',
        msg: 'Denied',
        data: { reason: 'ACCESS_DENIED' },
      }),
    )
    await rejected
    const next = fixture.client.request('echo', { id: 'reusable' })
    await fixture.write(await fixture.signed(await fixture.read()))
    await expect(next).resolves.toBe('ok')
  })

  test('rejects a malformed error without affecting another request', async () => {
    const fixture = setup()
    const failed = fixture.client.request('echo')
    const rejected = expect(failed).rejects.toMatchObject({ reason: 'INVALID_ERROR_REPLY' })
    const request = await fixture.read()
    const good = fixture.client.request('echo')
    const goodRequest = await fixture.read()
    await fixture.write(
      await fixture.signed(request, {
        typ: 'error',
        code: 'BROKEN',
        msg: { toString: null, valueOf: null },
      }),
    )
    await rejected
    await fixture.write(await fixture.signed(goodRequest))
    await expect(good).resolves.toBe('ok')
  })

  test.each(['receive', 'unknown'])('rejects a bound signed %s reply as unbound', async (typ) => {
    const fixture = setup()
    const call = fixture.client.request('echo', { id: 'reusable' })
    const rejected = expect(call).rejects.toMatchObject({
      name: 'ServerAuthenticationError',
      reason: 'REPLY_UNBOUND',
    })
    await fixture.write(await fixture.signed(await fixture.read(), { typ }))
    await rejected
    expect(fixture.client.verifiedServerID).toBeUndefined()
    const reused = fixture.client.request('echo', { id: 'reusable' })
    await fixture.write(await fixture.signed(await fixture.read()))
    await expect(reused).resolves.toBe('ok')
  })

  test.each([false, true])(
    'settles a verified abort acknowledgement before the cleanup timer: malformed %s',
    async (malformed) => {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      const fixture = setup({ abortCleanupTimeout: 30_000 })
      const call = fixture.client.request('echo')
      const outcome = call.catch((error: unknown) => error)
      const request = await fixture.read()
      expect(call.signal.aborted).toBe(false)
      call.abort('Stop')
      await fixture.read()
      await fixture.write(
        await fixture.signed(request, {
          typ: 'error',
          code: 'EK10',
          data: { reason: 'REQUEST_ABORTED' },
          msg: malformed ? { toString: null, valueOf: null } : 'Aborted',
        }),
      )
      await expect(outcome).resolves.toBe('Stop')
    },
  )

  test.each(['result', 'error'] as const)('logs a verified %s reply', async (typ) => {
    const logger = getLogger(['enkaku', 'test', 'verified-reply'])
    const log = vi.spyOn(logger, typ === 'error' ? 'debug' : 'trace')
    const fixture = setup({ logger })
    const call = fixture.client.request('echo')
    const outcome = call.catch((error: unknown) => error)
    await fixture.write(
      await fixture.signed(await fixture.read(), {
        typ,
        code: 'EK01',
        data: { reason: 'HANDLER_FAILED' },
        msg: 'Failed',
      }),
    )
    await outcome
    expect(log).toHaveBeenCalledWith(
      typ === 'error'
        ? 'error reply for {type} {procedure} with ID {rid}: {error}'
        : 'result reply for {type} {procedure} with ID {rid}: {result}',
      expect.objectContaining({
        type: 'request',
        procedure: 'echo',
        rid: call.id,
        ...(typ === 'error'
          ? { error: expect.objectContaining({ code: 'EK01', data: { reason: 'HANDLER_FAILED' } }) }
          : { result: 'ok' }),
      }),
    )
  })

  test('resolves short issuers only with their own document', async () => {
    const identity = await peerIdentity()
    const other = await peerIdentity()
    const payload = { typ: 'result' as const, rid: 'r', req: 'j', val: 'ok' }
    const message = await identity.signToken({ payload, embedLongForm: false })
    const params = { message, serverID: identity.id, requestJTI: 'j' }
    const known = { ...params, document: identity.doc }
    expect(await verifyServerReply(known)).toMatchObject({ verified: true })
    const unknown = await other.signToken({ payload, embedLongForm: false })
    for (const input of [params, { ...known, message: unknown }]) {
      expect(await verifyServerReply(input)).toMatchObject({
        verified: false,
        error: { reason: 'REPLY_INVALID_SIGNATURE' },
      })
    }
    const full = { ...params, message: await identity.signToken({ payload }) }
    expect(await verifyServerReply(full)).toMatchObject({ verified: true, document: identity.doc })
    for (const input of [
      { ...full, requestJTI: 'wrong' },
      { ...full, serverID: other.id },
    ]) {
      const outcome = await verifyServerReply(input)
      expect(outcome.verified).toBe(false)
      expect(outcome).not.toHaveProperty('document')
    }
  })

  test.each(['unchecked', 'key'] as const)('omits doc for %s replies', async (kind) => {
    const signer = await peerIdentity()
    const fixture = setup(
      kind === 'unchecked' ? { signer, serverID: signer.longForm, verifyReply: false } : {},
    )
    for (let i = 0; i < 2; i++) {
      const call = fixture.client.request('echo')
      const request = await fixture.read()
      expect(request.payload).not.toHaveProperty('doc')
      await fixture.write(await fixture.signed(request))
      await call
    }
  })

  test('verifies normalised peer4 identities', async () => {
    const identity = await peerIdentity()
    const signer: SigningIdentity = {
      id: identity.id,
      alg: 'EdDSA',
      signToken: (params) => identity.signToken({ ...params, embedLongForm: false }),
    }
    const fixture = setup({ signer, serverID: identity.longForm })
    const call = fixture.client.request('echo')
    const observed = call.then((value) => {
      expect(fixture.client.verifiedServerID).toBe(normalizeDID(identity.longForm))
      return value
    })
    const request = await fixture.read()
    const reply = await fixture.signed(request)
    expect(reply.payload.iss).toBe(identity.id)
    await fixture.write(reply)
    await expect(observed).resolves.toBe('ok')
    expect(request.payload).toHaveProperty('doc', true)
  })

  test('sets identity before rejecting a verified error', async () => {
    const fixture = setup()
    const call = fixture.client.request('echo')
    const observed = call.catch((error) => {
      expect(fixture.client.verifiedServerID).toBe(normalizeDID(fixture.signer.id))
      expect(error).toBeInstanceOf(RequestError)
      expect(error).toMatchObject({
        code: 'KB04',
        message: 'Original failure',
        data: { reason: 'ORIGINAL', detail: 42 },
      })
    })
    await fixture.write(
      await fixture.signed(await fixture.read(), {
        typ: 'error',
        code: 'KB04',
        msg: 'Original failure',
        data: { reason: 'ORIGINAL', detail: 42 },
      }),
    )
    await observed
  })

  test('refuses a non-canonical configured peer4 document at construction', async () => {
    const identity = await peerIdentity()
    const document = decodeMultibase(identity.longForm.slice(identity.id.length + 1))
    const encodedDocument = encodeMultibase(new Uint8Array([...document, 32]))
    const hash = encodeMultibase(multihashSHA256(new TextEncoder().encode(encodedDocument)))
    const serverID = `did:peer:4${hash}:${encodedDocument}`
    expect(decodePeer4({ longForm: serverID }).doc).toEqual(identity.doc)
    expect(() => setup({ signer: identity, serverID })).toThrow(
      expect.objectContaining({
        code: 'EK02',
        reason: 'INVALID_SERVER_ID',
        cause: expect.objectContaining({ message: 'Non-canonical did:peer:4 long form' }),
      }),
    )
  })

  test('refuses a damaged long form serverID for a procedure selector', async () => {
    const identity = await peerIdentity()
    const serverID = identity.longForm.slice(0, -1)
    expect(() => setup({ serverID, verifyReply: (procedure) => procedure === 'echo' })).toThrow(
      expect.objectContaining({ code: 'EK02', reason: 'INVALID_SERVER_ID' }),
    )
    expect(() => setup({ serverID, verifyReply: false })).not.toThrow()
  })

  test('accepts short forms, long forms and other DID methods as serverID', async () => {
    const identity = await peerIdentity()
    for (const serverID of [
      identity.id,
      identity.longForm,
      randomIdentity().id,
      'did:kokuin:controller',
      'did:example:server',
    ]) {
      expect(() => setup({ serverID })).not.toThrow()
    }
  })

  test.each([
    ['unsigned', 'REPLY_UNSIGNED'],
    ['headerless', 'REPLY_UNSIGNED'],
    ['other signer', 'REPLY_IDENTITY_MISMATCH'],
    ['missing req', 'REPLY_UNBOUND'],
    ['wrong req', 'REPLY_UNBOUND'],
    ['tampered payload', 'REPLY_INVALID_SIGNATURE'],
    ['tampered signature', 'REPLY_INVALID_SIGNATURE'],
    ['unsigned overlapping', 'REPLY_UNSIGNED'],
    ['tampered overlapping', 'REPLY_INVALID_SIGNATURE'],
    ['other overlapping', 'REPLY_IDENTITY_MISMATCH'],
  ] as const)('classifies reply authentication failures: %s', async (kind, reason) => {
    const fixture = setup()
    const call = fixture.client.request('echo')
    const rejected = expect(call).rejects.toMatchObject({ code: 'EK09', reason })
    const message = await fixture.read()
    let reply: unknown = await fixture.signed(message)
    if (kind.startsWith('unsigned') || kind === 'headerless') {
      const payload = {
        typ: 'error' as const,
        rid: call.id,
        code: 'EK10',
        data: { reason: 'REQUEST_ABORTED' },
        msg: 'Impersonated acknowledgement',
        iss: randomIdentity().id,
      }
      reply = kind === 'headerless' ? { payload } : createUnsignedToken({ payload })
    } else if (kind.startsWith('other') || kind === 'tampered overlapping') {
      reply = await randomIdentity().signToken({
        payload: {
          typ: 'result',
          rid: call.id,
          req:
            kind === 'other signer'
              ? 'jti' in message.payload
                ? message.payload.jti
                : undefined
              : 'wrong',
          val: 'forged',
        },
      })
      if (kind === 'tampered overlapping' && typeof reply === 'object' && reply != null)
        Object.assign(reply, { signature: 'A'.repeat(86) })
    } else if (kind.includes('req')) {
      reply = await fixture.signed(message, { req: kind === 'missing req' ? undefined : 'wrong' })
    } else if (kind === 'tampered payload') {
      const signed = await fixture.signed(message)
      signed.payload.val = 'tampered'
      reply = signed
    } else {
      if (typeof reply === 'object' && reply != null)
        Object.assign(reply, { signature: 'A'.repeat(86) })
    }
    await fixture.write(reply)
    await rejected
    expect(fixture.client.verifiedServerID).toBeUndefined()
  })

  test('verifies replies with the configured crypto provider', async () => {
    const verified: Array<number> = []
    const crypto: CryptoProvider = {
      ...nobleCrypto,
      verify: async (item) => {
        verified.push(item.signature.length)
        return await nobleCrypto.verify(item)
      },
    }
    const fixture = setup({ crypto })
    const call = fixture.client.request('echo')
    await fixture.write(structuredClone(await fixture.signed(await fixture.read())))
    await expect(call).resolves.toBe('ok')
    expect(verified).toEqual([64])
  })

  test('rejects a reply the configured crypto provider refuses', async () => {
    const crypto: CryptoProvider = {
      ...nobleCrypto,
      verify: async () => false,
    }
    const fixture = setup({ crypto })
    const call = fixture.client.request('echo')
    const rejected = expect(call).rejects.toMatchObject({
      reason: 'REPLY_INVALID_SIGNATURE',
    })
    await fixture.write(structuredClone(await fixture.signed(await fixture.read())))
    await rejected
  })

  test('reports identity-mismatch metadata', async () => {
    const fixture = setup()
    const other = randomIdentity()
    const call = fixture.client.request('echo')
    const rejected = expect(call).rejects.toMatchObject({
      reason: 'REPLY_IDENTITY_MISMATCH',
      expected: normalizeDID(fixture.signer.id),
      actual: normalizeDID(other.id),
    })
    const request = await fixture.read()
    await fixture.write(
      await other.signToken({
        payload: {
          typ: 'result',
          rid: call.id,
          req: 'jti' in request.payload ? request.payload.jti : undefined,
          val: 'wrong',
        },
      }),
    )
    await rejected
    await expect(call).rejects.toBeInstanceOf(ServerAuthenticationError)
  })

  test.each(['replacement', 'missing'] as const)(
    'rejects a signer that returns a %s challenge before writing',
    async (change) => {
      const identity = randomIdentity()
      const signer: SigningIdentity = {
        ...identity,
        signToken: (params) => {
          return identity.signToken({
            ...params,
            payload: { ...params.payload, jti: change === 'missing' ? undefined : 'fixed' },
          })
        },
      }
      const fixture = setup({ identity: signer })
      const written = defer<void>()
      const originalWrite = fixture.transports.client.write.bind(fixture.transports.client)
      const write = vi
        .spyOn(fixture.transports.client, 'write')
        .mockImplementation(async (message) => {
          await originalWrite(message)
          written.resolve()
        })
      const call = fixture.client.request('echo')
      const rejected = expect(call).rejects.toThrow('Signed request challenge does not match')
      await Promise.race([written.promise, call.catch(() => {})])
      await fixture.write(
        await fixture.signer.signToken({
          payload: {
            typ: 'result',
            rid: call.id,
            req: change === 'missing' ? undefined : 'fixed',
            val: 'bad',
          },
        }),
      )
      await rejected
      expect(write).not.toHaveBeenCalled()
      expect(fixture.client.verifiedServerID).toBeUndefined()
    },
  )

  test('rejects signer challenge reuse before an earlier reply can resolve a reused ID', async () => {
    const identity = randomIdentity()
    let previousJTI: unknown
    const signer: SigningIdentity = {
      ...identity,
      signToken: (params) => {
        const jti = previousJTI ?? params.payload.jti
        previousJTI = jti
        return identity.signToken({ ...params, payload: { ...params.payload, jti } })
      },
    }
    const fixture = setup({ identity: signer })
    const written = defer<void>()
    const originalWrite = fixture.transports.client.write.bind(fixture.transports.client)
    const write = vi
      .spyOn(fixture.transports.client, 'write')
      .mockImplementation(async (message) => {
        await originalWrite(message)
        if (write.mock.calls.length === 2) written.resolve()
      })
    const first = fixture.client.request('echo', { id: 'reused' })
    const previous = await fixture.signed(await fixture.read(), { val: 'first' })
    await fixture.write(previous)
    await expect(first).resolves.toBe('first')
    const second = fixture.client.request('echo', { id: 'reused' })
    const rejected = expect(second).rejects.toThrow('Signed request challenge does not match')
    await Promise.race([written.promise, second.catch(() => {})])
    await fixture.write(previous)
    await rejected
    expect(write).toHaveBeenCalledTimes(1)
  })

  test('rejects a previous signed reply after sequential ID reuse', async () => {
    const fixture = setup()
    const first = fixture.client.request('echo', { id: 'reused' })
    const previous = await fixture.signed(await fixture.read())
    await fixture.write(previous)
    await first
    const second = fixture.client.request('echo', { id: 'reused' })
    const rejected = expect(second).rejects.toMatchObject({ reason: 'REPLY_UNBOUND' })
    const request = await fixture.read()
    expect('jti' in request.payload ? request.payload.jti : undefined).not.toBe(
      previous.payload.req,
    )
    await fixture.write(previous)
    await rejected
  })

  test('resolves simultaneous requests in reverse order', async () => {
    const fixture = setup()
    const first = fixture.client.request('echo')
    const request1 = await fixture.read()
    const second = fixture.client.request('echo')
    const request2 = await fixture.read()
    await fixture.write(await fixture.signed(request2, { val: 'second' }))
    await expect(second).resolves.toBe('second')
    expect(fixture.client.verifiedServerID).toBe(fixture.signer.id)
    await fixture.write(await fixture.signed(request1, { val: 'first' }))
    await expect(first).resolves.toBe('first')
  })

  test('isolates failed authentication from other requests', async () => {
    const fixture = setup()
    const failed = fixture.client.request('echo', { id: 'reusable' })
    const observer = vi.fn()
    const observed = failed.catch(observer)
    await fixture.read()
    const good = fixture.client.request('echo')
    const request = await fixture.read()
    await fixture.write(
      createUnsignedToken({ payload: { typ: 'result', rid: failed.id, val: 'bad' } }),
    )
    await observed
    expect(observer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: 'REPLY_UNSIGNED' }),
    )
    await fixture.write(await fixture.signed(request))
    await expect(good).resolves.toBe('ok')
    expect(fixture.transports.client.signal.aborted).toBe(false)
    const reused = fixture.client.request('echo', { id: 'reusable' })
    await fixture.write(await fixture.signed(await fixture.read()))
    await expect(reused).resolves.toBe('ok')
  })

  test('regression guard: keeps unselected replies on the legacy path', async () => {
    const fixture = setup({ verifyReply: () => false })
    const result = fixture.client.request('echo')
    await fixture.read()
    await fixture.write(
      createUnsignedToken({ payload: { typ: 'result', rid: result.id, val: 'legacy' } }),
    )
    await expect(result).resolves.toBe('legacy')
    const error = fixture.client.request('echo')
    const rejected = expect(error).rejects.toMatchObject({
      reason: 'INVALID_ERROR_REPLY',
      data: { code: 'LEGACY' },
    })
    await fixture.read()
    await fixture.write(
      createUnsignedToken({
        payload: { typ: 'error', rid: error.id, code: 'LEGACY', msg: 'legacy', data: {} },
      }),
    )
    await rejected
    expect(fixture.client.verifiedServerID).toBeUndefined()
  })

  test('preserves valueless results', async () => {
    const fixture = setup()
    const call = fixture.client.request('empty')
    await fixture.write(await fixture.signed(await fixture.read(), { val: undefined }))
    await expect(call).resolves.toBeUndefined()
    expect(fixture.client.verifiedServerID).toBe(fixture.signer.id)
  })
})

describe('verification completion gate', () => {
  test('drops an outcome when the captured controller does not own the reply route', async () => {
    const fixture = setup()
    const first = fixture.client.request('echo', { id: 'first' })
    const firstRequest = await fixture.read()
    const second = fixture.client.request('echo', { id: 'second' })
    const secondRequest = await fixture.read()
    const outcomes: Array<unknown> = []
    void first.catch((error) => outcomes.push(error))
    void second.catch((error) => outcomes.push(error))
    let reads = 0
    const reply = createUnsignedToken({
      payload: {
        typ: 'result' as const,
        get rid() {
          return reads++ === 0 ? 'first' : 'second'
        },
        val: 'untrusted',
      },
    })
    await fixture.write(reply)
    await fixture.write(await fixture.signed(firstRequest, { val: 'first result' }))
    await expect(first).resolves.toBe('first result')
    await fixture.write(await fixture.signed(secondRequest, { val: 'second result' }))
    await expect(second).resolves.toBe('second result')
    expect(outcomes).toEqual([])
  })

  test.each(['abort', 'transport', 'owner', 'settled'] as const)(
    'drops late verification outcomes after %s',
    async (change) => {
      const { completeReplyVerification } = await import('../src/reply-verification.js')
      for (const verified of [true, false]) {
        const pending = defer<ReplyVerificationOutcome>()
        const capturedTransport = {}
        const capturedOwner = {}
        let transport = capturedTransport
        let owner = capturedOwner
        let settled = false
        let aborted = false
        const onVerified = vi.fn()
        const onFailure = vi.fn()
        const completion = completeReplyVerification({
          outcome: pending.promise,
          isCurrent: () => {
            return (
              transport === capturedTransport && owner === capturedOwner && !settled && !aborted
            )
          },
          onVerified,
          onFailure,
        })
        if (change === 'abort') aborted = true
        if (change === 'transport') transport = {}
        if (change === 'owner') owner = {}
        if (change === 'settled') settled = true
        pending.resolve(verificationOutcome(verified))
        await completion
        expect(onVerified).not.toHaveBeenCalled()
        expect(onFailure).not.toHaveBeenCalled()
        const replacementOwner = {}
        owner = replacementOwner
        await completeReplyVerification({
          outcome: Promise.resolve(verificationOutcome(true)),
          isCurrent: () => owner === replacementOwner,
          onVerified: () => {
            settled = true
            owner = {}
          },
          onFailure,
        })
        expect(settled).toBe(true)
        expect(owner).not.toBe(replacementOwner)
        expect(onFailure).not.toHaveBeenCalled()
      }
    },
  )

  test.each([true, false])(
    'allows only the first current verification outcome: first success %s',
    async (verified) => {
      const { completeReplyVerification } = await import('../src/reply-verification.js')
      const first = defer<ReplyVerificationOutcome>()
      const second = defer<ReplyVerificationOutcome>()
      let settled = false
      let registered = true
      let identity: string | undefined
      const onVerified = vi.fn((outcome: VerifiedReply) => {
        identity = outcome.serverID
        settled = true
        registered = false
      })
      const onFailure = vi.fn(() => {
        settled = true
        registered = false
      })
      const callbacks = { isCurrent: () => registered && !settled, onVerified, onFailure }
      const completion1 = completeReplyVerification({ ...callbacks, outcome: first.promise })
      const completion2 = completeReplyVerification({ ...callbacks, outcome: second.promise })
      first.resolve(verificationOutcome(verified))
      await completion1
      registered = true
      const previousIdentity = identity
      second.resolve(verificationOutcome(!verified))
      await completion2
      expect(onVerified).toHaveBeenCalledTimes(verified ? 1 : 0)
      expect(onFailure).toHaveBeenCalledTimes(verified ? 0 : 1)
      expect(identity).toBe(previousIdentity)
      expect(registered).toBe(true)
    },
  )
})

type VerifiedReply = { verified: true; serverID: string; payload: UnknownReplyPayload }
type ReplyVerificationOutcome =
  VerifiedReply | { verified: false; error: ServerAuthenticationError }

function verificationOutcome(verified: boolean): ReplyVerificationOutcome {
  return verified
    ? {
        verified: true,
        serverID: 'did:example:server',
        payload: { typ: 'result', rid: 'request', val: 'ok' },
      }
    : { verified: false, error: new ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' }) }
}

describe('verification transport lifetime', () => {
  test.each(['dispose', 'error'] as const)(
    'clears verified identity on transport replacement: %s',
    async (kind) => {
      const replacement = new DirectTransports<
        AnyServerMessageOf<Protocol>,
        AnyClientMessageOf<Protocol>
      >()
      onTestFinished(() => replacement.dispose())
      const fixture = setup({
        signer: await peerIdentity(),
        handleTransportDisposed: () => replacement.client,
        handleTransportError: () => replacement.client,
      })
      let failRead = false
      const read = fixture.transports.client.read.bind(fixture.transports.client)
      fixture.transports.client.read = async () => {
        const next = await read()
        if (failRead) throw new Error('Read failure')
        return next
      }
      const first = fixture.client.request('echo')
      const initial = await fixture.read()
      await fixture.write(await fixture.signed(initial))
      await first
      expect(initial.payload).not.toHaveProperty('doc')
      const second = fixture.client.request('echo')
      const next = await fixture.read()
      const reply = await fixture.signed(next)
      await fixture.write(reply)
      await second
      expect(reply.payload.iss).toBe(fixture.signer.id)
      expect(next.payload).toHaveProperty('doc', true)
      expect(fixture.client.verifiedServerID).toBe(fixture.signer.id)
      const replaced = fixture.client.events.once('transportReplaced')
      const observed = replaced.then(() => expect(fixture.client.verifiedServerID).toBeUndefined())
      if (kind === 'dispose') await fixture.transports.client.dispose()
      else {
        failRead = true
        await fixture.write(
          createUnsignedToken({ payload: { typ: 'result', rid: 'read-error', val: 'trigger' } }),
        )
      }
      await observed
      const call = fixture.client.request('echo')
      const request = await replacement.server.read()
      if (request.value == null) throw new Error('Missing replacement request')
      expect(request.value.payload).toHaveProperty('doc', true)
      await replacement.server.write(
        (await fixture.signed(request.value)) as AnyServerMessageOf<Protocol>,
      )
      await expect(call).resolves.toBe('ok')
    },
  )

  test.each([
    ['abort', true],
    ['abort', false],
    ['replacement', true],
    ['replacement', false],
  ] as const)('discards real pending verification after %s: valid %s', async (change, valid) => {
    const replacement = new DirectTransports<
      AnyServerMessageOf<Protocol>,
      AnyClientMessageOf<Protocol>
    >()
    onTestFinished(() => replacement.dispose())
    const fixture = setup({
      abortCleanupTimeout: 0,
      handleTransportDisposed: () => replacement.client,
    })
    const call = fixture.client.request('echo', { id: 'reused' })
    const rejected =
      change === 'abort'
        ? expect(call).rejects.toBe('cancel')
        : expect(call).rejects.toMatchObject({ code: 'EK09', reason: 'CONNECTION_LOST' })
    const request = await fixture.read()
    const reply = await fixture.signed(request)
    if (!valid) reply.signature = 'A'.repeat(86)
    let settled = false
    void call.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    const entered = defer<void>()
    const release = defer<void>()
    const completed = defer<void>()
    const verification = await import('../src/reply-verification.js')
    const complete = verification.completeReplyVerification
    const gate = vi
      .spyOn(verification, 'completeReplyVerification')
      .mockImplementationOnce(async (params) => {
        entered.resolve()
        await release.promise
        await complete(params)
        completed.resolve()
      })
    onTestFinished(() => {
      release.resolve()
      gate.mockRestore()
    })
    await fixture.write(reply)
    await entered.promise
    expect(settled).toBe(false)
    if (change === 'abort') call.abort('cancel')
    else {
      const replaced = fixture.client.events.once('transportReplaced')
      await fixture.transports.client.dispose()
      await replaced
    }
    await rejected
    release.resolve()
    await completed.promise
    expect(fixture.client.verifiedServerID).toBeUndefined()
    const current = fixture.client.request('echo', { id: 'reused' })
    if (change === 'replacement') {
      let next = await replacement.server.read()
      while (next.value?.payload.typ === 'abort') next = await replacement.server.read()
      if (next.value == null) throw new Error('Missing replacement request')
      await replacement.server.write(
        (await fixture.signed(next.value)) as AnyServerMessageOf<Protocol>,
      )
    } else {
      let next = await fixture.read()
      while (next.payload.typ === 'abort') next = await fixture.read()
      await fixture.write(await fixture.signed(next))
    }
    await expect(current).resolves.toBe('ok')
  })
})

describe('reply authentication regression guards', () => {
  test('does not let an unsigned abort-message error impersonate an acknowledgement', async () => {
    const fixture = setup()
    const call = fixture.client.request('echo', { id: 'abort-target' })
    const rejected = expect(call).rejects.toMatchObject({ reason: 'REPLY_UNSIGNED' })
    const original = await fixture.read()
    await fixture.write(
      createUnsignedToken({
        payload: {
          typ: 'error',
          rid: call.id,
          code: 'EK10',
          data: { reason: 'REQUEST_ABORTED' },
          msg: 'Unsigned abort-message error',
        },
      }),
    )
    await rejected
    const next = fixture.client.request('echo', { id: 'abort-target' })
    const nextRejected = expect(next).rejects.toMatchObject({ reason: 'REPLY_UNBOUND' })
    await fixture.read()
    await fixture.write(
      await fixture.signed(original, {
        typ: 'error',
        code: 'KB04',
        msg: 'Original signed server error',
        data: { reason: 'ORIGINAL' },
      }),
    )
    await nextRejected
    expect(fixture.client.verifiedServerID).toBeUndefined()
  })
})
