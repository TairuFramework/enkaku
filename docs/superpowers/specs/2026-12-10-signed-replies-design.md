# Signed replies - design

Status: approach approved by the user (2026-12-10). Revised after Codex review round 1.

## Intent

An Enkaku client cannot tell which identity answered it. The `serverID` option only sets `aud` on the client's own signed requests. Every server reply is unsigned (`packages/server/src/safe-write.ts` always calls `createUnsignedToken`). The client resolves replies by `rid` without any check (`packages/client/src/client.ts` `#read`).

The first consumer is kumiai's hub client. It is configured with the hub's DID, and signs statements whose audience is that DID. Before it builds such statements, it must know that the server it talks to holds that DID's key. Other consumers want the same guarantee for selected procedures.

## Goals

- A server can sign its replies to selected request procedures under its DID.
- A client can require signed replies for selected request procedures. It rejects any reply that is unsigned, signed by another DID, or not bound to the request it answers.
- The client exposes the DID it has verified.
- Opt-in on both sides. With neither option set, wire and behaviour stay as today.

## Non-goals

- **Discovery.** The client verifies an expected DID, its configured `serverID`. It never learns an unknown server DID from a reply. A consumer obtains the DID from its own configuration.
- **A confidential channel.** A live relay can forward a request to the real server and return its signed reply. Signed replies prove that the server holds the key. They do not hide later traffic. Several servers that share one signing identity are deliberately indistinguishable.
- **Streams, channels and events in v1.** Only request procedures are covered. Stream and channel replies, terminal results and errors included, are never signed in v1. Events have no reply.
- **Response caching or idempotency.** A retried request can receive a bound replay error even though the first attempt ran (see HTTP below).

## Approaches considered

- **A. Challenge and signed server hello once per connection.** One round trip per connection. HTTP has no connection, so a hello authenticates one POST and says nothing about which backend answers the next. Rejected for that reason.
- **B. Signed replies, opted in per procedure.** Chosen. Each reply authenticates itself on every transport. The cost is one signature per opted reply.
- **C. A built-in `authenticate({nonce})` request.** It reserves a procedure name, and needs an exception in access control. Rejected.

## Design

### Options

Server:

```ts
signReply?: boolean | ((procedure: string) => boolean)
```

- Setting it requires a signing identity, `isSigningIdentity(identity)` from `@kokuin/token`. The constructor throws a typed error otherwise.
- It applies only to request procedures. `true` selects every request procedure. A predicate is called with the procedure name. Stream and channel procedures are never signed, whatever the predicate returns. The README says this in the option's documentation.

Client:

```ts
verifyReply?: boolean | ((procedure: string) => boolean)
```

- It requires `serverID` and a signing client identity. The constructor throws otherwise.
- `request(procedure)` with a selected procedure goes through verification.
- `createStream` and `createChannel` evaluate the same option with the procedure name. If it selects the procedure, the call throws locally before anything is written. With `true`, every stream and channel call throws. A client that needs streams uses a predicate.
- The client never infers the requirement from the reply. An unsigned reply to a selected request is a failure, whatever its content.

Client surface:

- `client.verifiedServerID: string | undefined`. It is set by the first verified reply on the current transport, result or error alike. It is set before that request settles. It clears on transport replacement.
- `ServerAuthenticationError extends Error`, with `code: 'unsigned' | 'invalid-signature' | 'identity-mismatch' | 'unbound'`. It also carries `expected` and `actual` DIDs where known.

### Binding

- A selected reply binds to the request's `jti`. The client generates a fresh, unpredictable `jti` for every selected request with `@sozai`/runtime cryptographic randomness, at least 128 bits. The plan verifies the current runtime ID source. It replaces that source for selected requests if it is not cryptographically random.
- The client records the `jti` of the token it actually writes on the request's controller, before writing.
- While a selected request is outstanding, a second request with the same caller-supplied `rid` is rejected locally. Today the newer controller silently overwrites the older one.
- The server signs a selected reply only for a request whose signature it verified, and only when that request carries a `jti`. It binds to the outer RPC token's `jti`, never to a capability or delegation token inside it. A request without a `jti` gets an unsigned reply, and the verifying client rejects that reply as `unsigned`.

### Wire

- A signed reply is a signed kokuin token. Its payload is today's `result` or `error` payload, plus a new optional `req: string` (max 128), holding the bound request's `jti`. `iss` is the server DID, and `iat` is set.
- `req` is added to the `result` schema variants, the `error` schema and the handwritten reply payload types (`packages/protocol/src/types/calls.ts`).
- **Compatibility boundary.** Today's client and the HTTP transport route replies without schema validation, so they accept signed replies. Older consumers that validate replies against the closed reply schemas reject `req`, and consumers that select unsigned-only schemas reject signed envelopes. Such consumers must upgrade before talking to a server that signs. A server that does not opt in never sends `req`.

### Server path

