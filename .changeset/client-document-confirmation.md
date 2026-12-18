---
"@enkaku/client": patch
---

Keep announcing the client's identity document until the server has answered a request successfully, so concurrent first requests cannot arrive before the server knows the identity. The client announces it again after its transport is replaced.
