---
'@enkaku/socket': patch
---

Drain incoming replies after half-closing a socket until the peer closes or the shutdown grace deadline expires.
Report peer EOF promptly and treat EPIPE or ECONNRESET during shutdown as readable completion, while preserving active-connection errors.
