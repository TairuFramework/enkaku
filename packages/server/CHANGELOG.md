# @enkaku/server

## 0.24.3

### Patch Changes

- Reject expired tokens and wrong audiences with coded errors: `TOKEN_EXPIRED` (`EK03`) and `INVALID_AUDIENCE` (`EK04`).

- - `Client`: with `verifyReply`, a `serverID` in the `did:peer:4` long form that cannot be decoded or is not canonical now throws `INVALID_SERVER_ID` (`EK02`) from the constructor. Before, the client sent its requests and refused each verified reply with `REPLY_INVALID_SIGNATURE`. The new `ClientErrors` export defines the reason.
  - `ClientTransport`: a broken event on the SSE session errors the readable with `HTTP_RESPONSE_UNREADABLE` (`EK09`). The message and `cause` stay the same.
  - `@enkaku/server`: the internal access checks take one parameters object.

- Move to `@sozai/otel` 0.5, where `withSpan` takes one parameters object, and to the Kokuin packages that use it.

## 0.24.2

### Patch Changes

- Report a message that does not match the protocol with the fixed text `Invalid protocol message` in the debug log, the validation span, the reply and the `error` of the `invalidMessage` event. The `error` has no `cause`: read the refused message from the `message` field of the event, and do not log it. For a procedure covered by `redactProcedures`, the debug log still has only the type, request ID and procedure, and the span still reads `Error details redacted`. A channel value for another procedure than its channel keeps its fixed `cause`.

  Validation stops at the first broken rule of each message type. A message type that the protocol does not know is left out of log records about refused messages.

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

## 0.23.14

### Patch Changes

- Protect running calls from duplicate request IDs and unauthorized send or abort errors. Reserve IDs for abandoned HTTP calls until the server finishes writing.

## 0.23.13

### Patch Changes

- Send identity documents only until the other side holds them, and recover when a server has lost one. Clients and servers must upgrade together.

## 0.23.12

### Patch Changes

- Verify RPC messages by key purpose, which needs `@kokuin/token` 0.9.4 or later. RPC still accepts only write key signatures.

## 0.23.11

### Patch Changes

- Verify RPC requests, aborts, channel messages and server replies with the RPC payload policy, accepting device write signatures and refusing authority signatures.

## 0.23.10

### Patch Changes

- Identify messages without jti by the SHA-256 digest of their signed input so changing a signature cannot bypass replay protection.

  Use the verified token throughout authenticated abort and send handling so omitting data neither bypasses replay protection nor causes distinct messages to collide.

## 0.23.9

### Patch Changes

- Add opt-in `omitSignedData` to clients, servers and `serve()` to omit duplicate signed text from outgoing messages while preserving signed tokens and nested capabilities. Keep existing wire output by default.

## 0.23.8

### Patch Changes

- Move to @kokuin/capability, @kokuin/crypto and @kokuin/token 0.9. Identities with classical X25519 agreement keys are no longer supported - use X-Wing.

- Add opt-in request reply signing with server `signReply` and client `verifyReply`.
  Bind signed results and errors to the request token's challenge through the optional `req` payload field.
  Expose `verifiedServerID` and typed `ServerAuthenticationError` failures for selected requests.
  Stream and channel replies remain unsigned.

  Require a signing server identity, and a configured server ID plus a resolved signing client identity for verification.
  Older closed reply validators must upgrade to accept `req`, and unsigned-only consumers must accept signed envelopes.

  Treat HTTP 204 request responses as failures. Peer-reset retries preserve the identical body.
  Replay protection can return a bound replay error after execution, leaving the original execution outcome unknown to the caller.

  Include signed valueless request results with a required `req` binding in generated server message schemas.
  Unsigned valueless request results remain invalid.
  Stream and channel procedures without a result definition continue to omit a result variant.

## 0.23.7

### Patch Changes

- Allow callers to opt into waiting for server handler cleanup before settling aborted requests, streams, and channels, preserving the caller's abort reason. Send a single terminal cancellation error after aborted handlers settle while preserving Close behavior. Default abortCleanupTimeout to zero for immediate settlement, and bound opt-in cleanup waits with a positive value. Settle immediately on transport closure, disposal, or request timeout while still notifying the server, and define the terminal cancellation code in the protocol.

## 0.23.6

