import { EnkakuErrors } from '@enkaku/protocol'
import type { SignedToken } from '@kokuin/token'
import { toB64U } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import {
  checkReplay,
  MemoryReplayCache,
  type ReplayCache,
  type ReplayOptions,
  type ResolvedReplay,
  resolveReplay,
} from '../src/replay.js'

function resolveOrThrow(options: ReplayOptions): ResolvedReplay {
  const resolved = resolveReplay(options, true)
  if (resolved == null) {
    throw new Error('expected resolveReplay to return a resolved config')
  }
  return resolved
}

describe('MemoryReplayCache', () => {
  test('records a fresh key once and rejects a duplicate', () => {
    const cache = new MemoryReplayCache({ now: () => 1_000 })
    expect(cache.checkAndRecord('k1', 10_000)).toBe(true)
    expect(cache.checkAndRecord('k1', 10_000)).toBe(false)
  })

  test('treats an expired entry as fresh again', () => {
    let now = 1_000
    const cache = new MemoryReplayCache({ now: () => now })
    expect(cache.checkAndRecord('k1', 5_000)).toBe(true)
    now = 5_001
    expect(cache.checkAndRecord('k1', 9_000)).toBe(true)
  })

  test('evicts an expired record before one expiring now', () => {
    let now = 1_000
    const cache = new MemoryReplayCache({ maxEntries: 2, now: () => now })
    cache.checkAndRecord('current', 5_000)
    cache.checkAndRecord('expired', 4_999)
    now = 5_000
    cache.checkAndRecord('new', 6_000)
    expect(cache.checkAndRecord('current', 5_000)).toBe(false)
  })

  test('enforces maxEntries by evicting oldest', () => {
    const cache = new MemoryReplayCache({ maxEntries: 2, now: () => 1_000 })
    expect(cache.checkAndRecord('a', 100_000)).toBe(true)
    expect(cache.checkAndRecord('b', 100_000)).toBe(true)
    expect(cache.checkAndRecord('b', 100_000)).toBe(false)
    expect(cache.checkAndRecord('c', 100_000)).toBe(true)
    expect(cache.checkAndRecord('a', 100_000)).toBe(true)
  })
})

function signatureBytes(fill: number): Uint8Array {
  return new Uint8Array(64).fill(fill)
}

function makeMessage(payload: {
  iss?: string
  jti?: string
  exp?: number
  iat?: number
  signature?: string
  data?: string
}): SignedToken {
  return {
    data: payload.data ?? 'x',
    header: {} as SignedToken['header'],
    payload: {
      iss: payload.iss ?? 'did:key:alice',
      jti: payload.jti,
      exp: payload.exp,
      iat: payload.iat,
    } as SignedToken['payload'],
    signature: payload.signature ?? toB64U(signatureBytes(0)),
  }
}

describe('resolveReplay', () => {
  test('returns null when auth is not required', () => {
    expect(resolveReplay(undefined, false)).toBeNull()
  })

  test('returns null when explicitly disabled', () => {
    expect(resolveReplay({ enabled: false }, true)).toBeNull()
  })

  test('fills defaults when enabled', () => {
    const resolved = resolveReplay(undefined, true)
    expect(resolved).not.toBeNull()
    expect(resolved?.maxAge).toBe(60_000)
    expect(resolved?.maxLifetime).toBe(300_000)
    expect(resolved?.rejectStale).toBe(true)
    expect(resolved?.cache).toBeDefined()
  })

  test('rejects a maxLifetime shorter than maxAge', () => {
    expect(() => resolveReplay({ maxAge: 90_000, maxLifetime: 60_000 }, true)).toThrow(
      'maxLifetime must be greater than or equal to maxAge',
    )
  })
})

