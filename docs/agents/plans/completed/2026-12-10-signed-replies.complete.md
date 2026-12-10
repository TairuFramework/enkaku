# protocol + server + client + http-fetch: signed replies

**Status:** complete
**Date:** 2026-12-10
**Packages:** `@enkaku/protocol`, `@enkaku/server`, `@enkaku/client`, `@enkaku/http-fetch`

Origin: kumiai Spec H chain transport. The kumiai hub client signs proof statements whose audience is the hub's DID. Before it does, it must know that the server it talks to holds that DID's key. Before this change, `serverID` only set `aud` on the client's own signed requests, every server reply was unsigned, and the client resolved replies by `rid` without any check.

## What was built

- **Server `signReply?: boolean | ((procedure: string) => boolean)`.** Selected request replies, results and errors, are signed with the server identity. Signing needs `requireAuth`, because the challenge comes from the verified request token. Errors answering abort messages and `MESSAGE_TOO_LARGE` stay unsigned.
- **Client `verifyReply?: boolean | ((procedure: string) => boolean)`.**
  - For a selected request, the client generates the request `jti` from 16 random bytes.
  - It accepts only a reply signed by its configured `serverID` whose `req` equals that `jti`.
  - It needs a resolved signing identity at construction.
- **`req` reply field.** The optional payload field binds a signed result or error to the request token that it answers.
- **One completion gate.** Success and failure both pass `isCurrent` before they settle. A verified reply of an unexpected type is rejected as `unbound`. A verified abort acknowledgement settles the aborted call with the caller's reason.
- **`verifiedServerID`** is exposed after the first verified reply. Failures are `ServerAuthenticationError` with code `unsigned`, `invalid-signature`, `identity-mismatch` or `unbound`.
- **Schemas.** Generated server message schemas accept a valueless request result only as a signed, `req`-bound reply. Unsigned valueless request results stay invalid, as before. Stream and channel procedures without a result definition still omit a result variant.
- **http-fetch.** An HTTP 204 answer to a request is now `EK_HTTP_REQUEST_FAILED`, with or without the options. A peer-reset retry resends the identical body.
- **Tests:**
  - `packages/protocol/test/reply-binding.test.ts`.
  - `packages/server/test/signed-replies.test.ts`.
  - `packages/client/test/reply-selection.test.ts`, `reply-verification.test.ts`, `replay-claims.test.ts`.
  - `tests/integration/signed-replies.test.ts`, which runs over the direct and HTTP transports.
- Server, client and protocol READMEs, and one patch changeset for the four packages.

## Key design decisions

- **Signed replies, opted in per procedure.** Each reply authenticates itself on every transport, at the cost of one signature per opted reply. Two alternatives were rejected. A signed hello once per connection fails on HTTP, which has no connection. A built-in `authenticate` request reserves a procedure name and needs an access-control exception.
- **Requests only in v1.** Stream, channel and event replies are never signed.
- **No discovery.** The client verifies an expected DID, its `serverID`. It never learns an unknown server DID from a reply.
- **Not a confidential channel.** A live relay can forward a request and return the real server's signed reply. Several servers sharing one identity are deliberately indistinguishable.
- **The challenge is pinned by the client.** The client keeps the `jti` it generated, independently of what the signer returns, so a signer cannot substitute a challenge and allow replay.
- **The handler message stays as received.** It is rebuilt from the verified snapshot without verification metadata, so the RPC envelope schema is unchanged.
- **Canonical peer DID check.** `@kokuin/token` 0.8.2 does not publish `validatePeer4LongForm`, so the client checks canonical form by `decodePeer4` followed by an `encodePeer4` round trip.
- **Opt-in, non-breaking.** With neither option set, wire and behaviour stay as before, except the HTTP 204 fix.

## Follow-on

- kumiai adopts the release for its hub client chain capability, with an authenticated audience.
