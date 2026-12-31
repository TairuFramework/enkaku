# @enkaku/client

## 0.24.4

### Patch Changes

- - `Client`: with `verifyReply`, a `serverID` in the `did:peer:4` long form that cannot be decoded or is not canonical now throws `INVALID_SERVER_ID` (`EK02`) from the constructor. Before, the client sent its requests and refused each verified reply with `REPLY_INVALID_SIGNATURE`. The new `ClientErrors` export defines the reason.
  - `ClientTransport`: a broken event on the SSE session errors the readable with `HTTP_RESPONSE_UNREADABLE` (`EK09`). The message and `cause` stay the same.
  - `@enkaku/server`: the internal access checks take one parameters object.

- Move to `@sozai/otel` 0.5, where `withSpan` takes one parameters object, and to the Kokuin packages that use it.

## 0.24.3

### Patch Changes

- HTTP servers advertise the SSE heartbeat interval when enabled. Clients expose the last receive time and advertised interval through `streamActivity`, including reads that carry only a heartbeat.

## 0.24.2

### Patch Changes

- Check replies against the protocol. `Client` accepts an optional `protocol` and then checks each result and each stream or channel value against the schema of the called procedure, after verifying the signature if `verifyReply` selects the call.

  A reply that does not match fails only its own call with the new reason `EK09 INVALID_REPLY`, without text from the reply. The error data names the procedure and, if a schema refused the value, the first broken schema rule. An error reply without a valid code, reason and message fails in the same way. After a refused stream or channel value, the client also tells the server to stop, unless the transport was replaced. Values received earlier stay readable. A reply that is refused while the client is being disposed leaves the dispose reason in place.

  With a `protocol`, `REPLY_UNKNOWN_TYPE` names the JavaScript type of an unknown reply type in its message and data, not its text. With a `protocol`, the client sends a request again with its identity document only for a valid error reply whose own code and reason are `EK06 DOCUMENT_MISSING`.

  Without a `protocol`, the client does not check reply values.

- `Client` matches a reply to a call only if its request ID is a string. A reply with any other ID, or without one, fires `lateReply` with `rid: '(invalid)'`.

- `@enkaku/http-fetch` checks that each event of the shared event stream is a message with a payload and a string request ID. Any other event ends the stream, as an event that is not valid JSON does.

  When a server asks for the identity document of the client, `Client` signs its request again only if the header and payload of the signed data are JSON objects. Otherwise the request fails with `ConnectionError`.

- Errors that the client makes itself keep the local mark of `@sozai/error`, so `match` and `isLocalError` recognise them. This covers `RequestError`, `ConnectionError`, `RequestTimeoutError` and `ServerAuthenticationError`. They stay private, and an error reply from the server is still not local.

## 0.24.1

### Patch Changes

- Remove the `@sozai/execution` dependency, which the client never imports.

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

## 0.23.16

### Patch Changes

- Send identity documents only until the other side holds them, and recover when a server has lost one. Clients and servers must upgrade together.

## 0.23.15

### Patch Changes

- Verify RPC messages by key purpose, which needs `@kokuin/token` 0.9.4 or later. RPC still accepts only write key signatures.

## 0.23.14

### Patch Changes

- Keep announcing the client's identity document until the server has answered a request successfully, so concurrent first requests cannot arrive before the server knows the identity. The client announces it again after its transport is replaced.

- A pending `identity` that rejects before the client sends anything no longer surfaces as an unhandled rejection. Calls made afterwards still fail with the identity's error.

- Messages signed while the transport is replaced are signed again for the new transport. Malformed HTTP replies fail the request instead of leaving it pending, and replies that cannot be encoded return HTTP 500.

- Verify RPC requests, aborts, channel messages and server replies with the RPC payload policy, accepting device write signatures and refusing authority signatures.

## 0.23.13

### Patch Changes

- Accept an optional `crypto` provider and use it to verify signed replies, matching the server's `crypto` option.

## 0.23.12

### Patch Changes

- Add opt-in `omitSignedData` to clients, servers and `serve()` to omit duplicate signed text from outgoing messages while preserving signed tokens and nested capabilities. Keep existing wire output by default.

## 0.23.11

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

## 0.23.10

### Patch Changes

