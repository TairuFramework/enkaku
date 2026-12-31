# @enkaku/socket

## 0.24.1

### Patch Changes

- Move to `@sozai/otel` 0.5, where `withSpan` takes one parameters object, and to the Kokuin packages that use it.

## 0.24.0

### Minor Changes

- Report errors with shared categories and exact reasons. Clients and servers must upgrade together.

  Report `EK03 TOKEN_EXPIRED` when the caller's signed message token has expired.
  Keep `EK04 ACCESS_DENIED` for expired capabilities and invalid signatures.
  Use Kokuin reasons to recognise failed delegations.

  Kokuin's `TOKEN_VERIFY` span no longer records an error for an expired message token. Enkaku's own span still does.

  With `verifyReply`, failed HTTP responses and a 204 for a request now give `RequestError` (`EK09 HTTP_OUTCOME_UNKNOWN`) with the status in `data.status`.

### Patch Changes

- Updated dependencies:
  - @enkaku/transport@0.24.0

## 0.23.5

### Patch Changes

- Carry signed RPC messages as compact Kokuin tokens at all external transport boundaries, preserving exact signed bytes without duplicating the payload. Restore token objects before dispatch and retain unsigned message encoding. This wire format requires a coordinated peer upgrade.

  At external boundaries, strings matching exactly three nonempty base64url segments (`x.y.z`) are reserved for compact signed tokens, including on generic transports. Other strings and unsigned objects are unchanged. Malformed compact input is rejected and reported by the receiving transport.

  Writers validate supplied signing bytes against the current header and payload. Mutating either after signing makes the writer throw; JSON-line pipelines report the write failure and may close the connection. Sign a new token after changing its contents.

  Custom JSON-line decoders accept text only (`FromJSONLinesOptions.decode`); no direct object decoder exists in that API. Compact input therefore requires re-stringifying the restored token for a custom decoder. The default path avoids this round trip. Preload bridges forward wire values unchanged; main and renderer transports own encoding and decoding.

## 0.23.4

### Patch Changes

- Drain incoming replies after half-closing a socket until the peer closes or the shutdown grace deadline expires.
  Report peer EOF promptly and treat EPIPE or ECONNRESET during shutdown as readable completion, while preserving active-connection errors.
  Stop decoding when local shutdown begins so abandoned partial JSON frames do not trigger invalid-JSON handlers or warnings.

## 0.23.3

## 0.23.2

## 0.23.1

## 0.23.0

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.23.0
  - @enkaku/transport@0.23.0

## 0.22.5

## 0.22.4

## 0.22.3

## 0.22.2

## 0.22.0

### Minor Changes

- **Breaking:** raise the `@kokuin/token` floor to `^0.6.0` and `@kokuin/capability` to `^0.5.0`. No API these packages call changed, but `VerifyTokenHook` and the `methods` registry are kokuin types, so consumers sharing them must upgrade in step. Capability chains now accept grants from `did:kokuin:` management members (`mbr` claim); verifying those needs a `methods` registry whose controller resolver implements `resolveMember` — build it with a fresh `resolver.frozen()` per verification. A non-subject chain root without `mbr` now fails with `issuer should be subject`.

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.22.0
  - @enkaku/transport@0.22.0

## 0.21.6

## 0.21.5

## 0.21.3

## 0.21.0

### Patch Changes

- **Behaviour change for bare `createTransportStream` consumers:** the socket is destroyed when the writable reaches any terminal state, instead of being half-closed with `end()` and `unref()`. Closing the `writable` used to leave the `readable` side alive to drain the peer's remaining responses; the read side now ends with it. If you relied on the half-close, keep the `writable` open until you are done reading.

  Neither `end()` nor `unref()` closes a socket — the read side stayed open and the peer kept seeing a live connection. `SocketTransport` was unaffected (its `disposed` hook already destroyed the socket), but a bare `createTransportStream` with no `Transport` on top has no `disposed` event to hook, so it had no release path at all and leaked the socket until process exit.

  Release now happens on every exit from the writable sink: clean close (after the flush), explicit `writer.abort()`, and a rejected write — which errors the stream, runs neither the `close` nor the `abort` callback, and is the path a stalled peer takes. The flush still precedes the destroy, so a clean close does not truncate.