### Patch Changes

- Move to @sozai/codec 0.5, @sozai/json 0.4 and @kokuin/token 0.8.

## 0.23.5

### Patch Changes

- Observe channel and stream receive pipe rejections while handlers are running, preventing unhandled rejections on writable teardown. Preserve final drain behaviour.

## 0.23.4

### Patch Changes

- Preserve usable data, handler and context types for runtime protocol definitions. Keep literal schema inference and result checking strict.

## 0.23.3

### Patch Changes

- Deliver a channel send only when its procedure matches the channel's procedure. Other sends are rejected as invalid messages.

- Add a redactProcedures server option: the server never logs params, values, results or error details of the matching procedures, at any level, and their spans record only the error code and name.
  Export the RedactProcedures type.

## 0.23.2

## 0.23.1

### Patch Changes

- Add an awaited onInvocation hook with verified caller context, shared delegation verification and transport metadata.
  Expose a cancellation signal to pending hooks and skip handler dispatch after transport cancellation.
  Export InvocationContext, InvocationCaller, InvocationHook, InvocationRejectedError and AccessDecision.
  Report hook failures through invocation handler errors and existing invocation spans.

## 0.23.0

### Minor Changes

- Adopt kokuin 0.7: `Server`, `serve` and `standalone` accept `crypto?: CryptoProvider`, used to verify message signatures and capability chains. Signature verification now defaults to strict `nobleCrypto`, so signatures accepted only under the previous ZIP-215 policy are refused. Identities, capabilities and verifier hooks passed to these packages use the kokuin 0.7 named-params APIs.

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.23.0
  - @enkaku/protocol@0.23.0

## 0.22.5

## 0.22.4

## 0.22.3

### Patch Changes

- Memoize `createClientMessageSchema()` and `createServerMessageSchema()` per protocol object and message type. Every `Server` built from the same protocol now reuses one compiled validator instead of recompiling the whole protocol with ajv.

## 0.22.2

### Patch Changes

- Require `@kokuin/capability` ^0.5.2, `@kokuin/controller` ^0.2.4 and `@kokuin/token` ^0.6.2, so audience and controller deny checks compare `did:peer:4` DIDs canonically (a peer denied in long form is also denied in short form).

## 0.22.0

### Minor Changes

- **Breaking:** raise the `@kokuin/token` floor to `^0.6.0` and `@kokuin/capability` to `^0.5.0`. No API these packages call changed, but `VerifyTokenHook` and the `methods` registry are kokuin types, so consumers sharing them must upgrade in step. Capability chains now accept grants from `did:kokuin:` management members (`mbr` claim); verifying those needs a `methods` registry whose controller resolver implements `resolveMember` — build it with a fresh `resolver.frozen()` per verification. A non-subject chain root without `mbr` now fails with `issuer should be subject`.

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.22.0
  - @enkaku/protocol@0.22.0

## 0.21.6

## 0.21.5

### Patch Changes

- Bound outgoing stream and channel handler queues with the server option `streamHighWaterMark`, defaulting to 1. Stalled transport sends now keep handler writes pending and reduce the writer's `desiredSize`.

## 0.21.3

### Patch Changes

- Refuse authenticated signed messages with neither `iat` nor `exp` before recording a replay key. Add `replay.maxLifetime` (default 5 minutes) to refuse tokens whose `exp`, or `iat + maxAge` without `exp`, lies further ahead than the cap. Both cases report `replay_unbounded`, and the server returns `EK09` (`REPLAY_DETECTED`). Set `replay.rejectStale` to `false` to retain deduplication-only handling, or set `maxLifetime: Infinity` to disable the lifetime cap while keeping stale-message rejection.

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

- **Breaking (wire format):** trace context travels over W3C `traceparent`/`tracestate` instead of the custom `tid`/`sid` header pair, adopting `@sozai/otel` `^0.3.0`. Old and new peers still interoperate, but the server no longer sees the client's trace context — their spans land in separate traces instead of one.

  The removed `injectTraceContext`/`extractTraceContext` were a second, unvalidated encoding: no trace/span ID validation, and `TraceFlags.SAMPLED` hardcoded, so any string became a remote `SpanContext` and every remote trace was force-sampled. The span link the server builds from the caller's context now carries the caller's real sampling flags.

  `@enkaku/http-serve` reads the inbound `traceparent` header directly. `@enkaku/http-fetch` omits the header when `formatTraceparent` returns `undefined`, instead of sending the literal string `undefined`.

