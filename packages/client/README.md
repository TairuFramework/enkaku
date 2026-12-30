# Enkaku client

## Installation

```sh
npm install @enkaku/client
```

## Request adapters

Use `RequestClient<Protocol>` for adapters that return ordinary promises.
`Client<Protocol>` satisfies this contract while its requests also expose cancellation and request metadata.

## Reply checks

`Client` accepts `protocol?: Protocol`. With it, the client checks each value before the caller gets it, against the schema of the called procedure: `result` for a result, `receive` for a stream or channel value.
Without it, the client passes values on unchecked.

```ts
const client = new Client<MyProtocol>({ transport, protocol })
```

The client takes its types from the transport, not from `protocol`. If you leave out the type argument of `Client`, give it to the transport:

```ts
const client = new Client({ protocol, transport: new ClientTransport<typeof protocol>({ url }) })
```

A refused reply fails its own call with `EK09 INVALID_REPLY`. Other calls and the connection continue.
The server may have run the request, so check the outcome before repeating a write.
The error data has the called `procedure` and, if a schema refused the value, the `schemaPath` of the first broken rule.
The error, the log and the span contain no text from the refused reply.

These replies are refused:

- a value that does not match the schema.
- no value, if the procedure declares a result. Without a `result` schema, the result is not checked.
- a stream value for a plain request.
- a value for a procedure that the protocol does not have. Error replies for it still reach the caller.
- an error reply without a valid code, reason and message.

A handler for a procedure with `result: { type: 'null' }` must return `null`. The client refuses its reply if it returns nothing.
The same applies to a schema that allows `null` next to other types.

When it refuses a stream or channel value, the client also sends an abort to the server, but not through a transport that has replaced the one of the call. The client treats a result or an error reply as the end of the call, so a refused one sends no abort. Values received before the refused one stay readable, then the readable ends with the error.
A refused reply after an abort keeps the abort reason, and one that arrives while the client is being disposed keeps the dispose reason.

With `verifyReply`, the client checks the value after the signature.
With a `protocol`, the client sends a request again with its identity document only for a valid error reply whose own code and reason are `EK06 DOCUMENT_MISSING`.
With a `protocol`, the message of `REPLY_UNKNOWN_TYPE` names the JavaScript type of an unknown reply type instead of quoting it.
Validators are built on first use and shared by clients of the same protocol object, so define the protocol once and do not change it after its first use. The client keeps using the validators it has built.
A schema is applied as written: with `additionalProperties: false`, the client refuses a reply in which a newer server sends a new field. Leave result schemas open if clients and servers are not upgraded together.

## Request IDs of replies

The client matches a reply to a call only if its request ID is a string.
Any other reply fires `lateReply` with `rid: '(invalid)'`, `procedure: null` and `terminal: 'unknown'`. The ID it came with is not logged.

## Reply verification

`Client` accepts `verifyReply: boolean | ((procedure: string) => boolean)`, disabled by default.
It requires a configured `serverID` and an already resolved signing identity satisfying `isSigningIdentity(identity)` from `@kokuin/token`.
Missing configuration, an unsigned identity, or a promised identity causes a synchronous constructor error, even with a predicate.
A `serverID` in the `did:peer:4` long form that cannot be decoded or is not canonical throws `EK02 INVALID_SERVER_ID`, also exported in `ClientErrors`.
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

`ServerAuthenticationError` extends `CodedError` and uses `EK09`.
`ServerAuthenticationReason` from `@enkaku/client` covers four reasons.

| Code | Reason | Meaning |
| --- | --- | --- |
| `EK09` | `REPLY_UNSIGNED` | The server reply has no signed envelope |
| `EK09` | `REPLY_INVALID_SIGNATURE` | Signature verification or identity resolution failed |
| `EK09` | `REPLY_IDENTITY_MISMATCH` | The verified signer differs from the configured server identity |
| `EK09` | `REPLY_UNBOUND` | The reply's `req` is missing or differs from the request challenge |

