---
"@enkaku/client": patch
---

Errors that the client makes itself keep the local mark of `@sozai/error`, so `match` and `isLocalError` recognise them. This covers `RequestError`, `ConnectionError`, `RequestTimeoutError` and `ServerAuthenticationError`. They stay private, and an error reply from the server is still not local.