describe('checkReplay', () => {
  const base = { now: () => 1_000_000, exp: 1_200 }

  test('a request is still a replay at the instant its record expires', async () => {
    let now = 100_000
    const resolved = resolveOrThrow({ now: () => now, maxAge: 10_000, leeway: 5_000 })
    const message = makeMessage({ jti: 'j1', iat: 100 })
    expect(await checkReplay(message, resolved)).toEqual({ ok: true })
    now = 115_000
    expect(await checkReplay(message, resolved)).toEqual({ ok: false, reason: 'replay_detected' })
    now = 115_001
    expect(await checkReplay(message, resolved)).toEqual({ ok: false, reason: 'replay_stale' })
  })

  test('accepts a fresh message and rejects its replay', async () => {
    const resolved = resolveOrThrow({ now: base.now })
    const message = makeMessage({ jti: 'j1', exp: base.exp })
    expect(await checkReplay(message, resolved)).toEqual({ ok: true })
    expect(await checkReplay(message, resolved)).toEqual({
      ok: false,
      reason: 'replay_detected',
    })
  })

  test('accepts distinct signed inputs when jti is absent', async () => {
    const resolved = resolveOrThrow({ now: base.now })
    const a = makeMessage({ exp: base.exp, signature: toB64U(signatureBytes(1)) })
    const b = makeMessage({ exp: base.exp, data: 'y', signature: toB64U(signatureBytes(2)) })
    expect(await checkReplay(a, resolved)).toEqual({ ok: true })
    expect(await checkReplay(a, resolved)).toEqual({ ok: false, reason: 'replay_detected' })
    expect(await checkReplay(b, resolved)).toEqual({ ok: true })
  })

  test('refuses the same message without jti when its signature differs', async () => {
    const resolved = resolveOrThrow({ now: base.now })
    const first = makeMessage({ exp: base.exp, signature: toB64U(signatureBytes(3)) })
    const second = makeMessage({ exp: base.exp, signature: toB64U(signatureBytes(4)) })
    expect(first.data).toBe(second.data)
    expect(first.signature).not.toBe(second.signature)
    expect(await checkReplay(first, resolved)).toEqual({ ok: true })
    expect(await checkReplay(second, resolved)).toEqual({ ok: false, reason: 'replay_detected' })
  })

  test('records the SHA-256 multihash of the signed input under the issuer', async () => {
    const checkAndRecord = vi.fn(() => true)
    const resolved = resolveOrThrow({ now: base.now, cache: { checkAndRecord } })
    expect(await checkReplay(makeMessage({ exp: base.exp }), resolved)).toEqual({ ok: true })
    expect(checkAndRecord).toHaveBeenCalledWith(
      'did:key:alice:zQmRQ353oFNqt8zfZ9X1HgRUszwv9RkEEwmMZZkbkYEsybn',
      1_205_000,
    )
  })

  test('a jti matching a digest only refuses messages from the same issuer', async () => {
    const resolved = resolveOrThrow({ now: base.now })
    const digest = 'zQmRQ353oFNqt8zfZ9X1HgRUszwv9RkEEwmMZZkbkYEsybn'
    expect(await checkReplay(makeMessage({ exp: base.exp }), resolved)).toEqual({ ok: true })
    expect(
      await checkReplay(makeMessage({ exp: base.exp, data: 'y', jti: digest }), resolved),
    ).toEqual({ ok: false, reason: 'replay_detected' })
    expect(
      await checkReplay(
        makeMessage({ iss: 'did:key:bob', exp: base.exp, data: 'y', jti: digest }),
        resolved,
      ),
    ).toEqual({ ok: true })
  })

  test('rejects a message whose exp is in the past', async () => {
    const resolved = resolveOrThrow({ now: () => 5_000_000 })
    const message = makeMessage({ jti: 'j2', exp: 2_000 })
    expect(await checkReplay(message, resolved)).toEqual({
      ok: false,
      reason: 'replay_stale',
    })
  })

  test('rejects a message older than maxAge when it has no exp', async () => {
    const resolved = resolveOrThrow({ now: () => 1_000_000, maxAge: 60_000 })
    const message = makeMessage({ jti: 'j3', iat: 900 })
    expect(await checkReplay(message, resolved)).toEqual({
      ok: false,
      reason: 'replay_stale',
    })
  })

  test('rejects a message without exp or iat before recording it', async () => {
    const checkAndRecord = vi.fn(() => true)
    const cache: ReplayCache = { checkAndRecord }
    const resolved = resolveOrThrow({ now: base.now, cache })
    const message = makeMessage({ jti: 'unbounded' })

    expect(await checkReplay(message, resolved)).toEqual({ ok: false, reason: 'replay_unbounded' })
    expect(checkAndRecord).not.toHaveBeenCalled()
  })

  test('rejects a far-future exp before recording it', async () => {
    const checkAndRecord = vi.fn(() => true)
    const resolved = resolveOrThrow({ now: base.now, cache: { checkAndRecord } })
    const message = makeMessage({ jti: 'far-exp', iat: 1_000, exp: 1_400 })

    expect(await checkReplay(message, resolved)).toEqual({ ok: false, reason: 'replay_unbounded' })
    expect(checkAndRecord).not.toHaveBeenCalled()
  })

  test('accepts exp within maxLifetime', async () => {
    const resolved = resolveOrThrow({ now: base.now })
    expect(await checkReplay(makeMessage({ jti: 'near-exp', exp: 1_300 }), resolved)).toEqual({
      ok: true,
    })
  })

  test('rejects a future iat without exp beyond maxLifetime', async () => {
    const resolved = resolveOrThrow({ now: base.now })
    expect(await checkReplay(makeMessage({ jti: 'future-iat', iat: 1_300 }), resolved)).toEqual({
      ok: false,
      reason: 'replay_unbounded',
    })
  })

  test('rejects a future iat with a short exp-to-iat interval far from now', async () => {
    const resolved = resolveOrThrow({ now: base.now })
    const message = makeMessage({ jti: 'future-iat-exp', iat: 1_400, exp: 1_410 })
    expect(await checkReplay(message, resolved)).toEqual({
      ok: false,
      reason: 'replay_unbounded',
    })
  })

  test('accepts a far-future exp when maxLifetime is Infinity', async () => {
    const resolved = resolveOrThrow({ now: base.now, maxLifetime: Number.POSITIVE_INFINITY })
    expect(await checkReplay(makeMessage({ jti: 'infinite-cap', exp: 2_000 }), resolved)).toEqual({
      ok: true,
    })
  })

  test('accepts a far-future exp when rejectStale is false', async () => {
    const resolved = resolveOrThrow({ now: base.now, rejectStale: false })
    expect(await checkReplay(makeMessage({ jti: 'no-stale', exp: 2_000 }), resolved)).toEqual({
      ok: true,
    })
  })

  test('deduplicates a message without exp or iat when rejectStale is false', async () => {
    const checkAndRecord = vi.fn(() => true)
    const cache: ReplayCache = { checkAndRecord }
    const resolved = resolveOrThrow({ now: base.now, cache, rejectStale: false })
    const message = makeMessage({ jti: 'unbounded' })

    expect(await checkReplay(message, resolved)).toEqual({ ok: true })
    expect(checkAndRecord).toHaveBeenCalledWith('did:key:alice:unbounded', 1_065_000)
    checkAndRecord.mockReturnValue(false)
    expect(await checkReplay(message, resolved)).toEqual({ ok: false, reason: 'replay_detected' })
  })

  test('accepts a stale message when rejectStale is false', async () => {
    const resolved = resolveOrThrow({ now: () => 1_000_000, rejectStale: false })
    const message = makeMessage({ jti: 'j4', iat: 900 })
    expect(await checkReplay(message, resolved)).toEqual({ ok: true })
  })

  test('accepts again once the cache entry has expired', async () => {
    let now = 1_000_000
    const resolved = resolveOrThrow({ now: () => now })
    const message = makeMessage({ jti: 'j5', exp: 1_200 })
    expect(await checkReplay(message, resolved)).toEqual({ ok: true })
    now = 1_300_000
    const resolvedNoStale = resolveOrThrow({
      now: () => now,
      rejectStale: false,
      cache: resolved.cache,
    })
    expect(await checkReplay(message, resolvedNoStale)).toEqual({ ok: true })
  })

  test('REPLAY_DETECTED error code is EK09', () => {
    expect(EnkakuErrors.create('REPLAY_DETECTED')).toMatchObject({
      code: 'EK09',
      data: { reason: 'REPLAY_DETECTED' },
    })
  })
})

