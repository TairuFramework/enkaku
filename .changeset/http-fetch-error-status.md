---
"@enkaku/http-fetch": patch
---

A call that fails because of an HTTP error status has the message `Transport request failed with status <status>`, without the reason phrase of the server. Event messages and the call that opens the session are the exception: they fail through `ResponseError`, which keeps the reason phrase in its message.

The transport cancels the body of a response with an HTTP error status if no error exposes the response. With `cancelOnAbort`, it also cancels the body of a response that arrives after its call was cancelled.
