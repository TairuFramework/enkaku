---
"@enkaku/protocol": patch
"@enkaku/server": patch
"@enkaku/client": patch
"@enkaku/http-fetch": patch
---

Add opt-in request reply signing with server `signReply` and client `verifyReply`.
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
