---
"@enkaku/client": patch
---

`Client` matches a reply to a call only if its request ID is a string. A reply with any other ID, or without one, fires `lateReply` with `rid: '(invalid)'`.
