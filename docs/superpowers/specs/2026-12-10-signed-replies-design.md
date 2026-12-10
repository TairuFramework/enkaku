# Signed replies - design

Status: approved approach (user, 2026-12-10). Ready for Codex review.

## Intent

An Enkaku client cannot tell which identity answered it. The `serverID` option only sets `aud` on the client's own signed requests. Every server reply is unsigned (`packages/server/src/safe-write.ts` always calls `createUnsignedToken`). The client resolves replies by `rid` without any check (`packages/client/src/client.ts` `#read`).

The first consumer is kumiai's hub client. It signs statements whose audience is the hub DID. It must learn that DID as an authenticated fact, from a reply the hub signed, before it builds such statements. Other consumers want the same guarantee for selected procedures.

## Goals

- A server can sign its replies for selected procedures under its DID.
- A client can require signed replies for selected procedures. It rejects any reply that is unsigned, signed by another DID, or not bound to the request it answers.
- The client exposes the DID it has verified.
- Opt-in on both sides. With neither option set, the wire and behaviour stay as they are today.

## Non-goals

- A confidential channel. A live relay can still forward a request to the real server and return its signed reply. Signed replies prove that the server holds the key. They do not hide later traffic.
- Signing `receive` frames of streams and channels in v1. Only request procedures (`result` and `error` replies) are covered. The option rejects stream and channel procedures at construction.
- Signing events. Events have no reply.
- Changes to HTTP 204 responses, SSE heartbeats, bridge errors, or the locally synthesised `EK_HTTP_REQUEST_FAILED`. None of these can carry server identity. A client that requires a signed reply treats them as failures for that request.

## Approaches considered

- **A. Challenge and signed server hello once per connection.** One round trip per connection, no per-message cost. HTTP has no connection, so the hello authenticates one POST and says nothing about which backend answers the next. Rejected on that ground.
- **B. Signed replies, per-procedure opt-in.** Chosen. Each reply authenticates itself, which suits every transport, HTTP included. Cost is one signature per opted reply.
- **C. A built-in `authenticate({nonce})` request returning a signed proof.** Reserves a procedure name. Needs an access-control exception, because the audience check refuses callers before the server's DID is known.

## Design

### Options

Server:

```ts
signReply?: boolean | ((procedure: string) => boolean)
```

- Setting it requires a signing identity: `isSigningIdentity(identity)` from `@kokuin/token`. The constructor throws a typed error otherwise. The params type narrows `identity` to `SigningIdentity` when `signReply` is set, where TypeScript allows it.
- `true` signs replies of every request procedure. A function is evaluated per procedure name.
- Naming a stream or channel procedure, directly or through `true`, is not an error. Their frames stay unsigned in v1. The client side refuses to require them (below).

Client:

```ts
verifyReply?: boolean | ((procedure: string) => boolean)
```

- Requires `serverID`. The verified issuer must equal `serverID` after DID normalisation (`@kokuin/token` normalisation, the same one the server uses for `aud`).
- Requires a signing client identity. The reply binds to the request's `jti`, and only signed requests carry one.
- Calling `request` for a procedure that `verifyReply` selects, with a stream or channel procedure name, is refused locally (v1 scope).
- The client never infers the requirement from the reply. An unsigned reply to a selected procedure is a failure, whatever its content.

Client surface:

- `client.verifiedServerID: string | undefined` - set after the first verified reply on the current transport, cleared on `transportReplaced`.
- `ServerAuthenticationError extends Error` with `code: 'unsigned' | 'invalid-signature' | 'identity-mismatch' | 'unbound'`, plus `expected` and `actual` DIDs where known.

### Wire

- A signed reply is a signed kokuin token. Its payload is today's `result` or `error` payload, plus a new optional field `req: string` (max 128), the `jti` of the request it answers. `iss` is the server DID. `iat` is set.
- The `result` and `error` payload schemas are closed (`additionalProperties: false`). Both gain `req` as an optional property. Old clients that validate replies accept the new field only after upgrading. A server sends `req` only when it signs, so an old client never sees `req` from a server that does not opt in.
- The server copies `jti` from the verified incoming request into `req`. When the request was unsigned (authentication disabled, or no client identity), the server does not sign the reply, because there is nothing to bind to. It replies unsigned as today, and the client's own preconditions make that a failure only for clients that require verification.

### Server path

- Signing happens where replies are written today (`safeWrite`). The handler context carries the request `jti` and the procedure name for request handlers.
- Access-denied and handler errors for a selected procedure are signed too, because an unsigned error is the downgrade path.
- Errors raised before the procedure is known, or before the request is verified, stay unsigned. The client rejects them as `unsigned` for a selected procedure.

### Client path

For a request whose procedure `verifyReply` selects:

1. The reply must be a signed token. Otherwise reject with `unsigned`.
2. Verify the signature with `@kokuin/token` verification. Use the returned verified payload, never the raw message. On failure, reject with `invalid-signature`.
3. Compare the normalised `iss` with the normalised `serverID`. On mismatch, reject with `identity-mismatch`.
4. Check `req` equals the `jti` the client put on this request. On mismatch or absence, reject with `unbound`.
5. Only then resolve or reject the request with the reply. Set `verifiedServerID` on success.

A failed check rejects that request only. It neither closes the transport nor affects other requests. A caller that wants to stop can do so.

`lateReply` handling, tombstones and `rid` routing stay as they are. Verification runs after the controller lookup, so a reply for an unknown `rid` is dropped as today.

### Reconnect

`verifiedServerID` clears on transport replacement. Every selected reply is verified on its own, so no other state carries over.

### Compatibility

- Server without `signReply`: unchanged.
- Client without `verifyReply`: unchanged. A signed reply from an opted server is accepted as today, because `rid` routing reads `payload.rid` from both token kinds.
- Client with `verifyReply`, server without `signReply`: selected requests fail with `unsigned`. This is fail-closed, never a silent downgrade.

## Tests the plan must include

- A signed reply to a selected procedure resolves, and `verifiedServerID` equals the server DID in another textual form of the same key.
- An unsigned reply, a reply signed by another identity, a reply with a wrong or missing `req`, and a reply signed with a tampered payload are each rejected with their own code.
- A signed access-denied error and a signed handler error are delivered as the original error, after verification.
- A predicate selects some procedures and not others. Unselected procedures behave exactly as today.
- A replayed signed reply from an earlier request is rejected as `unbound`.
- Constructor errors: `signReply` without a signing identity, `verifyReply` without `serverID`, `verifyReply` without a client identity.
- HTTP fetch and serve, plus one in-memory or socket transport, all pass the same signed-reply round trip.
- `verifiedServerID` clears on `transportReplaced`.

## Left to the builder

- Exact type narrowing for `identity` when `signReply` is set.
- Where to carry `jti` and the procedure name in the handler context.
- Error class names for the server-side constructor error, following existing Enkaku errors.

## Release

A changeset with minor intents for `@enkaku/protocol`, `@enkaku/server` and `@enkaku/client`, plus any transport that needs changes. Publishing needs the user's approval. Kumiai then adopts the new range through its catalog.
