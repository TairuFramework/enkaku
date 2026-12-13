---
'@enkaku/http-serve': patch
---

Bound the total received request body bytes held by each HTTP server bridge with maxBufferedBodyBytes.
The default budget is the larger of 64 MiB and four times maxRequestBodySize.
Count arriving chunks, refuse excess bodies immediately with HTTP 503, and release bytes after handover or refusal.
Cancel stalled bodies with HTTP 408 after requestTimeoutMs without a chunk, and cancel readers on client abort or disposal.