- Updated dependencies:
  - @enkaku/otel@0.21.0
  - @enkaku/transport@0.21.0

## 0.19.0

### Minor Changes

- 2b7949c: Client and transport lifecycle hardening.

  Fixes:
  - The client read loop no longer dies on a malformed server message. `#controllers` and `#spans` are null-prototype maps, so a message with `rid: "__proto__"` cannot resolve to `Object.prototype`, and message dispatch is guarded so no throw can kill the loop.
  - A graceful remote close now disposes the transport, so in-flight requests are aborted and `handleTransportDisposed` runs instead of every request hanging forever.
  - The socket transport keeps a permanent `'error'` listener, so a write on a destroyed socket rejects rather than escalating to an uncaught exception.
  - `http-serve` refreshes a session's `lastAccess` on outbound SSE writes, so a passive stream consumer is no longer cut off at `sessionTimeoutMs`.
  - `http-serve` rejects a duplicate in-flight request ID with `409` instead of overwriting the first caller's entry.
  - An HTTP client that disconnects now aborts its server handler, via the new `requestAborted` transport event.
  - In `requireAuth` mode, a channel `send` arriving immediately behind its channel open is no longer dropped.
  - Over `@enkaku/http-fetch`, a channel `send` issued right after `createChannel()` no longer overtakes the channel open on the wire.
  - Replacing a client transport no longer lets the read loop of the replaced transport dispose its replacement when the old readable ends.
  - `Server.dispose()` waits for in-flight access checks, so an authenticated request can no longer start its handler — with a signal nothing can abort — after `dispose()` resolved.

  New options:
  - `@enkaku/socket`: `highWaterMark` (default 1 MiB) bounds read and write buffering.
  - `@enkaku/http-serve`: `maxSessionBufferBytes` (default 1 MiB) bounds each SSE session's queue; a session that exceeds it is dropped.

  Behavior changes:
  - `client.sendEvent()` now rejects when the transport write fails for a non-teardown reason. It previously resolved as if the event had been delivered. Over `@enkaku/http-fetch`, a non-2xx response to an event rejects that call alone and leaves the transport usable.
  - `@enkaku/react`: `useSendEvent()` and `ReactClient.sendEvent()` propagate the client change above — they now **reject** on a write failure instead of resolving as if the event had been delivered.
  - `http-serve` returns `409` for a duplicate in-flight request ID.
  - An `http-serve` SSE session whose buffer overflows is closed rather than growing without bound.
  - `@enkaku/http-serve` answers a request whose client disconnected before the reply with the `499` status.
  - `@enkaku/server`: `Server.handle()` now requires `transport.events` at runtime — it subscribes to the transport's `requestAborted` event. `TransportType` already declares `events` as non-optional, so typed consumers are unaffected, but a duck-typed transport double or a JavaScript consumer without an `events` emitter now throws.

  New public API:
  - `TransportEvents` gains `requestAborted: { rid: string; reason?: unknown }`.
  - `createServerBridge` gains `onRequestAborted`.
  - `@enkaku/http-fetch`: `TransportStream` gains `send`, and `ClientTransport.write` uses it rather than the writable's sink. Calls to `send` are serialized, so a channel `send` cannot overtake the `channel` open it belongs to.
  - `@enkaku/socket`: new exported type `CreateTransportStreamOptions<R>` (`FromJSONLinesOptions<R>` plus `highWaterMark`). `SocketTransportParams<R>` is now based on it (`CreateTransportStreamOptions<R> & { socket, signal }`), so it carries the buffering options alongside the JSON-lines ones.
  - `@enkaku/server`: `ServerEvents['handlerAbort'].reason` widened from a literal union to `unknown` (it now also carries transport-defined `requestAborted` reasons).

### Patch Changes

- Updated dependencies [2b7949c]
  - @enkaku/transport@0.19.0
  - @enkaku/otel@0.19.0

## 0.18.1

### Patch Changes

- Update OTel setup
- Updated dependencies
  - @enkaku/transport@0.18.1
  - @enkaku/otel@0.18.1

## 0.18.0

### Minor Changes

- Split: deps rewired to @sozai/@kokuin, transports renamed, keystore types moved to @kokuin/token.

### Patch Changes

- Updated dependencies
  - @enkaku/transport@0.18.0
