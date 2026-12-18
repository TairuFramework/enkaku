---
'@enkaku/client': patch
---

A pending `identity` that rejects before the client sends anything no longer surfaces as an unhandled rejection. Calls made afterwards still fail with the identity's error.
