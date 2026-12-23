# @enkaku/protocol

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
