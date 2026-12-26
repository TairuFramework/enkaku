# Enkaku protocol

## Installation

```sh
npm install @enkaku/protocol
```

## Request-bound replies

Result payloads, with or without a value, and error payloads accept optional `req: string`, bounded to 128 characters.
For signed request replies, `req` contains the verified outer RPC request token's `jti`, rather than a capability or delegation challenge.
Signed replies carry the server issuer `iss` and issuance time `iat` within a signed token envelope.
The request ID `rid` still routes the reply. It does not replace the cryptographic request binding.

Legacy unsigned replies remain valid. Servers with reply signing disabled do not add `req`.
`createServerMessageSchema(protocol)` accepts both signed and unsigned envelopes by default.
Request procedures without a `result` definition contribute only a signed valueless result variant, requiring `req`.
Unsigned valueless request results and signed valueless request results without `req` remain invalid.
Stream and channel procedures without a `result` definition continue to omit that variant.
Older consumers using closed reply validators must upgrade before receiving payloads containing `req`.
Consumers selecting unsigned-only schemas reject signed envelopes even after upgrading.
Such consumers must accept signed envelopes before enabling server reply signing.
Accepting a signed envelope in a schema does not verify its signature - clients enable `verifyReply` for that check.

## Error replies

An error reply carries the request ID in `rid`, the category code in `code` and the exact reason in `data.reason`.
The `msg` field holds text for people. Use `EnkakuErrors.is(error, reason)` to check a specific Enkaku reason.

For calls with a reply, the server forwards an explicit `HandlerError` or a public coded error from a local registry.
The caller receives its code, message and data. The cause stays on the server.
All other handler exceptions, including rethrown peer errors, reach the caller as `EK01 HANDLER_FAILED` with the message `Handler execution failed`.

| Code | Enkaku reasons |
| --- | --- |
| `EK01` | `HANDLER_FAILED`, `INVALID_ERROR_REPLY` |
| `EK02` | `INVALID_MESSAGE`, `MESSAGE_TOO_LARGE`, `ENCRYPTION_REQUIRED`, `INVALID_MESSAGE_TIME` |
| `EK03` | `TOKEN_EXPIRED` |
| `EK04` | `ACCESS_DENIED` |
| `EK06` | `DOCUMENT_MISSING` |
| `EK07` | `CONTROLLER_LIMIT`, `HANDLER_LIMIT` |
| `EK08` | `CONNECTION_FAILED` |
| `EK09` | `CONNECTION_LOST`, `REQUEST_TIMEOUT`, `REPLY_UNKNOWN_TYPE`, `INVALID_REPLY`, `HANDLER_TIMEOUT`, `REPLAY_DETECTED` and the reply checks below |
| `EK10` | `REQUEST_ABORTED`, `CLIENT_CLOSED` |
| `EK11` | `NO_HANDLER` |

The table includes local client failures. The [HTTP transport](../http-fetch/README.md) defines additional reasons for HTTP responses.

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

### Reply authentication

`ServerAuthenticationError` extends `CodedError` and uses `EK09`.
`ServerAuthenticationReason` from `@enkaku/client` covers four reasons.

| Code | Reason | Meaning |
| --- | --- | --- |
| `EK09` | `REPLY_UNSIGNED` | The server reply has no signed envelope |
| `EK09` | `REPLY_INVALID_SIGNATURE` | Signature verification or identity resolution failed |
| `EK09` | `REPLY_IDENTITY_MISMATCH` | The verified signer differs from the configured server identity |
| `EK09` | `REPLY_UNBOUND` | The reply's `req` is missing or differs from the request challenge |

## Missing sender document

A client sends its full identity document in requests only until the server holds it. Events and the opening message of a stream or channel always carry it.
When the server lacks the sender’s document, it returns an unsigned error with code `EK06` and reason `DOCUMENT_MISSING`.
The client resends that request once with the full document. A second `DOCUMENT_MISSING` rejects the call with a `RequestError`.

The optional `doc` flag of a request says that the client holds the server's document, so the server can sign its reply with the short identity.
Servers from before this flag reject requests that carry it. Upgrade servers and clients together.
