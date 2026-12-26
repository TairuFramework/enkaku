# @enkaku/electron

## 0.24.2

### Patch Changes

- For a message that cannot be decoded, the transport logs only the fixed text `Invalid transport message dropped`.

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
  - @enkaku/client@0.24.0
  - @enkaku/protocol@0.24.0
  - @enkaku/server@0.24.0
  - @enkaku/transport@0.24.0

## 0.23.5

### Patch Changes

- Carry signed RPC messages as compact Kokuin tokens at all external transport boundaries, preserving exact signed bytes without duplicating the payload. Restore token objects before dispatch and retain unsigned message encoding. This wire format requires a coordinated peer upgrade.

  At external boundaries, strings matching exactly three nonempty base64url segments (`x.y.z`) are reserved for compact signed tokens, including on generic transports. Other strings and unsigned objects are unchanged. Malformed compact input is rejected and reported by the receiving transport.

  Writers validate supplied signing bytes against the current header and payload. Mutating either after signing makes the writer throw; JSON-line pipelines report the write failure and may close the connection. Sign a new token after changing its contents.

  Custom JSON-line decoders accept text only (`FromJSONLinesOptions.decode`); no direct object decoder exists in that API. Compact input therefore requires re-stringifying the restored token for a custom decoder. The default path avoids this round trip. Preload bridges forward wire values unchanged; main and renderer transports own encoding and decoding.

## 0.23.4

### Patch Changes

- Emit `requestWritten`, `requestTimeout` and `lateReply` events, so observers can measure write latency, see a request's effective timeout budget, and detect replies that arrive after a timeout. Packages that depend on `@enkaku/client` are released with it, so their published range includes the new events.

## 0.23.3

## 0.23.2

### Patch Changes

- Declare every package imported by published code: `@enkaku/protocol` moves to `dependencies` in client, electron, react and standalone, `@enkaku/transport` moves to `dependencies` in protocol, and react and electron gain `react` and `electron` peer dependencies. Strict installs (isolated linker, no hoisting) no longer fail to resolve these from the published declarations.

## 0.23.1

## 0.23.0

### Patch Changes

- Updated dependencies:
  - @enkaku/client@0.23.0
  - @enkaku/server@0.23.0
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
  - @enkaku/client@0.22.0
  - @enkaku/server@0.22.0
  - @enkaku/transport@0.22.0

## 0.21.6

## 0.21.5

## 0.21.3

## 0.21.1

### Patch Changes

- Updated dependencies:
  - @enkaku/client@0.21.1

## 0.21.0

### Patch Changes

- Updated dependencies:
  - @enkaku/client@0.21.0
  - @enkaku/server@0.21.0
  - @enkaku/transport@0.21.0

## 0.19.0

### Patch Changes

- Updated dependencies [2b7949c]
  - @enkaku/transport@0.19.0
  - @enkaku/client@0.19.0
  - @enkaku/server@0.19.0

## 0.18.1

### Patch Changes

- Update OTel setup
- Updated dependencies
  - @enkaku/transport@0.18.1
  - @enkaku/client@0.18.1
  - @enkaku/server@0.18.1

## 0.18.0

### Minor Changes

- Split: deps rewired to @sozai/@kokuin, transports renamed, keystore types moved to @kokuin/token.

### Patch Changes

- Updated dependencies
  - @enkaku/transport@0.18.0
  - @enkaku/client@0.18.0
  - @enkaku/server@0.18.0
