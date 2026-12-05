---
"@enkaku/client": patch
"@enkaku/server": patch
"@enkaku/protocol": patch
---

Allow callers to opt into waiting for server handler cleanup before settling aborted requests, streams, and channels, preserving the caller's abort reason. Send a single terminal cancellation error after aborted handlers settle while preserving Close behavior. Default abortCleanupTimeout to zero for immediate settlement, and bound opt-in cleanup waits with a positive value. Settle immediately on transport closure, disposal, or request timeout while still notifying the server, and define the terminal cancellation code in the protocol.
