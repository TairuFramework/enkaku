# @enkaku/http-serve

## 0.24.3

### Patch Changes

- Move to `@sozai/otel` 0.5, where `withSpan` takes one parameters object, and to the Kokuin packages that use it.

## 0.24.2

### Patch Changes

- HTTP servers advertise the SSE heartbeat interval when enabled. Clients expose the last receive time and advertised interval through `streamActivity`, including reads that carry only a heartbeat.

## 0.24.1

### Patch Changes

- Fail a request with `EK09 REPLY_UNKNOWN_TYPE` when the server replies with a type that the client does not know. The request no longer waits forever. Streams and channels log the reply and continue.

  Keep serving a connection after a message that cannot be handled, held or released. The server reports a message that it cannot handle with `invalidMessage` and answers its call with `EK02 INVALID_MESSAGE`.

  Close the client when `handleTransportDisposed` or `handleTransportError` throws, so that pending calls fail.

  Log errors from event listeners and Electron port handlers instead of leaving them as unhandled rejections. Logged listener errors, failed reads and failed disposals follow the redaction settings of the server. A transport logs only the event and the error name of a failing listener.

  Keep the original error of a failed read when a `readFailed` listener throws.

  Reply to a request that fails after authentication with the same signing metadata as other refusals. The call ends once that reply is sent, so a closing input or a second request with the same ID waits for it.

  Keep the connection error of a failed write when a `writeFailed` listener throws.

  Fail the Electron renderer client when its port handler fails, instead of leaving it waiting. When the renderer and the main process both use this version, other clients of the same process name are not affected, and each client gets the port created for it. With an earlier version on one side, clients that wait at the same time are handled as before.

  Finish `dispose()` of clients, servers and transports when a `disposing` listener throws. The error is logged.

  Log messages of an unknown type on a server without a `protocol`.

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
  - @enkaku/protocol@0.24.0
  - @enkaku/transport@0.24.0

## 0.23.9

### Patch Changes

- Protect running calls from duplicate request IDs and unauthorized send or abort errors. Reserve IDs for abandoned HTTP calls until the server finishes writing.

## 0.23.8

### Patch Changes

- Send identity documents only until the other side holds them, and recover when a server has lost one. Clients and servers must upgrade together.

## 0.23.7

### Patch Changes

- Messages signed while the transport is replaced are signed again for the new transport. Malformed HTTP replies fail the request instead of leaving it pending, and replies that cannot be encoded return HTTP 500.

- Carry signed RPC messages as compact Kokuin tokens at all external transport boundaries, preserving exact signed bytes without duplicating the payload. Restore token objects before dispatch and retain unsigned message encoding. This wire format requires a coordinated peer upgrade.

  At external boundaries, strings matching exactly three nonempty base64url segments (`x.y.z`) are reserved for compact signed tokens, including on generic transports. Other strings and unsigned objects are unchanged. Malformed compact input is rejected and reported by the receiving transport.

  Writers validate supplied signing bytes against the current header and payload. Mutating either after signing makes the writer throw; JSON-line pipelines report the write failure and may close the connection. Sign a new token after changing its contents.

  Custom JSON-line decoders accept text only (`FromJSONLinesOptions.decode`); no direct object decoder exists in that API. Compact input therefore requires re-stringifying the restored token for a custom decoder. The default path avoids this round trip. Preload bridges forward wire values unchanged; main and renderer transports own encoding and decoding.

## 0.23.6

### Patch Changes

- Bound the total received request body bytes held by each HTTP server bridge with maxBufferedBodyBytes.
  The default budget is the larger of 64 MiB and four times maxRequestBodySize.
  Count arriving chunks, refuse excess bodies immediately with HTTP 503, and release bytes after handover or refusal.
  Cancel stalled bodies with HTTP 408 after requestTimeoutMs without a chunk, and cancel readers on client abort or disposal.

## 0.23.5

### Patch Changes

- Move to @kokuin/capability, @kokuin/crypto and @kokuin/token 0.9. Identities with classical X25519 agreement keys are no longer supported - use X-Wing.

## 0.23.4

### Patch Changes

- Move to @sozai/codec 0.5, @sozai/json 0.4 and @kokuin/token 0.8.

## 0.23.3

## 0.23.2

## 0.23.1

### Patch Changes

- Expose HTTPMessageContext through getMessageContext, with the original request and optional SSE session handle.
  Add explicit session owner binding and enforceSessionOwner checks, enabled by default for bound sessions.
  Add onFrameWritten and FrameWrittenInfo for UTF-8 response, SSE frame and heartbeat byte counts.
  Count initial SSE comments as heartbeats and report enqueued frames even when they trigger session buffer overflow.
  Client disconnects and session drops cancel pending server invocation hooks through their signal.

## 0.23.0

### Minor Changes

- Adopt kokuin 0.7: `Server`, `serve` and `standalone` accept `crypto?: CryptoProvider`, used to verify message signatures and capability chains. Signature verification now defaults to strict `nobleCrypto`, so signatures accepted only under the previous ZIP-215 policy are refused. Identities, capabilities and verifier hooks passed to these packages use the kokuin 0.7 named-params APIs.

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.23.0
  - @enkaku/protocol@0.23.0
  - @enkaku/transport@0.23.0

