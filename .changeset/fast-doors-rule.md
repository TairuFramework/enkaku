---
"@enkaku/http-fetch": minor
---

Bound JSON replies and SSE events to configurable 16 MiB defaults with fatal UTF-8 decoding. Reject unreadable responses and default transport POSTs to redirect: error, with an explicit override.

Export ResponseLimitError, ResponseDecodingError, and UnreadableResponseError for typed failure handling. Callers needing larger responses or redirect following must configure those options explicitly.

Use the public bounded byte reader from @sozai/http-client for JSON replies, preserving its RESPONSE_TOO_LARGE error as the cause of ResponseLimitError. SSE bounding remains local.
