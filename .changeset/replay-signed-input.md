---
'@enkaku/server': patch
---

Identify messages without jti by the SHA-256 digest of their signed input so changing a signature cannot bypass replay protection.

Use the verified token throughout authenticated abort and send handling so omitting data neither bypasses replay protection nor causes distinct messages to collide.
