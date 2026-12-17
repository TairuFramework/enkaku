---
"@enkaku/transport": patch
"@enkaku/http-fetch": patch
"@enkaku/http-serve": patch
"@enkaku/socket": patch
"@enkaku/node-streams": patch
"@enkaku/message": patch
"@enkaku/electron": patch
---

Carry signed RPC messages as compact Kokuin tokens at all external transport boundaries, preserving exact signed bytes without duplicating the payload. Restore token objects before dispatch and retain unsigned message encoding. This wire format requires a coordinated peer upgrade.

At external boundaries, strings matching exactly three nonempty base64url segments (`x.y.z`) are reserved for compact signed tokens, including on generic transports. Other strings and unsigned objects are unchanged. Malformed compact input is rejected and reported by the receiving transport.

Writers validate supplied signing bytes against the current header and payload. Mutating either after signing makes the writer throw; JSON-line pipelines report the write failure and may close the connection. Sign a new token after changing its contents.

Custom JSON-line decoders accept text only (`FromJSONLinesOptions.decode`); no direct object decoder exists in that API. Compact input therefore requires re-stringifying the restored token for a custom decoder. The default path avoids this round trip. Preload bridges forward wire values unchanged; main and renderer transports own encoding and decoding.
