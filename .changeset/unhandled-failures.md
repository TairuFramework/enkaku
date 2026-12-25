---
'@enkaku/client': patch
'@enkaku/electron': patch
'@enkaku/http-fetch': patch
'@enkaku/http-serve': patch
'@enkaku/node-streams': patch
'@enkaku/protocol': patch
'@enkaku/server': patch
'@enkaku/transport': patch
---

Fail a request with `EK09 REPLY_UNKNOWN_TYPE` when the server replies with a type that the client does not know. The request no longer waits forever. Streams and channels log the reply and continue.

Keep serving a connection after a message that cannot be handled, held or released. The server reports a message that it cannot handle with `invalidMessage` and answers its call with `EK02 INVALID_MESSAGE`.

Close the client when `handleTransportDisposed` or `handleTransportError` throws, so that pending calls fail.

Log errors from event listeners and Electron port handlers instead of leaving them as unhandled rejections. Logged listener errors, failed reads and failed disposals follow the redaction settings of the server. A transport logs only the event and the error name of a failing listener.

Keep the original error of a failed read when a `readFailed` listener throws.

Reply to a request that fails after authentication with the same signing metadata as other refusals. The call ends once that reply is sent, so a closing input or a second request with the same ID waits for it.

Keep the connection error of a failed write when a `writeFailed` listener throws.

Fail the Electron renderer client when its port handler fails, instead of leaving it waiting. When the renderer and the main process both use this version, other clients of the same process name are not affected, and each client gets the port created for it. With an earlier version on one side, clients that wait at the same time are handled as before.

Finish `dispose()` of clients, servers and transports when a `disposing` listener throws. The error is logged.

Log messages of an unknown type on a server without a `protocol`.
