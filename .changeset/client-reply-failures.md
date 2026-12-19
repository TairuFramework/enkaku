---
"@enkaku/client": patch
"@enkaku/http-fetch": patch
"@enkaku/http-serve": patch
---

Messages signed while the transport is replaced are signed again for the new transport. Malformed HTTP replies fail the request instead of leaving it pending, and replies that cannot be encoded return HTTP 500.