- Export a protocol-derived RequestClient contract for promise-returning request wrappers.

## 0.23.9

### Patch Changes

- Allow callers to opt into waiting for server handler cleanup before settling aborted requests, streams, and channels, preserving the caller's abort reason. Send a single terminal cancellation error after aborted handlers settle while preserving Close behavior. Default abortCleanupTimeout to zero for immediate settlement, and bound opt-in cleanup waits with a positive value. Settle immediately on transport closure, disposal, or request timeout while still notifying the server, and define the terminal cancellation code in the protocol.

## 0.23.8

### Patch Changes

- Move to @sozai/codec 0.5, @sozai/json 0.4 and @kokuin/token 0.8.

## 0.23.7

### Patch Changes

- Export `RequestOptions`, the options of a `request` call apart from its param, and `AnyRequestArguments`, the arguments `request` accepts for a procedure of any param type. A wrapper around `Client.prototype.request` can then be typed without `Parameters<>` or casts.

## 0.23.6

### Patch Changes

- Keep event, request, stream and channel calls available on clients typed for a runtime protocol definition. Keep literal procedure and data checking strict.

## 0.23.5

### Patch Changes

- Emit `requestWritten`, `requestTimeout` and `lateReply` events, so observers can measure write latency, see a request's effective timeout budget, and detect replies that arrive after a timeout. Packages that depend on `@enkaku/client` are released with it, so their published range includes the new events.

## 0.23.4

### Patch Changes

- Log a client abort after an unhandled transport error at debug, with its cause. The abort reason and the `transportError` event already report it to the caller.

## 0.23.3

## 0.23.2

### Patch Changes

- Declare every package imported by published code: `@enkaku/protocol` moves to `dependencies` in client, electron, react and standalone, `@enkaku/transport` moves to `dependencies` in protocol, and react and electron gain `react` and `electron` peer dependencies. Strict installs (isolated linker, no hoisting) no longer fail to resolve these from the published declarations.

## 0.23.1

### Patch Changes

- Preserve null parameters in request, stream, and channel messages so calls pass protocol validation and handlers receive null.

## 0.23.0

### Minor Changes

- Adopt kokuin 0.7: `Server`, `serve` and `standalone` accept `crypto?: CryptoProvider`, used to verify message signatures and capability chains. Signature verification now defaults to strict `nobleCrypto`, so signatures accepted only under the previous ZIP-215 policy are refused. Identities, capabilities and verifier hooks passed to these packages use the kokuin 0.7 named-params APIs.

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.23.0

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

## 0.21.6

### Patch Changes

- Settle aborted calls before send completes; add http-fetch cancelOnAbort; cancel POSTs on dispose; isolate abort POST failures

  Calls aborted before their messages are sent are no longer written, so their handlers never run.
  Falsy params (`0`, `''`, `false`) are now sent.
  An unhandled request rejection no longer raises `unhandledRejection`, because the call promise is the controller result.

## 0.21.5

## 0.21.3

## 0.21.1

### Patch Changes

- Add a per-request timeout to `Client.request`: a `requestTimeoutMs` client-construction default and a per-call `timeout` config override. On expiry the in-flight request is aborted through the existing abort path and rejects with a new exported `RequestTimeoutError` (a `RequestError` subclass carrying `code: 'RequestTimeout'` and `{ procedure, timeoutMs }`). An explicit `timeout` of `0`, a negative, `NaN`, or a non-finite value disables the timer; streams and channels are never auto-timed-out.
- Add a leak-free `dispose(reason?: string)` to stream and channel calls: it aborts the call's own read loop, closes the receive stream, removes the controller from the client map, and resolves once local teardown is done, with no unhandled rejection regardless of transport-teardown ordering and no consumer-side rejection-absorbing guard. A disposed channel rejects sends begun after disposal. Disposal is now classified as an `aborted` (not `error`) lifecycle outcome.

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

- Updated dependencies:
  - @enkaku/otel@0.21.0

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

- @enkaku/otel@0.19.0

## 0.18.1

### Patch Changes

- Update OTel setup
- Updated dependencies
  - @enkaku/otel@0.18.1

## 0.18.0

### Minor Changes

- Split: deps rewired to @sozai/@kokuin, transports renamed, keystore types moved to @kokuin/token.
