# @enkaku/http-fetch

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

- A call that fails because of an HTTP error status has the message `Transport request failed with status <status>`, without the reason phrase of the server. Event messages and the call that opens the session are the exception: they fail through `ResponseError`, which keeps the reason phrase in its message.

  The transport cancels the body of a response with an HTTP error status if no error exposes the response. With `cancelOnAbort`, it also cancels the body of a response that arrives after its call was cancelled.

- A response body that cannot be used fails only the call of its request, and other calls on the transport continue. This covers a body that is not a valid message, exceeds `maxResponseBytes`, or has no request ID or the ID of another call, and a response that the runtime does not let the transport read.

  The call fails with category `outcomeUnknown`: `EK09 HTTP_RESPONSE_TOO_LARGE` with `status` and `maxBytes` in the error data, or `EK09 HTTP_RESPONSE_UNREADABLE` with `status`. The errors contain no text from the response. From the moment the transport has the `abort` of a cancelled or timed out call, an unusable response to that call is not reported.

  With `cancelOnAbort`, an `abort` cancels every in-flight request, stream and channel POST with its request ID, except the one that opens the shared event stream.

  A reply in the response to an event message or an `abort` is ignored if it has the request ID of another call. An unusable response to an `abort` is ignored, opaque and status-0 ones included.

  A broken event in the shared event stream, a failed session opening and an unusable response to an event message end the stream. The error is `ResponseLimitError` for one that is too large, `ResponseDecodingError` for invalid UTF-8 and `UnreadableResponseError` for a response that the runtime does not let the transport read. Content that is not a valid message gives an `Error` with the message `Failed to parse response`. The write of a session opening with an HTTP error status fails with `ResponseError`.

- `@enkaku/http-fetch` checks that each event of the shared event stream is a message with a payload and a string request ID. Any other event ends the stream, as an event that is not valid JSON does.

  When a server asks for the identity document of the client, `Client` signs its request again only if the header and payload of the signed data are JSON objects. Otherwise the request fails with `ConnectionError`.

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

## 0.23.6

### Patch Changes

- Messages signed while the transport is replaced are signed again for the new transport. Malformed HTTP replies fail the request instead of leaving it pending, and replies that cannot be encoded return HTTP 500.

- Carry signed RPC messages as compact Kokuin tokens at all external transport boundaries, preserving exact signed bytes without duplicating the payload. Restore token objects before dispatch and retain unsigned message encoding. This wire format requires a coordinated peer upgrade.

  At external boundaries, strings matching exactly three nonempty base64url segments (`x.y.z`) are reserved for compact signed tokens, including on generic transports. Other strings and unsigned objects are unchanged. Malformed compact input is rejected and reported by the receiving transport.

  Writers validate supplied signing bytes against the current header and payload. Mutating either after signing makes the writer throw; JSON-line pipelines report the write failure and may close the connection. Sign a new token after changing its contents.

  Custom JSON-line decoders accept text only (`FromJSONLinesOptions.decode`); no direct object decoder exists in that API. Compact input therefore requires re-stringifying the restored token for a custom decoder. The default path avoids this round trip. Preload bridges forward wire values unchanged; main and renderer transports own encoding and decoding.

## 0.23.5

### Patch Changes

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

## 0.23.4

### Patch Changes

- Bound JSON replies and SSE events to configurable 16 MiB defaults with fatal UTF-8 decoding. Reject unreadable responses and default transport POSTs to redirect: error, with an explicit override.

  Export ResponseLimitError, ResponseDecodingError, and UnreadableResponseError for typed failure handling. Callers needing larger responses or redirect following must configure those options explicitly.

  Use the public bounded byte reader from @sozai/http-client for JSON replies, preserving its RESPONSE_TOO_LARGE error as the cause of ResponseLimitError. SSE bounding remains local.

## 0.23.3

## 0.23.2

### Patch Changes

- Retry a POST once when it fails with a peer reset (ECONNRESET, EPIPE, UND_ERR_SOCKET), so a stale pooled keep-alive socket left by a same-port server restart no longer errors the whole transport.

## 0.23.1

## 0.23.0

### Patch Changes

- Updated dependencies:
  - @enkaku/otel@0.23.0
  - @enkaku/protocol@0.23.0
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
  - @enkaku/protocol@0.22.0
  - @enkaku/transport@0.22.0

## 0.21.6

### Patch Changes

- Settle aborted calls before send completes; add http-fetch cancelOnAbort; cancel POSTs on dispose; isolate abort POST failures

  Calls aborted before their messages are sent are no longer written, so their handlers never run.
  Falsy params (`0`, `''`, `false`) are now sent.
  An unhandled request rejection no longer raises `unhandledRejection`, because the call promise is the controller result.

## 0.21.5

## 0.21.3

## 0.21.0

### Patch Changes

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