describe('clock-skew leeway', () => {
  function signed(payload: Record<string, unknown>): SignedToken {
    return { payload: { iss: 'did:key:zTest', ...payload }, signature: 'sig' } as SignedToken
  }

  test('iat within maxAge + leeway passes', async () => {
    const now = 100_000
    const resolved = resolveOrThrow({ maxAge: 10_000, leeway: 5_000, now: () => now })
    const result = await checkReplay(signed({ jti: 'a', iat: (now - 12_000) / 1000 }), resolved)
    expect(result).toEqual({ ok: true })
  })

  test('iat beyond maxAge + leeway is stale', async () => {
    const now = 100_000
    const resolved = resolveOrThrow({ maxAge: 10_000, leeway: 5_000, now: () => now })
    const result = await checkReplay(signed({ jti: 'b', iat: (now - 16_000) / 1000 }), resolved)
    expect(result).toEqual({ ok: false, reason: 'replay_stale' })
  })

  test('exp within leeway passes', async () => {
    const now = 100_000
    const resolved = resolveOrThrow({ leeway: 5_000, now: () => now })
    const result = await checkReplay(signed({ jti: 'c', exp: (now - 3_000) / 1000 }), resolved)
    expect(result).toEqual({ ok: true })
  })

  test('recorded entry lives through the leeway tail (no replay slip)', async () => {
    let now = 100_000
    const cache = new MemoryReplayCache({ now: () => now })
    const resolved = resolveOrThrow({ maxAge: 10_000, leeway: 5_000, cache, now: () => now })
    const msg = signed({ jti: 'd', iat: now / 1000 })
    expect(await checkReplay(msg, resolved)).toEqual({ ok: true })
    now = 100_000 + 12_000
    expect(await checkReplay(msg, resolved)).toEqual({ ok: false, reason: 'replay_detected' })
  })

  test('distinct jti on byte-identical intent both pass (regression for #1)', async () => {
    const resolved = resolveOrThrow({ now: () => 100_000 })
    const a = signed({ jti: 'unique-1', iat: 100 })
    const b = signed({ jti: 'unique-2', iat: 100 })
    expect(await checkReplay(a, resolved)).toEqual({ ok: true })
    expect(await checkReplay(b, resolved)).toEqual({ ok: true })
  })
})
