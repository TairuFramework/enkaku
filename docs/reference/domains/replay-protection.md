# Replay Protection — Detailed Reference

## Overview

Replay protection stops an attacker (or a buggy client) from re-sending a
previously-accepted, signed message and having the server act on it a second
time. Signature verification alone does not prevent this: a captured message is
byte-for-byte valid, so it verifies every time it is replayed. Enkaku's server
records each message it processes. It rejects duplicates with `EK09` and reason `REPLAY_DETECTED`.

The feature lives entirely in the server (`@enkaku/server`). It is:
- **On by default** whenever the server authenticates messages (an `identity` is
  configured — see [When it is active](#when-it-is-active)).
- **Server-wide**: a single cache is shared across every transport/connection
  attached to one `Server` instance, so a message replayed on a different
  connection is still caught.
- **Pluggable**: the built-in cache is in-memory and process-local; supply your
  own [`ReplayCache`](#the-replaycache-interface) to persist or share dedup state
  across instances.

## Threat model

| Protects against                                                                                                                                                      | Does **not** protect against                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Re-submitting a captured signed `event`, channel `send`, or channel `abort` to trigger the action again                                                               | Confidentiality of message contents (use encryption)                                                                                                                                |
| The same message replayed across different connections to one server                                                                                                  | Replays across separate `Server` instances **unless** a shared/persistent `cache` is supplied                                                                                       |
| Stale messages resurfacing after their `exp`/`maxAge` window, messages with neither claim, or messages whose validity end is too far ahead (when `rejectStale` is on) | A message replayed after its entry is evicted from a bounded in-memory cache while it remains within the allowed lifetime (see [Security considerations](#security-considerations)) |

Replay protection assumes the message has **already passed signature
verification** by the time it is checked. The server guarantees this ordering; a
custom cache never sees unverified input.

## When it is active

The server authenticates messages — and therefore runs replay protection — when
it is constructed with an `identity` (which fixes its `serverID`). A server
created without an identity must explicitly opt out of authentication
(`requireAuth: false`), and in that mode replay protection is off because there
are no verified signatures to key on.

```ts
// Authenticated server -> replay protection ON by default.
const server = serve({ handlers, identity, accessRules, transport })

// Unauthenticated server -> no verification, replay protection is a no-op.
const open = serve({ handlers, requireAuth: false, transport })
```

The server checks signed `request`, `stream`, `channel`, `event`, `send` and `abort` messages.
The server checks replays before looking up the controller. Even after the channel closes, the server reports a replayed `send` or `abort` locally as `EK09 REPLAY_DETECTED` without replying.

## How it works

For each verified message the server computes a **dedup key** and asks the cache
whether it has been seen:

```
key = normalizeDID(payload.iss) + ":" + (payload.jti ?? encodeMultibase(multihashSHA256(new TextEncoder().encode(message.data))))
```

- The key is **namespaced by issuer** (`iss`), so two different issuers can reuse
  the same `jti` value without colliding.
- Without a `jti`, the server uses a hash of `message.data`.

Each recorded entry has an **expiry** after which it may be dropped:

```
expiresAt = exp + leeway                      // if the token has an `exp` claim
          = (iat ?? now) + maxAge + leeway    // otherwise
```

Token verification rejects tokens past `exp` without any clock tolerance.
Replay `leeway` applies only after verification.
With `rejectStale` enabled by default, the server checks the signed time before recording the message.

- If neither `exp` nor `iat` is present, it is rejected as `replay_unbounded`.
- A custom replay clock can report `now > exp + leeway` after verification. The server then reports `replay_stale`.
- Without `exp`, the server reports `replay_stale` when `now > iat + maxAge + leeway`.
- If the validity end (`exp`, or `iat + maxAge` without `exp`) is more than
  `maxLifetime + leeway` ahead of **now**, it is rejected as `replay_unbounded`.
  Without `exp`, this check catches an `iat` too far ahead.

`replay_unbounded` means there is no signed time bound, or the bound lies further
ahead than `maxLifetime + leeway`. The server rejects both cases before writing to the cache.
With `rejectStale: false`, neither staleness nor `maxLifetime` is checked. Messages
without either claim are accepted on first sight and deduplicated until
`now + maxAge + leeway`.

### Units

Token `exp`, `iat` (and `nbf`) claims are **epoch seconds**, per the JWT/token
convention. Everything internal to replay protection — `maxAge`, `expiresAt`, the
injected `now()` clock, and the value handed to `ReplayCache.checkAndRecord` — is
**milliseconds**. The seconds→milliseconds conversion happens once, internally,
when a message is checked. `maxLifetime` and `leeway` are also milliseconds.
Keep this in mind when writing a custom cache or a custom `now`.

## Configuration

Pass a `replay?: ReplayOptions` object to `serve()` / `new Server()`:

```ts
type ReplayOptions = {
  enabled?: boolean // default true when the server authenticates
  cache?: ReplayCache // default: a new in-process MemoryReplayCache
  maxAge?: number // default 60_000 (ms) — window for messages without `exp`
  maxLifetime?: number // default 300_000 (ms) — maximum remaining validity
  leeway?: number // default 5_000 (ms) — clock-skew tolerance
  rejectStale?: boolean // default true — reject stale or unbounded messages
  maxEntries?: number // default 10_000 — cap for the built-in cache
  now?: () => number // default Date.now — injectable clock (ms), mainly for tests
}
```

| Option        | Default                     | Purpose                                                                                                                                                                           |
| ------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`     | `true` (when authenticated) | Set to `false` to disable replay protection entirely.                                                                                                                             |
| `cache`       | new `MemoryReplayCache`     | Plug in a persistent/shared backend (e.g. Redis). When supplied, `maxEntries` and the internal `now` are **not** passed to it — the cache owns its own storage and clock.         |
| `maxAge`      | `60_000` ms                 | Dedup/staleness window for messages that carry no `exp`.                                                                                                                          |
| `maxLifetime` | `300_000` ms (5 minutes)    | Maximum time from now to `exp`, or `iat + maxAge` without `exp`, plus `leeway` tolerance. `Infinity` disables this cap. Must be at least `maxAge`; otherwise server setup throws. |
| `leeway`      | `5_000` ms                  | Tolerance for clock skew in stale and lifetime checks; extends cache entry expiry.                                                                                                |
| `rejectStale` | `true`                      | Reject stale messages and messages with no time bound or a bound beyond `maxLifetime` before the cache is consulted. `false` disables both time checks but keeps deduplication.   |
| `maxEntries`  | `10_000`                    | Bounds memory for the built-in `MemoryReplayCache`. Ignored when a custom `cache` is supplied.                                                                                    |
| `now`         | `Date.now`                  | Injectable millisecond clock; primarily for deterministic tests.                                                                                                                  |

### Examples

```ts
// Disable replay protection.
serve({ handlers, identity, accessRules, transport, replay: { enabled: false } })

// Widen the fallback window for clients that omit `exp` and clock-skew tolerance.
serve({ handlers, identity, accessRules, transport, replay: { maxAge: 5 * 60_000 } })

// Allow a longer signed validity window (or use Infinity to disable the cap).
serve({ handlers, identity, accessRules, transport, replay: { maxLifetime: 10 * 60_000 } })

// Accept stale or unbounded messages (dedup only, no time-bound rejection).
serve({ handlers, identity, accessRules, transport, replay: { rejectStale: false } })

// Share dedup state across instances behind a load balancer.
serve({ handlers, identity, accessRules, transport, replay: { cache: myRedisCache } })
```

## The `ReplayCache` interface

```ts
type ReplayCache = {
  /**
   * Atomically check whether `key` was already recorded, and record it.
   * Returns `true` if fresh (first sight), `false` if a replay.
   * `expiresAt` is the epoch-millisecond time after which the entry may be evicted.
   */
  checkAndRecord(key: string, expiresAt: number): boolean | Promise<boolean>
}
```

The contract is a single atomic check-and-record. Returning `false` causes the
server to reject the duplicate with `EK09 REPLAY_DETECTED`. The method may be synchronous or return
a `Promise` — the server always `await`s it.

**Atomicity matters.** Two identical messages can arrive close together; if the
"check" and the "record" are not atomic, both can observe "not seen" and pass.
The built-in `MemoryReplayCache` is safe because it performs the check and the
`Map` write with no `await` in between (JavaScript runs it to completion on one
turn of the event loop). A custom async cache (e.g. Redis) must provide the same
guarantee — for Redis, `SET key value NX PX <ttl-ms>` returns whether the key was
newly set, giving you an atomic first-writer-wins primitive:

```ts
// Sketch — a Redis-backed ReplayCache.
const cache: ReplayCache = {
  async checkAndRecord(key, expiresAt) {
    const ttl = Math.max(0, expiresAt - Date.now())
    const set = await redis.set(`replay:${key}`, '1', 'PX', ttl, 'NX')
    return set === 'OK' // OK => newly set (fresh); null => already present (replay)
  },
}
```

## `MemoryReplayCache`

The built-in default. Process-local, bounded, no persistence.

```ts
new MemoryReplayCache({ maxEntries = 10_000, now = Date.now })
```

- Stores `key → expiresAt` (epoch ms) in insertion order.
- A key whose stored `expiresAt` is still in the future is treated as a replay.
- **Eviction** (when over `maxEntries`): first drop entries whose `expiresAt` has
  already passed; if still over the cap, evict oldest-inserted entries (FIFO).

### Memory vs. replay trade-off

`maxEntries` bounds memory at the cost of a replay window: a flood of distinct
fresh keys can evict an older, not-yet-expired entry, after which that message
could be replayed successfully. Size `maxEntries` comfortably above your expected
in-flight message volume, or supply a persistent `cache` if that trade-off is
unacceptable for your threat model.

## Error handling & observability

The server emits `handlerError` in the `auth` category for each replay check failure.
Calls with a request ID also receive an error reply. Events receive no reply.

| Replay check | Code and reason | Meaning |
| --- | --- | --- |
| `replay_detected` | `EK09 REPLAY_DETECTED` | The cache recognised a duplicate. The first copy may have run. |
| `replay_stale` | `EK02 INVALID_MESSAGE_TIME` | With the default clock, the message has an old `iat` and no `exp`. |
| `replay_unbounded` | `EK02 INVALID_MESSAGE_TIME` | The signed time bound is missing or too far ahead. |

`EK02` means the server refused the message. Do not repeat it unchanged.
With authentication enabled, the server reports a refused `send` or `abort` locally and sends no reply if the message fails the signature, expiry, replay or owner check.
An error reply to a refused `send` fails the channel for the client. The handler may already have processed earlier messages.

Replay checks report `EK02 INVALID_MESSAGE_TIME` when the signed time is missing, too old or too far ahead.
After verifying the signature, the server reports `EK03 TOKEN_EXPIRED` if the message token is past its `exp`.
When a reply is allowed, the server sends it unsigned even when `signReply` is enabled.
An invalid signature or an expired capability still gives `EK04 ACCESS_DENIED`.
After an HTTP peer reset, the transport can resend the same signed request.
If the replay cache recognises the duplicate, the server refuses it with `EK09 REPLAY_DETECTED`.
With `verifyReply`, an unsigned server error gives `EK09 REPLY_UNSIGNED`. A failed HTTP status or a 204 for a request gives `EK09 HTTP_OUTCOME_UNKNOWN` with the status in `data.status`.
For `EK09`, check the outcome before retrying.

```ts
import { EnkakuErrors } from '@enkaku/protocol'

server.events.on('handlerError', ({ error }) => {
  if (EnkakuErrors.is(error, 'REPLAY_DETECTED')) {
    recordReplay()
  }
})
```

On the request processing path, the rejection sets the span's auth attributes
(`AUTH_REASON` = `replay_detected` | `replay_stale` | `replay_unbounded`, `AUTH_ALLOWED` = `false`)
and records the error. Channel `send` and `abort` rejections use the same codes
and emit `handlerError`, without a request processing span.

## Security considerations

- **Verification ordering.** Replay checks run only after signature verification.
  For `send`/`abort` the check was deliberately moved ahead of the
  controller-existence lookup, which also means an unsigned/invalid `send`/`abort`
  to an unknown channel now returns the same `ACCESS_DENIED` whether or not the
  channel exists — i.e. it does **not** leak channel existence.
- **Messages without `exp` or `iat`.** With `rejectStale` on, the server refuses
  these messages as `replay_unbounded` (`EK02 INVALID_MESSAGE_TIME`) before writing to the cache.
  Set `rejectStale: false` to allow them with deduplication only. Their cache
  lifetime is `now + maxAge + leeway`, so they can be accepted again after expiry
  or eviction.
- **Long-lived and future-dated tokens.** A signed `exp` beyond the remaining
  `maxLifetime` is refused, even if `iat` is close to `exp`. Without `exp`, a
  future `iat` is refused when `iat + maxAge` lies too far ahead. A persistent
  cache can preserve replay keys across restarts, but it does not bypass this
  server policy; configure a larger `maxLifetime` or `Infinity` when longer
  token validity is intentional. With `rejectStale: false`, the cap is disabled,
  so a persistent cache must retain keys through each token's accepted lifetime
  to prevent replays after restart.
- **Client claim overrides.** The client's `createToken` spreads the caller's
  payload after generating `jti` and `iat`. Callers can override either claim,
  including `iat: undefined`. A message with no resulting `iat` is refused by a
  default server unless it carries an `exp` within `maxLifetime`.
- **Flood eviction.** See [Memory vs. replay trade-off](#memory-vs-replay-trade-off):
  a bounded in-memory cache can be pressured into evicting a live entry.
- **Custom-cache clock.** The server's `now` (used for staleness) is not injected
  into a custom `cache`; keep the two clocks consistent, and prefer a TTL derived
  from the `expiresAt` argument rather than an independent clock.
- **Cross-instance replays.** The default cache is per-process. Behind a load
  balancer, a message replayed against a _different_ instance is not caught unless
  you supply a shared/persistent `cache`.

## API quick reference

```ts
// from @enkaku/server
export class MemoryReplayCache {
  constructor(params?: { maxEntries?: number; now?: () => number })
  checkAndRecord(key: string, expiresAt: number): boolean
}

export type ReplayCache = {
  checkAndRecord(key: string, expiresAt: number): boolean | Promise<boolean>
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

// Server option
serve({ /* ... */ replay?: ReplayOptions })
```

## Related capabilities

- [Securing Endpoints](../use-cases/securing-endpoints.md) — token-based
  authentication and access control (the layer replay protection builds on).
- [Core RPC](core-rpc.md) — procedure types (`event`, `send`, `abort`) and
  server message handling.