### Patch Changes

- Constructing with an **already-aborted** signal now actually disposes. Requires `@sozai/async` `^0.2.1`.

  The dispose callback used to run synchronously from inside `Disposer`'s `super()`, before the subclass had initialized. Its first `this` access threw a `ReferenceError` that `Disposer` swallowed into a _resolved_ `disposed`: teardown never ran, and the caller was told it succeeded. `Transport`, `DirectTransports` and `Server` were all affected — a `Server` reported a successful `dispose()` while never disposing its transports, aborting its handlers, or clearing its cleanup interval.

  `@sozai/async@0.2.1` defers the invocation by a microtask, so the derived constructor always completes first. The three local microtask yields written to work around this are removed. The `^0.2.1` floor is load-bearing — on `0.2.0` an already-aborted signal silently disposes nothing.

- The replay dedup key no longer depends on how a signature is spelled.

  With no `jti`, `checkReplay` falls back to the signature, and used the base64url **string** off the wire. Verification is by bytes, and several strings decode to the same bytes — the spare bits in the final chunk of a 64-byte Ed25519 signature give 16 spellings, padding gives more, and all of them verify. One captured message could be replayed once per spelling. The key now re-encodes the decoded signature canonically, collapsing every spelling to one entry.

  `@enkaku/client` always stamps `jti`, so its messages never took the fallback. The exposure was to peers that omit `jti`, which the protocol schema permits. Adds a `@sozai/codec` dependency to `@enkaku/server`.

- Shutdown fixes.

  **Behaviour change: messages arriving during `dispose()` are dropped.** The read loop never checked whether disposal had started, so a message arriving while `dispose()` drained was still read, authenticated, and could register its controller after the abort-all sweep had passed — leaving a handler running on a signal nothing would ever abort, after `dispose()` had resolved. Such messages are now dropped with a warning log and the read loop stops. Clients get no reply and see the transport close, as they would anyway.

  **`dispose()` no longer deadlocks when the replay cache throws.** The server awaited its own disposer from inside a handler-tracking entry that the disposer waits on, so graceful shutdown could never complete and `dispose()` only returned after `cleanupTimeoutMs` (30s default) force-disposed the transports. Only affects a custom `ReplayCache` that can throw; the built-in in-memory cache never does.

  **A handled transport is disposed on every route, not just via `Server.dispose()`.** When message handling ended on its own — peer hangup, read error, replay-cache failure — the transport was detached from the active list without being closed. The deadlock above masked it by holding the entry open until the timeout path cleaned up. In-flight handlers still flush their final replies first.

  **A transport whose `dispose()` never settles cannot hang the server.** Every wait on `transport.dispose()` is bounded by `cleanupTimeoutMs` — the per-transport close, so it cannot hang `Server.handle()`, and `Server.dispose()`'s force-disposal backstop. That backstop now disposes remaining transports concurrently, so one stuck transport no longer delays the others, and no longer skips entries (it iterated the active list while entries were removed from it).

  **Shutdown no longer leaves cleanup timers armed.** Both `cleanupTimeoutMs` races armed a timer the winning side never cancelled, so every client disconnect left a live 30s timer behind and `Server.dispose()` held the event loop open for `cleanupTimeoutMs` after resolving.

  **The disposal drain waits for an event's access check.** In `requireAuth` mode the access check for an `event` message was untracked, so `dispose()` could resolve with one still in flight and the handler fired after shutdown completed. Event handlers remain fire-and-forget and unabortable; only the drain changed.

- Updated dependencies:
  - @enkaku/otel@0.21.0
  - @enkaku/protocol@0.21.0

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

- @enkaku/protocol@0.19.0
- @enkaku/otel@0.19.0

## 0.18.1

### Patch Changes

- Update OTel setup
- Updated dependencies
  - @enkaku/protocol@0.18.1
  - @enkaku/otel@0.18.1

## 0.18.0

### Minor Changes

- Split: deps rewired to @sozai/@kokuin, transports renamed, keystore types moved to @kokuin/token.

### Patch Changes

- Updated dependencies
  - @enkaku/protocol@0.18.0
