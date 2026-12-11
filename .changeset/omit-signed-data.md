---
"@enkaku/client": patch
"@enkaku/server": patch
---

Add opt-in `omitSignedData` to clients, servers and `serve()` to omit duplicate signed text from outgoing messages while preserving signed tokens and nested capabilities. Keep existing wire output by default.
