# @enkaku/protocol

## 0.24.3

### Patch Changes

- Move to `@sozai/otel` 0.5, where `withSpan` takes one parameters object, and to the Kokuin packages that use it.

## 0.24.2

### Patch Changes

- Check replies against the protocol. `Client` accepts an optional `protocol` and then checks each result and each stream or channel value against the schema of the called procedure, after verifying the signature if `verifyReply` selects the call.

  A reply that does not match fails only its own call with the new reason `EK09 INVALID_REPLY`, without text from the reply. The error data names the procedure and, if a schema refused the value, the first broken schema rule. An error reply without a valid code, reason and message fails in the same way. After a refused stream or channel value, the client also tells the server to stop, unless the transport was replaced. Values received earlier stay readable. A reply that is refused while the client is being disposed leaves the dispose reason in place.

  With a `protocol`, `REPLY_UNKNOWN_TYPE` names the JavaScript type of an unknown reply type in its message and data, not its text. With a `protocol`, the client sends a request again with its identity document only for a valid error reply whose own code and reason are `EK06 DOCUMENT_MISSING`.

  Without a `protocol`, the client does not check reply values.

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
  - @enkaku/transport@0.24.0

## 0.23.8

### Patch Changes

- Send identity documents only until the other side holds them, and recover when a server has lost one. Clients and servers must upgrade together.

## 0.23.7

### Patch Changes

- Move to @kokuin/capability, @kokuin/crypto and @kokuin/token 0.9. Identities with classical X25519 agreement keys are no longer supported - use X-Wing.

- Derive signed issuer, subject and audience length limits from Kokuin's peer4 document bound, admitting X-Wing long-form identities.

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

## 0.23.6

### Patch Changes

- Allow callers to opt into waiting for server handler cleanup before settling aborted requests, streams, and channels, preserving the caller's abort reason. Send a single terminal cancellation error after aborted handlers settle while preserving Close behavior. Default abortCleanupTimeout to zero for immediate settlement, and bound opt-in cleanup waits with a positive value. Settle immediately on transport closure, disposal, or request timeout while still notifying the server, and define the terminal cancellation code in the protocol.

## 0.23.5

### Patch Changes

- Move to @sozai/codec 0.5, @sozai/json 0.4 and @kokuin/token 0.8.

## 0.23.4

### Patch Changes

- Preserve usable data, handler and context types for runtime protocol definitions. Keep literal schema inference and result checking strict.

## 0.23.3

### Patch Changes

- Include events that declare no data in the client message schema, so validating servers accept them.

## 0.23.2

### Patch Changes

- Declare every package imported by published code: `@enkaku/protocol` moves to `dependencies` in client, electron, react and standalone, `@enkaku/transport` moves to `dependencies` in protocol, and react and electron gain `react` and `electron` peer dependencies. Strict installs (isolated linker, no hoisting) no longer fail to resolve these from the published declarations.

## 0.23.1

## 0.23.0

### Minor Changes

- Adopt kokuin 0.7: `Server`, `serve` and `standalone` accept `crypto?: CryptoProvider`, used to verify message signatures and capability chains. Signature verification now defaults to strict `nobleCrypto`, so signatures accepted only under the previous ZIP-215 policy are refused. Identities, capabilities and verifier hooks passed to these packages use the kokuin 0.7 named-params APIs.

## 0.22.5

## 0.22.4

## 0.22.3

### Patch Changes

- Memoize `createClientMessageSchema()` and `createServerMessageSchema()` per protocol object and message type. Every `Server` built from the same protocol now reuses one compiled validator instead of recompiling the whole protocol with ajv.

## 0.22.2

## 0.22.0

### Minor Changes

- **Breaking:** raise the `@kokuin/token` floor to `^0.6.0` and `@kokuin/capability` to `^0.5.0`. No API these packages call changed, but `VerifyTokenHook` and the `methods` registry are kokuin types, so consumers sharing them must upgrade in step. Capability chains now accept grants from `did:kokuin:` management members (`mbr` claim); verifying those needs a `methods` registry whose controller resolver implements `resolveMember` — build it with a fresh `resolver.frozen()` per verification. A non-subject chain root without `mbr` now fails with `issuer should be subject`.

## 0.21.6

## 0.21.5

## 0.21.3

## 0.21.0

### Minor Changes

- **Breaking:** raise the `@kokuin/token` floor to `^0.4.0` and `@kokuin/capability` to `^0.2.2`. Two upstream breaks reach the wire:
  - A `did:peer:4` signer now embeds its long form in `iss` for any payload without a single string `aud`. Enkaku only sets `aud` when the client is given a `serverID`, so messages signed without one change shape. Pass `embedLongForm: false` to the identity to keep the short form.
  - Base64 decoding is canonical-only. A signature or token carrying a non-canonical base64url spelling now throws `Invalid base64url encoding` instead of verifying. Every encoder in this stack emits canonical output; only hand-built or third-party payloads are affected.

  No API these packages call changed. Consumers pinned to `@kokuin/token@0.2.x`/`0.3.x` must upgrade in step.

## 0.19.0

## 0.18.1

### Patch Changes

- Update OTel setup

## 0.18.0

### Minor Changes

- Split: deps rewired to @sozai/@kokuin, transports renamed, keystore types moved to @kokuin/token.
