# Enkaku HTTP client transport

## Installation

```sh
npm install @enkaku/http-fetch
```

## Request cancellation

`ClientTransport` and `createTransportStream` accept `cancelOnAbort`, which defaults to `false`.
When enabled, an outgoing `abort` message cancels every in-flight request, stream and channel POST with that rid, including its response body read.
It also skips a cancelled stream/channel open POST waiting for the SSE session or an earlier open.
The abort POST is still sent, and other calls remain usable.

The first stream/channel open establishes the shared SSE connection using only the transport's disposal signal.
Per-rid cancellation never cancels that connection.
Disposing the transport cancels its in-flight POSTs with either option value.

On React Native/Expo, the transport requires `AbortSignal.any`.
A polyfill is planned in `@sozai/runtime-expo`.

## Connection resets

A POST that fails with a peer reset (`ECONNRESET`, `EPIPE` or undici's `UND_ERR_SOCKET`) is retried once.
This recovers from a pooled keep-alive socket the server already closed, for example after it restarted on the same port.
If the retry rejects, the transport preserves the first reset. The client reports `EK09` with reason `CONNECTION_LOST`.
The retry sends the identical serialised body, including the original request ID, signature and `jti`.
With replay protection, a retry after a lost signed request reply can return `EK09` with reason `REPLAY_DETECTED`.
When the server signs this error reply, it binds the reply to the original challenge.
The first request may have run.
A retry while the original request is still executing receives HTTP 409 for its duplicate request ID.
Without replay protection, a retry can execute the handler again.
Applications must reconcile uncertain outcomes before repeating operations that cannot safely run twice.

## Connection failures

Only the first fetch for a request, stream, channel or event can produce `EK08` with reason `CONNECTION_FAILED`.
The transport requires proof that no connection opened and that redirect handling excludes `follow`.
WARNING -- never hide an earlier attempt inside a custom `fetch`.
An internal retry can report a connection failure after the server already handled the request, invalidating the `EK08` guarantee.
Only the affected call receives this code. `EK08` means the call did not run.
If the client reports `EK09`, check the outcome before retrying.

- `ENOTFOUND`, `EAI_AGAIN` and `UND_ERR_CONNECT_TIMEOUT` in the cause chain prove connection failure.
- `ECONNREFUSED`, `EHOSTUNREACH` and `ENETUNREACH` require `syscall: 'connect'`.
- An `AggregateError` must contain at least one entry. Every entry must prove connection failure.

Other fetch rejections produce `EK09` with reason `CONNECTION_LOST`.
These include refused channel sends, refusals with `redirect: 'follow'` and typical browser and React Native failures.

## Request responses

The transport synthesises an error reply for failed HTTP responses and for a request that receives 204.
An unverified request rejects with `RequestError`. Its `data` contains `reason` and `status`.
The exported `HTTPTransportErrors` registry defines these reasons.

A failed status after a followed redirect gives `EK09` with reason `HTTP_OUTCOME_UNKNOWN`.
Even if the final server returns 404, the first server already received the call.
The same rule applies to failed statuses after a peer reset retry or on a channel `send`.
The error retains the actual HTTP status in `data.status`.
The following table covers other responses.

| HTTP status | Code | Reason |
| --- | --- | --- |
| 401 | `EK03` | `HTTP_UNAUTHENTICATED` |
| 403 | `EK04` | `HTTP_DENIED` |
| 404 | `EK05` | `HTTP_NOT_FOUND` |
| 429 | `EK07` | `HTTP_LIMITED` |
| 408, 409, 499, 204 for requests and failures outside 4xx | `EK09` | `HTTP_OUTCOME_UNKNOWN` |
| Other 4xx | `EK02` | `HTTP_INVALID` |

`EK02` means the server refused the message. Do not repeat it unchanged.
If the server refuses a `send` with an HTTP error status, the channel fails for the client. The handler may already have processed earlier messages.
The error message names the status and leaves out the reason phrase of the server. The transport cancels the body of the response, or destroys it if a custom `fetch` returns a Node stream.

For events and SSE session failures, `ResponseError` extends `CodedError` and retains the original `response` with its unread body. Its message includes the reason phrase of the server, and the client passes it on to the event or the call that opened the session.
The transport leaves that body to the caller. Disposing the transport or its client ends the body.
The transport includes the opening call's request ID for SSE failures. The client removes it from the error data.

For requests selected by `verifyReply`, every failed HTTP status and a 204 reject with `RequestError` (`EK09 HTTP_OUTCOME_UNKNOWN`). The status remains in `data.status` because a proxy may have responded after the handler ran.
An unsigned server reply in a successful HTTP response still gives `ServerAuthenticationError` (`EK09 REPLY_UNSIGNED`).
Stream, channel and event acknowledgements retain their existing 204 handling.

## Unusable responses

A response that cannot be used as the reply to its request fails only that call. Other calls on the transport continue.
The call fails with `RequestError`, with or without `verifyReply`. The handler may have run, so the category is `outcomeUnknown`:

| Reason | Cause | `data` |
| --- | --- | --- |
| `EK09 HTTP_RESPONSE_TOO_LARGE` | The body exceeds `maxResponseBytes` | `status`, `maxBytes` |
| `EK09 HTTP_RESPONSE_UNREADABLE` | The body cannot be read to its end, is not UTF-8 or JSON, has no message payload, or has no request ID or another one | `status` |
| `EK09 HTTP_RESPONSE_UNREADABLE` | An opaque, opaqueredirect, error-type or status-0 response | `status` |

An unusable response to a channel `send` fails the channel, as an HTTP error status does.
An unusable response to an `abort` message, opaque ones included, is ignored.
From the moment the transport has the `abort` of a cancelled or timed out call, an unusable response to that call is not reported.
A reply to an `abort` that has another request ID is ignored too.
These errors contain no text from the response.

An event message has no request ID. An unusable response to it errors the readable, and a reply with a request ID is ignored.
A broken event on the shared SSE session, which includes one without a message payload or a string request ID, or an unreadable response when opening that session, also errors the readable.
For a broken event, that error is `EK09 HTTP_RESPONSE_UNREADABLE` with the parsing failure as its `cause`.

## Response limits

`ClientTransport` and `createTransportStream` accept these options:

| Option | Default | Scope |
| --- | --- | --- |
| `maxResponseBytes` | 16 MiB (16,777,216 bytes) | Each JSON response body |
| `maxEventBytes` | 16 MiB (16,777,216 bytes) | Each SSE event on the shared session |
| `redirect` | `'error'` | Every transport POST, including SSE connections and retries |

The 16 MiB defaults accommodate batch replies and snapshots while bounding buffering before JSON parsing.
Applications exchanging larger messages can raise either limit explicitly.
Both limits require positive safe integers. They cannot be disabled with `Infinity`.
These are byte limits, not total JavaScript heap limits or limits on queued decoded messages.
Collection lengths and nesting depth remain the consumer schema's responsibility.

JSON bodies are bounded by `readResponseBytes` from `@sozai/http-client`, then decoded once with fatal UTF-8 validation before `JSON.parse`.
An oversized `content-length` rejects before reading. Missing or understated lengths cannot bypass the body bound.
The body limit counts bytes supplied by Fetch, after any content decoding.

SSE uses one continuous fatal UTF-8 decoder, including line delimiters.
The event bound includes all wire bytes between blank lines: fields, comments, BOM bytes, and line delimiters.
CRLF counts as two bytes, including when split across chunks. Each event resets the bound, permitting long-lived sessions.
A CR waits for the next byte or EOF, so an optional LF is checked before event dispatch.
A leading BOM-only line is conservatively counted towards the following event.
The existing `maxBufferSize` parser option remains an additional character-based bound.

An oversized JSON body fails its call with `HTTP_RESPONSE_TOO_LARGE`.
An oversized SSE event, or an oversized response to an event message, errors the readable with `ResponseLimitError` (`kind` and `maxBytes` getters).
For a response to an event message, its `cause` is the original Sozai `HTTPClientError` with code `SZ02` and reason `RESPONSE_TOO_LARGE`.
Limit rejection initiates cancellation without awaiting it.
Malformed UTF-8 in these two cases gives `ResponseDecodingError`, preserving the decoder error as `cause`.
SSE failures cancel the response reader and follow the existing disconnect path.
Both errors and their `ClassNameParams` constructor types are exported.

Set `redirect: 'follow'` or `redirect: 'manual'` explicitly to override the default redirect policy.
Opaque, opaqueredirect, error-type, and status-0 responses are refused before parsing.
When opening the SSE session or sending an event message, both the send and the readable fail with `UnreadableResponseError`.
This exported error accepts `UnreadableResponseErrorParams` and exposes the original `response`.

Signed response bodies and SSE data use compact token strings; receivers restore token objects before client verification. See the [signed wire format](../transport/README.md#signed-wire-messages) for the reserved `x.y.z` string rule and post-signing mutation errors.
