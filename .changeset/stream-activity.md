---
"@enkaku/client": patch
"@enkaku/http-fetch": patch
"@enkaku/http-serve": patch
"@enkaku/transport": patch
---

HTTP servers advertise the SSE heartbeat interval when enabled. Clients expose the last receive time and advertised interval through `streamActivity`, including reads that carry only a heartbeat.
