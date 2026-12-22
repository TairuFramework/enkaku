# Enkaku transport

## Installation

```sh
npm install @enkaku/transport
```

## Custom transports

Set the optional `openFailed` property to `true` only if the transport never opened.
If the transport opened or its state remains uncertain, omit the property or return `false`.
The client treats `true` as proof that the call did not run (`EK08`).
After handoff, a connection loss can mean `EK09`. Check the outcome before retrying.

## Per-message context

`TransportType<R, W>` supports an optional `getMessageContext(message: unknown): unknown` method.
Transports can expose local metadata for a received message without changing its serialised representation.
The server passes this metadata to the invocation hook as `InvocationContext.transport`.

The base `Transport` does not implement this optional method. Existing transports need no changes.
Custom transports can implement the method and return a more specific context type.
The server receives `undefined` when the method is absent.
Callers should narrow the returned `unknown` value before accessing its fields.

The HTTP server transport exposes the original HTTP request and optional SSE session metadata.
See the [HTTP server transport documentation](../http-serve/README.md) for its context and ownership APIs.

## Signed wire messages

External transports encode signed messages as compact Kokuin tokens, preserving their original signing bytes. Strings of exactly three nonempty base64url segments (`x.y.z`) are reserved for tokens, including on generic transports. Receivers restore token objects before RPC verification. Unsigned objects and other strings retain their existing encoding. Both peers must use this format.

Writers throw if a signed token's header or payload no longer matches its signing bytes. JSON-line write failures are reported and can close the connection. Sign a new token after modifying its contents.