## 0.22.5

### Patch Changes

- Add an optional onSessionDrop diagnostics hook for SSE buffer overflow, write errors and idle timeout, without exposing message contents.

## 0.22.4

### Patch Changes

- Write an SSE comment line to every open stream every `heartbeatIntervalMs` (default 15 seconds, `0` disables it), so proxies and clients with body or idle timeouts no longer drop a quiet stream. A comment is skipped while a stream's buffer is full.

## 0.22.3

## 0.22.2

## 0.22.0

### Minor Changes

- **Breaking:** raise the `@kokuin/token` floor to `^0.6.0` and `@kokuin/capability` to `^0.5.0`. No API these packages call changed, but `VerifyTokenHook` and the `methods` registry are kokuin types, so consumers sharing them must upgrade in step. Capability chains now accept grants from `did:kokuin:` management members (`mbr` claim); verifying those needs a `methods` registry whose controller resolver implements `resolveMember` — build it with a fresh `resolver.frozen()` per verification. A non-subject chain root without `mbr` now fails with `issuer should be subject`.

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.22.0
  - @enkaku/protocol@0.22.0
  - @enkaku/transport@0.22.0

## 0.21.6

## 0.21.5

## 0.21.3

## 0.21.0

### Minor Changes

- **Breaking:** raise the `@kokuin/token` floor to `^0.4.0` and `@kokuin/capability` to `^0.2.2`. Two upstream breaks reach the wire:
  - A `did:peer:4` signer now embeds its long form in `iss` for any payload without a single string `aud`. Enkaku only sets `aud` when the client is given a `serverID`, so messages signed without one change shape. Pass `embedLongForm: false` to the identity to keep the short form.
  - Base64 decoding is canonical-only. A signature or token carrying a non-canonical base64url spelling now throws `Invalid base64url encoding` instead of verifying. Every encoder in this stack emits canonical output; only hand-built or third-party payloads are affected.

  No API these packages call changed. Consumers pinned to `@kokuin/token@0.2.x`/`0.3.x` must upgrade in step.

- **Breaking:** the `getRandomID` option is removed from `ServerBaseParams`, `ClientParams`, `ServerBridgeOptions`, `ServerTransportOptions` and `StandaloneOptions`. Pass a `Runtime` instead:

  ```ts
  // before
  new Client({ transport, getRandomID })
  // after
  new Client({ transport, runtime: createRuntime({ getRandomID }) })
  ```

  `getRandomID` was shorthand for exactly that, and passing both silently discarded it — a caller supplying a custom generator alongside a runtime got `crypto.randomUUID()` with no warning.

  `@enkaku/standalone` gains the `runtime` option it was missing, threaded through to both client and server so they share one generator.

### Patch Changes

- Constructing with an **already-aborted** signal now actually disposes. Requires `@sozai/async` `^0.2.1`.

  The dispose callback used to run synchronously from inside `Disposer`'s `super()`, before the subclass had initialized. Its first `this` access threw a `ReferenceError` that `Disposer` swallowed into a _resolved_ `disposed`: teardown never ran, and the caller was told it succeeded. `Transport`, `DirectTransports` and `Server` were all affected — a `Server` reported a successful `dispose()` while never disposing its transports, aborting its handlers, or clearing its cleanup interval.

  `@sozai/async@0.2.1` defers the invocation by a microtask, so the derived constructor always completes first. The three local microtask yields written to work around this are removed. The `^0.2.1` floor is load-bearing — on `0.2.0` an already-aborted signal silently disposes nothing.

- **Breaking (wire format):** trace context travels over W3C `traceparent`/`tracestate` instead of the custom `tid`/`sid` header pair, adopting `@sozai/otel` `^0.3.0`. Old and new peers still interoperate, but the server no longer sees the client's trace context — their spans land in separate traces instead of one.

  The removed `injectTraceContext`/`extractTraceContext` were a second, unvalidated encoding: no trace/span ID validation, and `TraceFlags.SAMPLED` hardcoded, so any string became a remote `SpanContext` and every remote trace was force-sampled. The span link the server builds from the caller's context now carries the caller's real sampling flags.

  `@enkaku/http-serve` reads the inbound `traceparent` header directly. `@enkaku/http-fetch` omits the header when `formatTraceparent` returns `undefined`, instead of sending the literal string `undefined`.

- Updated dependencies:
  - @enkaku/otel@0.21.0
  - @enkaku/protocol@0.21.0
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
  - @enkaku/protocol@0.19.0
  - @enkaku/otel@0.19.0

## 0.18.1

### Patch Changes

- Update OTel setup
- Updated dependencies
  - @enkaku/transport@0.18.1
  - @enkaku/protocol@0.18.1
  - @enkaku/otel@0.18.1

## 0.18.0

### Minor Changes

- Split: deps rewired to @sozai/@kokuin, transports renamed, keystore types moved to @kokuin/token.

### Patch Changes

- Updated dependencies
  - @enkaku/protocol@0.18.0
  - @enkaku/transport@0.18.0
