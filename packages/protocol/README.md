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
`createServerMessageSchema(protocol)` accepts both signed and unsigned envelopes by default, including valueless request results.
Compared with earlier versions, request procedures without a `result` definition now contribute a valueless result variant.
This allows schema validation of signed valueless request replies; the schema builder has no signing or verification options, so the variant is also present when those options are disabled.
Stream and channel procedures without a `result` definition continue to omit that variant.
Older consumers using closed reply validators must upgrade before receiving payloads containing `req`.
Consumers selecting unsigned-only schemas reject signed envelopes even after upgrading.
Such consumers must accept signed envelopes before enabling server reply signing.
Accepting a signed envelope in a schema does not verify its signature - clients enable `verifyReply` for that check.
