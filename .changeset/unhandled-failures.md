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

Keep serving a connection after a message that cannot be handled. The server reports it with `invalidMessage` and answers the call with `EK02 INVALID_MESSAGE`.

Close the client when `handleTransportDisposed` or `handleTransportError` throws, so that pending calls fail.

Log errors from event listeners and Electron port handlers instead of leaving them as unhandled rejections.

Finish `dispose()` of clients, servers and transports when a `disposing` listener throws. The error is logged.

Log messages of an unknown type on a server without a `protocol`.
