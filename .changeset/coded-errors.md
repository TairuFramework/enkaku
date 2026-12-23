---
"@enkaku/protocol": minor
"@enkaku/client": minor
"@enkaku/server": minor
"@enkaku/http-fetch": minor
"@enkaku/socket": minor
"@enkaku/transport": minor
"@enkaku/electron": minor
"@enkaku/http-serve": minor
"@enkaku/message": minor
"@enkaku/node-streams": minor
"@enkaku/react": minor
"@enkaku/standalone": minor
---

Report errors with shared categories and exact reasons. Clients and servers must upgrade together.

Report `EK03 TOKEN_EXPIRED` when the caller's signed message token has expired.
Keep `EK04 ACCESS_DENIED` for expired capabilities and invalid signatures.
Use Kokuin reasons to recognise failed delegations.

Kokuin's `TOKEN_VERIFY` span no longer records an error for an expired message token. Enkaku's own span still does.

With `verifyReply`, failed HTTP responses and a 204 for a request now give `RequestError` (`EK09 HTTP_OUTCOME_UNKNOWN`) with the status in `data.status`.