The error exposes `expected` and `actual` DIDs where known, and `cause` for verification failures.
`ServerAuthenticationErrorParams` describes its constructor options.
Authentication failures reject the selected request without closing the transport or failing other requests.
A valid error reply becomes a private `RequestError` with the original code, message and data.
An invalid code or missing reason produces `EK01` with reason `INVALID_ERROR_REPLY`.
The original code remains in `data.code`. With a `protocol`, it produces `EK09 INVALID_REPLY` without the original text.

`EK08` means the call did not run. `EK09` means check before retrying.

`EK02` means the server refused the message. Do not repeat it unchanged.
With authentication enabled, the server reports a refused `send` or `abort` locally and sends no reply if the message fails the signature, expiry, replay or owner check.
An error reply to a refused `send` fails the channel for the client. The handler may already have processed earlier messages.

Replay checks report `EK02 INVALID_MESSAGE_TIME` when the signed time is missing, too old or too far ahead.
After verifying the signature, the server reports `EK03 TOKEN_EXPIRED` if the message token is past its `exp`.
When a reply is allowed, the server sends it unsigned even when `signReply` is enabled.
An invalid signature or an expired capability still gives `EK04 ACCESS_DENIED`.
Replay checks report `EK09 REPLAY_DETECTED` for a duplicate. The first copy may have run.
A new client call generates a fresh `jti` and can run the handler again.
With `verifyReply`, an unsigned server error gives `EK09 REPLY_UNSIGNED`. A failed HTTP status or a 204 for a request gives `EK09 HTTP_OUTCOME_UNKNOWN` with the status in `data.status`.

`client.verifiedServerID` starts as `undefined` and becomes the normalised server DID after a verified result or error.
It updates before the request settles and clears whenever the transport is replaced, including reconnection.
Stale verification outcomes cannot update it or settle a newer call.

Verification proves possession of the expected signing key, with a reply bound to this request.
It provides no confidentiality and cannot detect a live relay forwarding requests and authentic replies.
Servers sharing one signing identity remain indistinguishable.

## Request failures

`RequestError` extends `CodedError`. Its `toJSON()` returns the code, message and data.
Both `ConnectionError` and `RequestTimeoutError` extend `RequestError`.

| Code | Reason | Meaning |
| --- | --- | --- |
| `EK08` | `CONNECTION_FAILED` | The call did not run. |
| `EK09` | `CONNECTION_LOST` | The transport received the call and the handler may have run. |
| `EK09` | `REPLY_UNKNOWN_TYPE` | The server replied to a request with a type that this client does not know. Data includes `type`. |
| `EK09` | `INVALID_REPLY` | The reply does not match the `protocol` given to the client. Data includes `procedure` and, if a schema refused the value, `schemaPath`. |
| `EK09` | `REQUEST_TIMEOUT` | The deadline expired. Data includes `procedure` and `timeoutMs`. |
| `EK10` | `CLIENT_CLOSED` | The client had already closed before the write. |

WARNING -- check the outcome before retrying an `EK09` failure. A retry could repeat a write.
After a transport failure, `client.signal.reason` reports `CONNECTION_FAILED` if the client closes.
Each pending call reports its own outcome. Caller abort reasons pass through unchanged.

Pending `sendEvent` calls reject when the transport fails.
An event reports `CONNECTION_FAILED` if the transport never opened or the client closed from transport loss before handoff.
After handoff, a shared failure reports `CONNECTION_LOST` unless the transport failed to open.
An event's own write can report a coded `RequestError` without a request ID.
Both `handleTransportError` and `handleTransportDisposed` can return a replacement transport.
After handoff, replacement can reject a pending event with `EK09` before its own write error arrives.
During signing, an event can use a replacement transport.
Deliberate `client.dispose()` leaves pending writes to finish and allows benign teardown errors to resolve.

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
