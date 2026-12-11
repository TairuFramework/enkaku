---
'@enkaku/server': patch
---

Identify messages without jti by the SHA-256 digest of their signed input so changing a signature cannot bypass replay protection.
