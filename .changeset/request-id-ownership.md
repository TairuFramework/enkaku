---
'@enkaku/server': patch
'@enkaku/http-serve': patch
'@enkaku/transport': patch
---

Protect running calls from duplicate request IDs and unauthorized send or abort errors. Reserve IDs for abandoned HTTP calls until the server finishes writing.
