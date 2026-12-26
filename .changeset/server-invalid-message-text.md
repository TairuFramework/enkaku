---
"@enkaku/server": patch
---

Report a message that does not match the protocol with the fixed text `Invalid protocol message` in the debug log, the validation span, the reply and the `error` of the `invalidMessage` event. The `error` has no `cause`: read the refused message from the `message` field of the event, and do not log it. For a procedure covered by `redactProcedures`, the debug log still has only the type, request ID and procedure, and the span still reads `Error details redacted`. A channel value for another procedure than its channel keeps its fixed `cause`.

Validation stops at the first broken rule of each message type. A message type that the protocol does not know is left out of log records about refused messages.
