import { encodeMultibase, multihashSHA256, normalizeDID, type SignedToken } from '@kokuin/token'

export type ReplayCache = {
  checkAndRecord(key: string, expiresAt: number): boolean | Promise<boolean>
}

export type MemoryReplayCacheParams = {
  maxEntries?: number
  now?: () => number
}

const DEFAULT_MAX_ENTRIES = 10_000

export class MemoryReplayCache implements ReplayCache {
  #entries = new Map<string, number>()
  #maxEntries: number
  #now: () => number

  constructor(params: MemoryReplayCacheParams = {}) {
    this.#maxEntries = params.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.#now = params.now ?? Date.now
  }

  checkAndRecord(key: string, expiresAt: number): boolean {
    const now = this.#now()
    const existing = this.#entries.get(key)
    if (existing != null && existing >= now) {
      return false
    }
    this.#entries.delete(key)
    this.#entries.set(key, expiresAt)
    this.#evict(now)
    return true
  }

  #evict(now: number): void {
    if (this.#entries.size <= this.#maxEntries) return
    for (const [key, exp] of this.#entries) {
      if (exp < now) this.#entries.delete(key)
      if (this.#entries.size <= this.#maxEntries) return
    }
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value as string
      this.#entries.delete(oldest)
    }
  }
}

export type ReplayOptions = {
  enabled?: boolean
  cache?: ReplayCache
  maxAge?: number
  maxLifetime?: number
  leeway?: number
  rejectStale?: boolean
  maxEntries?: number
  now?: () => number
}

export type ResolvedReplay = {
  cache: ReplayCache
  maxAge: number
  maxLifetime: number
  leeway: number
  rejectStale: boolean
  now: () => number
}

const DEFAULT_MAX_AGE = 60_000
const DEFAULT_MAX_LIFETIME = 300_000
const DEFAULT_LEEWAY = 5_000

export function resolveReplay(
  options: ReplayOptions | undefined,
  requireAuth: boolean,
): ResolvedReplay | null {
  if (!requireAuth) return null
  if (options?.enabled === false) return null
  const now = options?.now ?? Date.now
  const maxAge = options?.maxAge ?? DEFAULT_MAX_AGE
  const maxLifetime = options?.maxLifetime ?? DEFAULT_MAX_LIFETIME
  if (maxLifetime < maxAge) {
    throw new Error('maxLifetime must be greater than or equal to maxAge')
  }
  return {
    cache: options?.cache ?? new MemoryReplayCache({ maxEntries: options?.maxEntries, now }),
    maxAge,
    maxLifetime,
    leeway: options?.leeway ?? DEFAULT_LEEWAY,
    rejectStale: options?.rejectStale ?? true,
    now,
  }
}

export type ReplayCheckResult =
  | { ok: true }
  | { ok: false; reason: 'replay_detected' | 'replay_stale' | 'replay_unbounded' }

export async function checkReplay(
  message: SignedToken,
  resolved: ResolvedReplay,
): Promise<ReplayCheckResult> {
  const payload = message.payload as {
    iss: string
    jti?: string
    exp?: number
    iat?: number
  }
  const now = resolved.now()
  const expMs = payload.exp != null ? payload.exp * 1000 : undefined
  const iatMs = payload.iat != null ? payload.iat * 1000 : undefined
  const validUntil = expMs ?? (iatMs ?? now) + resolved.maxAge

  if (resolved.rejectStale) {
    if (expMs == null && iatMs == null) {
      return { ok: false, reason: 'replay_unbounded' }
    }
    if (expMs != null) {
      if (now > expMs + resolved.leeway) return { ok: false, reason: 'replay_stale' }
    } else if (iatMs != null && now > iatMs + resolved.maxAge + resolved.leeway) {
      return { ok: false, reason: 'replay_stale' }
    }
    if (validUntil - now > resolved.maxLifetime + resolved.leeway) {
      return { ok: false, reason: 'replay_unbounded' }
    }
  }

  const expiresAt = validUntil + resolved.leeway
  const identifier =
    payload.jti ?? encodeMultibase(multihashSHA256(new TextEncoder().encode(message.data)))
  const key = `${normalizeDID(payload.iss)}:${identifier}`
  const fresh = await resolved.cache.checkAndRecord(key, expiresAt)
  return fresh ? { ok: true } : { ok: false, reason: 'replay_detected' }
}
