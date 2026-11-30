---
"@enkaku/server": patch
---

Observe channel and stream receive pipe rejections while handlers are running, preventing unhandled rejections on writable teardown. Preserve final drain behaviour.
