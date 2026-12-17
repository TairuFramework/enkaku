# Enkaku client

## Installation

```sh
npm install @enkaku/client
```

## Request adapters

Use `RequestClient<Protocol>` for adapters that return ordinary promises.
`Client<Protocol>` satisfies this contract while its requests also expose cancellation and request metadata.

## Reply verification

`Client` accepts `verifyReply: boolean | ((procedure: string) => boolean)`, disabled by default.
It requires a configured `serverID` and an already resolved signing identity satisfying `isSigningIdentity(identity)` from `@kokuin/token`.
Missing configuration, an unsigned identity, or a promised identity causes a synchronous constructor error, even with a predicate.
Resolve promised identities before constructing the client.
`serverID` alone only sets the audience of outgoing signed requests. It does not authenticate replies.
Pass `crypto` to verify replies with another `@kokuin/crypto` provider, such as `@kokuin/crypto-napi`. The default is strict noble.

```ts
import { Client } from '@enkaku/client'

const client = new Client({
  transport,
  serverID,
  identity: await identityPromise,
  verifyReply: (procedure) => procedure === 'account/read',
})

const account = await client.request('account/read')
const updates = client.createStream('account/updates')
```

This predicate verifies the selected request while allowing the unselected stream.
`true` selects every request, but also causes stream and channel creation to throw locally before writing.
A predicate selecting a stream or channel causes the same refusal. Events have no reply to verify.
Client and server selections must agree for requests requiring verification.

For each selected request, the client generates a fresh challenge from 16 cryptographically random bytes, encoded as base64url in `jti`.
It verifies the reply signature, compares normalised server DIDs, and requires `req` to match the outgoing token's challenge.
An active request ID cannot be reused when either call requires verification.
Unselected calls retain their ordinary behaviour.

The exported `ServerAuthenticationError` extends `Error` and exposes these `code` values:

| Code | Constant | Meaning |
| --- | --- | --- |
| `EK11` | `ErrorCodes.REPLY_UNSIGNED` | The reply has no signed envelope, including transport-synthesised HTTP failures |
| `EK12` | `ErrorCodes.REPLY_INVALID_SIGNATURE` | Signature verification or identity resolution failed |
| `EK13` | `ErrorCodes.REPLY_IDENTITY_MISMATCH` | The verified signer differs from the configured server identity |
| `EK14` | `ErrorCodes.REPLY_UNBOUND` | The reply's `req` is missing or differs from the request challenge |

The error exposes `expected` and `actual` DIDs where known, and `cause` for verification failures.
`ServerAuthenticationErrorCode` from `@enkaku/protocol` is the code union.
`ServerAuthenticationErrorParams` describes its constructor options.
Authentication failures reject the selected request without closing the transport or failing other requests.
A verified error reply retains its original `RequestError` code, message and data.

`client.verifiedServerID` starts as `undefined` and becomes the normalised server DID after a verified result or error.
It updates before the request settles and clears whenever the transport is replaced, including reconnection.
Stale verification outcomes cannot update it or settle a newer call.

Verification proves possession of the expected signing key, with a reply bound to this request.
It provides no confidentiality and cannot detect a live relay forwarding requests and authentic replies.
Servers sharing one signing identity remain indistinguishable.

## Downstream Kumiai adoption

Forwarding `signReply`, `verifyReply` and the `verifiedServerID` getter through Kumiai wrappers remains downstream work.
Downstream callers must resolve promised signing identities before enabling `verifyReply`.
Kumiai versions with normalised proof-audience comparison accept any textual form of the DID.
Older versions require the hub's exact DID string as their audience.

## Smaller signed messages

`Client` accepts `omitSignedData?: boolean`, default `false`. Set it to `true` to omit only the
outer signed message's `data` field from requests, events, streams, channels, channel sends and
aborts. The signing identity's token and any nested capability tokens are preserved. Unsigned
messages are unchanged. The default preserves the existing wire output.

A signed message normally repeats its header and payload in base64url `data`. Omitting it saves
that duplicate text - around 57% of the JSON request body for a 1 MiB text payload. The receiver
rebuilds the signed text from the header and payload using Kokuin's canonical JSON encoding.
Built-in Kokuin signers use that encoding. A custom signer that signs different text will be
refused; there is no fallback. A peer in another language must produce the same canonical JSON
or keep `data`. Client and server can enable the option independently, provided the receiving
peer supports reconstruction when `data` is absent.

```typescript
const client = new Client<MyProtocol>({ transport, identity, serverID, omitSignedData: true })
```
