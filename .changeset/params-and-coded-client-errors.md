---
"@enkaku/client": patch
"@enkaku/http-fetch": patch
"@enkaku/server": patch
---

- `Client`: with `verifyReply`, a `serverID` in the `did:peer:4` long form that cannot be decoded or is not canonical now throws `INVALID_SERVER_ID` (`EK02`) from the constructor. Before, the client sent its requests and refused each verified reply with `REPLY_INVALID_SIGNATURE`. The new `ClientErrors` export defines the reason.
- `ClientTransport`: a broken event on the SSE session errors the readable with `HTTP_RESPONSE_UNREADABLE` (`EK09`). The message and `cause` stay the same.
- `@enkaku/server`: the internal access checks take one parameters object.
