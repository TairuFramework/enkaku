# enkaku — hacks surfaced by the comment cleanup

The comment audit surfaced these existing issues for follow-up work.

Line numbers point to `9a024139`, the commit before the comment cleanup.

## website

- `website/docusaurus.config.ts:91`, `website/docusaurus.config.ts:92` — The website still has a template social card placeholder instead of a product image. — Provide a real Enkaku social card and configure the image.
- `website/sidebars.ts:17` — The existing stateful HTTP example is disabled in the sidebar. — Review and update the stateful HTTP guide, then expose it in navigation.

## server

- `packages/server/src/server.ts:227`, `packages/server/src/server.ts:228`, `packages/server/src/server.ts:229`, `packages/server/src/server.ts:230`, `packages/server/src/server.ts:231`, `packages/server/src/server.ts:232` — Queued control-message delivery catches unexpected errors but only logs them because the public error-event type cannot represent this path. — Define a typed control-message delivery failure event and emit it consistently from queued and immediate delivery.
- `packages/server/src/server.ts:1024`, `packages/server/src/server.ts:1025`, `packages/server/src/server.ts:1140`, `packages/server/src/server.ts:1141` — Control-message closures rely on payload casts after discriminant narrowing is lost. — Use typed control-message dispatch helpers whose inputs retain discriminated payload types without assertions.
- `packages/server/src/server.ts:1399`, `packages/server/src/server.ts:1400` — The unauthenticated constructor branch asserts a partial access-options shape instead of narrowing the options union. — Narrow ServerAccessOptions directly through its discriminant before validating the authentication settings.
- `packages/server/test/auth-ordering.test.ts:220` — The access-ordering test casts ProcedureAccessPayload to inspect a rid omitted from its public type. — Gate the test with a typed procedure or parameter discriminator, or expose a properly narrowed request payload in AllowContext.

## http-serve

- `packages/http-serve/src/index.ts:594`, `packages/http-serve/src/index.ts:595`, `packages/http-serve/src/index.ts:596`, `packages/http-serve/src/index.ts:597`, `packages/http-serve/src/index.ts:598` — The SSE buffer limit is named in bytes but measures UTF-16 code units, so non-ASCII frames exceed the advertised byte budget. — Measure each queued frame in UTF-8 bytes or encode frames before queueing.

## react

- `packages/react/src/stream.ts:79`, `packages/react/src/stream.ts:109` — Stream receive hooks discard the previous sink reference without cancelling its pipe, so old streams can continue updating replacement state. — Cancel each superseded pipe with an AbortController and guard sink updates by the current call.
- `packages/react/test/request.test.tsx:202` — The Suspense result test remains skipped because duplicate rendered result nodes break its query. — Isolate the render lifecycle, assert the intended Suspense result, and enable the test.
- `packages/react/test/stream.test.tsx:380`, `packages/react/test/stream.test.tsx:381`, `packages/react/test/stream.test.tsx:382`, `packages/react/test/stream.test.tsx:528`, `packages/react/test/stream.test.tsx:529`, `packages/react/test/stream.test.tsx:530` — Tests named for a null current call only check received values and never exercise clearing the call. — Rerender each receive hook with a null call and assert its state resets and its previous pipe is cancelled.
- `packages/react/test/stream.test.tsx:610`, `packages/react/test/stream.test.tsx:611` — The unmount cleanup test only checks a handler was called and never verifies stream cancellation or reference release. — Observe the call abort signal and reference disposal during unmount and assert cleanup completes.
