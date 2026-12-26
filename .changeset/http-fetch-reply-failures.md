---
"@enkaku/http-fetch": patch
---

A response body that cannot be used fails only the call of its request, and other calls on the transport continue. This covers a body that is not a valid message, exceeds `maxResponseBytes`, or has no request ID or the ID of another call, and a response that the runtime does not let the transport read.

The call fails with category `outcomeUnknown`: `EK09 HTTP_RESPONSE_TOO_LARGE` with `status` and `maxBytes` in the error data, or `EK09 HTTP_RESPONSE_UNREADABLE` with `status`. The errors contain no text from the response. From the moment the transport has the `abort` of a cancelled or timed out call, an unusable response to that call is not reported.

With `cancelOnAbort`, an `abort` cancels every in-flight request, stream and channel POST with its request ID, except the one that opens the shared event stream.

A reply in the response to an event message or an `abort` is ignored if it has the request ID of another call. An unusable response to an `abort` is ignored, opaque and status-0 ones included.

A broken event in the shared event stream, a failed session opening and an unusable response to an event message end the stream. The error is `ResponseLimitError` for one that is too large, `ResponseDecodingError` for invalid UTF-8 and `UnreadableResponseError` for a response that the runtime does not let the transport read. Content that is not a valid message gives an `Error` with the message `Failed to parse response`. The write of a session opening with an HTTP error status fails with `ResponseError`.
