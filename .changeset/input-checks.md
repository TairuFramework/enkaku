---
"@enkaku/client": patch
"@enkaku/http-fetch": patch
---

`@enkaku/http-fetch` checks that each event of the shared event stream is a message with a payload and a string request ID. Any other event ends the stream, as an event that is not valid JSON does.

When a server asks for the identity document of the client, `Client` signs its request again only if the header and payload of the signed data are JSON objects. Otherwise the request fails with `ConnectionError`.
