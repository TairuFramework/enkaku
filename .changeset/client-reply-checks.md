---
"@enkaku/client": patch
"@enkaku/protocol": patch
---

Check replies against the protocol. `Client` accepts an optional `protocol` and then checks each result and each stream or channel value against the schema of the called procedure, after verifying the signature if `verifyReply` selects the call.

A reply that does not match fails only its own call with the new reason `EK09 INVALID_REPLY`, without text from the reply. The error data names the procedure and the first broken schema rule. An error reply without a valid code, reason and message fails in the same way. For a stream or channel, the client also tells the server to stop, and values received earlier stay readable.

Without a `protocol`, the client behaves as before.