Signing happens at the write site. Each reply write carries immutable metadata about the request it answers: the procedure, the request's verified `jti`, and a flag saying the request's signature was verified. The metadata travels with the write call. It is never stored on the shared handler context, and never looked up by `rid`. A reply produced by some other message, such as an invalid frame that reuses an outstanding `rid`, therefore never inherits a binding.

Signing matrix, for a selected request procedure:

| Reply | Signed? |
|---|---|
| Schema validation failure before verification | no |
| Signature verification failure | no |
| Access denied after the signature verified (authorisation, audience) | yes |
| Replay rejection | yes |
| Encryption-policy error | yes |
| Invocation-hook failure | yes |
| Controller or handler limits, missing handler | yes, when raised after verification; otherwise no |
| Handler result, handler error, timeout | yes |
| Error answering an abort, final abort acknowledgement | yes, bound to the aborted request |

Verification and authorisation share one `try/catch` today (`server.ts` around l.713). They are split, so the verified state is known. The server keeps the verified snapshot `@kokuin/token` returns, and reads `jti` from it.

A signing failure (the signer throws) is a server write failure: it is reported through the existing `writeFailed` event, and no unsigned fallback is sent.

### Client path

For a selected request, every reply goes through these steps in order:

1. Reject as `unsigned` when the reply is not a signed token. This includes the transport-synthesised `EK_HTTP_REQUEST_FAILED`, which has no header at all.
2. Verify with `@kokuin/token` and use the returned verified payload. Reject as `invalid-signature` on failure.
3. Compare `normalizeDID(iss)` with `normalizeDID(serverID)`. `normalizeDID` maps the long form of a `did:peer:4` to its short form and leaves other DIDs as they are. Reject as `identity-mismatch` on a difference.
4. Check that `req` equals the recorded `jti`. Reject as `unbound` otherwise.
5. Verification is asynchronous. Before acting on the result, check that the transport is unchanged, the controller is still the one registered for this `rid`, and the request has not settled. If any check fails, drop the result silently: no state change, and the newer controller is left untouched.
6. On success, set `verifiedServerID`, then settle the request with the reply.

An authentication failure rejects that request with `ServerAuthenticationError` and removes its controller. It never just logs. It does not close the transport or touch other requests.

### HTTP

- A non-success response already synthesises `EK_HTTP_REQUEST_FAILED`. Step 1 rejects it as `unsigned`.
- A request answered with HTTP 204 leaves the request pending today. `http-fetch` turns a 204 for a `request` message into a synthesised failure, so the request settles: rejected as `unsigned` when verified, or failed as today otherwise.
- The peer-reset retry resends the same body with the same `jti`. If the first attempt ran but its response was lost, the retry gets a bound, signed replay error. If the first attempt is still in flight, the retry gets HTTP 409. Either way the execution outcome is unknown, and the README says so.

### Reconnect

`verifiedServerID` clears on transport replacement. Each selected reply is verified on its own, so no other state carries over.

## Consumer (kumiai) contract

Kumiai's hub client sets `verifyReply` for at least one request procedure, and forwards the option and `verifiedServerID` through its client wrappers. It exposes its chain capability only after a verified reply, with `audience` set to its configured `serverID` string. The kumiai hub compares proof audiences after DID normalisation, so the textual form of the configured DID does not matter. All of this is kumiai's work, done after this release.

## Tests the plan must include

- A signed reply resolves, and `verifiedServerID` matches when `serverID` is the long `did:peer:4` form and the server identity is the short form.
- Rejections, each with its own code: an unsigned reply, a reply signed by another identity, a missing or wrong `req`, a tampered payload, a replayed signed reply from an earlier request, and a synthesised HTTP failure.
- Each signed row of the matrix arrives as the original error, after verification. The two unsigned rows are rejected as `unsigned` for a selected request.
- A verified error sets `verifiedServerID` before the promise rejects.
- With a predicate, unselected procedures behave exactly as today.
- Simultaneous selected requests that complete in reverse order.
- Caller-supplied `rid` reuse: sequential reuse works, concurrent reuse is rejected locally.
- A signed request without `jti` gets an unsigned reply, and the client rejects it.
- A delegated or capability caller: the reply binds to the outer token's `jti`.
- An HTTP 204 for a request settles. A peer-reset retry after execution gets a bound replay error.
- Old validating schemas reject `req`, and upgraded schemas accept both kinds of reply.
- A valueless result.
- `createStream` and `createChannel` throw when selected, and work when not.
- A signer that throws produces `writeFailed`, with no unsigned reply.
- Verification that completes after an abort or a transport replacement changes nothing.
- Constructor errors: `signReply` without a signing identity, `verifyReply` without `serverID`, `verifyReply` without a client identity.
- HTTP fetch and serve, plus one socket or in-memory transport, all pass the same round trip.

## Left to the builder

- Narrowing the `identity` type when `signReply` is set.
- The exact shape of the per-write request metadata.
- Server constructor error class names, following existing Enkaku errors.

## Release

A changeset with minor intents for `@enkaku/protocol`, `@enkaku/server`, `@enkaku/client` and `@enkaku/http-fetch`. Publishing needs the user's approval. Kumiai then adopts the new range through its catalog.
