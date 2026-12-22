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

## Reply authentication error codes

`ErrorCodes` includes these client-side reply authentication failures. The server also uses `EK11` with reason `NO_HANDLER` for missing handlers.
`ServerAuthenticationErrorCode` is the union of these four values, derived from `ErrorCodes`.

| Code | Constant | Meaning |
| --- | --- | --- |
| `EK11` | `ErrorCodes.REPLY_UNSIGNED` | The reply has no signed envelope, including transport-synthesised HTTP failures |
| `EK12` | `ErrorCodes.REPLY_INVALID_SIGNATURE` | Signature verification or identity resolution failed |
| `EK13` | `ErrorCodes.REPLY_IDENTITY_MISMATCH` | The verified signer differs from the configured server identity |
| `EK14` | `ErrorCodes.REPLY_UNBOUND` | The reply's `req` is missing or differs from the request challenge |

## Missing sender document

A client sends its full identity document in requests only until the server holds it. Events and the opening message of a stream or channel always carry it.
When the server lacks the sender’s document, it returns an unsigned error with code `EK06` and reason `DOCUMENT_MISSING`.
The client resends that request once with the full document. A second `DOCUMENT_MISSING` rejects the call with a `RequestError`.

The optional `doc` flag of a request says that the client holds the server's document, so the server can sign its reply with the short identity.
Servers from before this flag reject requests that carry it. Upgrade servers and clients together.
