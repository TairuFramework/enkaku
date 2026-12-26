---
"@enkaku/client": patch
"@enkaku/protocol": patch
---

Check replies against the protocol. `Client` accepts an optional `protocol` and then checks each result and each stream or channel value against the schema of the called procedure, after verifying the signature if `verifyReply` selects the call.

A reply that does not match fails only its own call with the new reason `EK09 INVALID_REPLY`, without text from the reply. The error data names the procedure and, if a schema refused the value, the first broken schema rule. An error reply without a valid code, reason and message fails in the same way. After a refused stream or channel value, the client also tells the server to stop, unless the transport was replaced. Values received earlier stay readable. A reply that is refused while the client is being disposed leaves the dispose reason in place.

With a `protocol`, `REPLY_UNKNOWN_TYPE` names the JavaScript type of an unknown reply type in its message and data, not its text. With a `protocol`, the client sends a request again with its identity document only for a valid error reply whose own code and reason are `EK06 DOCUMENT_MISSING`.

Without a `protocol`, the client does not check reply values.
