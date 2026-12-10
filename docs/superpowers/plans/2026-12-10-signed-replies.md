# Signed Replies Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Authenticate selected request replies against the configured server DID, binding each reply to its originating request.

**Architecture:** Carry verified request metadata through individual server writes and sign only eligible request replies. Generate secure client challenges and verify replies before an ownership-checked completion gate settles requests. Preserve existing behaviour except request responses with HTTP 204, which must fail instead of hanging.

**Tech Stack:** TypeScript, Vitest, pnpm, `@kokuin/token`, `@kokuin/capability`, `@sozai/async`, `@sozai/codec`, `@sozai/schema`, Enkaku transports.

**Spec:** `docs/superpowers/specs/2026-12-10-signed-replies-design.md` - binding authority, including its signing matrix and consumer contract.

## Global Constraints

- Work inside this Enkaku worktree on `feat/server-auth`. Kokuin and Sozai sibling sources are read-only.
- Use `type`, `Array<T>`, `#private` fields, and a single params object for functions with 3+ parameters.
- Use `ID`/`DID` casing. Add no code comments, explicit `any`, or generated-file edits.
- Prefer `@sozai` utilities. Add no packages, internal-access hacks, module mocking, or unrelated refactors.
- Use British spelling and ` - ` rather than an em dash in prose.
- Keep signing and verification opt-in. Cover requests only. Never sign stream/channel results or errors.
- Require `isSigningIdentity(identity)` for `signReply`, and configured `serverID` plus an already resolved signing identity for `verifyReply`.
- When `verifyReply` is enabled, refuse promised identities with a synchronous constructor error. Downstream callers resolve the identity first.
- Generate selected request `jti` values using 16 bytes from `crypto.getRandomValues`, encoded as base64url.
- Bind signed replies to the verified outer RPC token's `jti`, never a capability/delegation token or a lookup by `rid`.
- Carry immutable metadata per write. Never store current request metadata on shared handler context.
- Apply one completion gate to successful and failed verification. Stale outcomes change nothing.
- Publish no packages during execution. This planning session changes only this Markdown file and makes no commits.
- Future task commits include both trailers shown below. They are instructions for implementation, not authorisation to commit this plan.

## Review Focus

1. A caller mutates a request during asynchronous authorisation: binding and execution must use the verified snapshot (Task 2).
2. An unauthenticated transport override handles a signed frame: selection alone must never attest an unverified signature (Task 2).
3. Two reply verifications race for one request: only the first current outcome may settle or change identity state (Task 4).
4. A caller supplies a non-signing or promised identity: verification setup must fail synchronously and preserve option-off compatibility (Task 3).
5. An invalid frame reuses an active request ID: its error must not inherit that request's verified metadata (Task 2).

---

## Source map and execution checks

Existing paths below were checked against this branch. New files are explicitly marked Create. No source line numbers are needed.

- `packages/protocol/src/schemas/server.ts` owns both result variants and the RPC error payload. `schemas/error.ts` owns procedure error definitions, not RPC envelopes.
- `packages/protocol/src/types/calls.ts` owns handwritten result/error payload types.
- `packages/server/src/server.ts` owns validation, outer verification, authorisation, replay, policy, invocation, limits, timeout, and abort handling.
- `packages/server/src/safe-write.ts` owns token creation and write failure reporting.
- `packages/server/src/handlers/request.ts`, `src/utils.ts`, and `src/types.ts` own execution and its final abort acknowledgement.
- `packages/client/src/client.ts` owns message creation, the controller map, read routing, abort settlement, and both transport replacement paths.
- `packages/http-fetch/src/index.ts` owns synthetic errors, 204 handling, and same-body peer-reset retries.
- Existing examples: server `test/verify-token-hook.test.ts`, `test/peer4-handshake.test.ts`, and `test/controller-timeout.test.ts`.
- Existing examples: client `test/replay-claims.test.ts`, `test/stale-read-loop.test.ts`, and `test/embed-long-form.test.ts`.
- Existing transport examples: `tests/integration/http-transport.test.ts` and `tests/integration/client-server.test.ts`.
- Kokuin references: `/Users/paul/dev/yulsi/kokuin/packages/token/src/token.ts`, `src/identity.ts`, and `src/did.ts`.
- Sozai reference: `/Users/paul/dev/yulsi/sozai/packages/codec/src/index.ts` exports `toB64U(bytes: Uint8Array): string`.

Every core package has `test:types` and `test:unit` scripts. Use package filters before `run`, avoiding the stale root command example in `docs/agents/development.md`.
The root `package.json` has no `test:unit` script. `tests/integration/package.json` has only `test`, which runs Vitest.
Every Vitest run below is paired with type checking. Run both commands even during the expected-failure step.
Rebuild workspace exports with `pnpm run build` after upstream tasks, before downstream tests consume changed package exports.

Implementation choices resolving details left open by the spec:

- Use exported `ReplySigningIdentityError extends Error` for invalid server signing configuration.
- Preserve `ClientParams`' promised identities when verification is off. When enabled, require an already resolved `SigningIdentity` synchronously.
- Return the normalised verified issuer from `verifiedServerID`. Compare normalised DIDs without replacing the configured audience string.
- Evaluate predicates once per outgoing call. Treat `false` as disabled and functions as enabled configuration requiring identity checks.
- Use synchronous local `Error` throws for duplicate active IDs and selected stream/channel calls. These occur before registration or writes.
- Preserve transport-level `accessRules: false`. Replies on that path stay unsigned because outer verification was bypassed.

### Task 1: Add request binding to protocol reply schemas and types

**Files:**
- Modify: `packages/protocol/src/schemas/server.ts`
- Modify: `packages/protocol/src/types/calls.ts`
- Create/Test: `packages/protocol/test/reply-binding.test.ts`

**Interfaces:**
- Consumes: existing `createServerMessageSchema(protocol, type?)`, message-schema helpers, and `ResultReplyPayload<Value>`/`ErrorReplyPayload<Code, Data>`.
- Produces: optional `req?: string` on handwritten result/error payloads and `{ type: 'string', maxLength: 128 }` in both result variants and error schemas.

- [ ] **Step 1: Write feature tests and regression guards.**

Use real tokens and `createValidator`/`isType`. Include these named cases and assertion fragments:

Feature assertions expected to fail first:

| Test | Assertions |
| --- | --- |
| `accepts bound and legacy result and error replies` | `expect(isType(upgraded, reply)).toBe(true)` for signed and unsigned envelopes, with and without `req` |
| `accepts a valueless bound result` | `expect(isType(upgradedValueless, reply)).toBe(true)` with no `val` |
| `bounds the request binding` | 128 characters accepted, 129 and non-string values rejected |
| `exposes optional bindings in handwritten types` | `expectTypeOf<ResultReplyPayload<string>['req']>().toEqualTypeOf<string | undefined>()`, likewise for errors |

Regression guards expected to pass before implementation:

| Test | Assertions |
| --- | --- |
| `preserves the old validator compatibility boundary` | Capture a minimal closed pre-change payload schema as a local fixture. `expect(isType(oldValidator, withReq)).toBe(false)` and legacy replies pass |
| `keeps unsigned-only envelope validation explicit` | `expect(isType(unsignedOnly, signedReply)).toBe(false)` |

Use the valueless result helper directly and the public aggregate schema with a procedure lacking `result`.
If aggregate validation omits that variant, include it in `createServerMessageSchema` rather than leaving valueless replies unvalidated.

- [ ] **Step 2: Run tests to verify failure.**

Run `pnpm --filter @enkaku/protocol run test:types` and `pnpm --filter @enkaku/protocol run test:unit test/reply-binding.test.ts`.
Expected: regression guards pass. Feature assertions fail because `req` type/schema support is missing.

- [ ] **Step 3: Implement the optional binding.**

Add `req` to RPC result/error schemas and handwritten types. Keep `receive` and procedure error definitions unchanged.

- [ ] **Step 4: Run tests to verify success.**

Run `pnpm --filter @enkaku/protocol run test:types` and `pnpm --filter @enkaku/protocol run test:unit`.
Expected: both pass, including all existing schemas.

- [ ] **Step 5: Commit.**

Stage only this task's files. Commit with this message and trailers:

```text
feat(protocol): support request-bound replies

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo
```

### Task 2: Sign server replies using verified per-write metadata

**Files:**
- Modify: `packages/server/src/server.ts`
- Modify: `packages/server/src/safe-write.ts`
- Modify: `packages/server/src/types.ts`
- Modify: `packages/server/src/handlers/request.ts`
- Modify: `packages/server/src/utils.ts`
- Modify: `packages/server/src/error.ts`
- Modify: `packages/server/src/index.ts`
- Create/Test: `packages/server/test/signed-replies.test.ts`

**Interfaces:**
- Consumes: Task 1 reply types, `verifyToken({ token, ...options })`'s returned snapshot, `isSigningIdentity`, and `SigningIdentity.signToken`.
- Produces: `ServerBaseParams.signReply?: boolean | ((procedure: string) => boolean)` and exported `ReplySigningIdentityError`.
- Produces: internal `ReplyMetadata = { procedure: string; signatureVerified: boolean; jti?: string }`, frozen when captured.
- Produces: `ReplyWriteOptions = { rid?: string; reply?: ReplyMetadata }` for `HandlerContext.send(payload, options?)`.
- Produces: `SafeWriteParams` additions `reply?: ReplyMetadata`, `identity?: SigningIdentity`, and `signReply?: boolean | ((procedure: string) => boolean)`.
- Produces: `handleRequest({ context, message, reply }: HandleRequestParams<Protocol, Procedure>): Error | Promise<void>`.
- Produces: optional `reply?: ReplyMetadata` on `ExecuteHandlerParams` and `sendTimeout?: () => Promise<void>` on `RequestController`.

- [ ] **Step 1: Write feature tests and regression guards.**

Use direct transports, real signatures, configured public hooks and limits, and `verifyToken` on observed replies.
For every signed row, assert `isSignedToken(reply)`, verified `req === outerJti`, server issuer, and integer `iat`.
For errors, additionally assert the original `code`, `msg`, and `data` survive verification.

Feature assertions expected to fail first:

| Test | Trigger and assertions |
| --- | --- |
| `requires a signing server identity` | Missing identity and `{ id }` identity throw `ReplySigningIdentityError`, through `Server` and `serve` |
| `signs selected results and valueless results` | Both result shapes verify and preserve their values or absence |
| `signs post-verification failures` | Table: denied authorisation and wrong audience (`ACCESS_DENIED`), replay (`REPLAY_DETECTED`), encryption (`ENCRYPTION_REQUIRED`), invocation rejection (custom code), unexpected invocation throw (`HANDLER_ERROR`), controller limit (`CONTROLLER_LIMIT`), handler limit (`HANDLER_LIMIT`), missing handler (`HANDLER_ERROR`), handler throw (`HANDLER_ERROR`), timeout (`TIMEOUT`) |
| `binds capability replies to the outer token` | Give inner capability and outer RPC distinct `jti` values. `expect(verified.payload.req).toBe(outerJti)` |
| `uses the verified snapshot after authorisation yields` | Pause an access predicate, mutate the original token payload, release it. Binding and handler input retain verified values |
| `does not inherit metadata from a colliding invalid frame` | Hold a verified request. Send invalid frame with its `rid`. Invalid reply is unsigned, eventual original result binds correctly |
| `signs the original execution abort acknowledgement` | Abort an executing request as its authenticated owner. Original final `REQUEST_ABORTED` verifies against original `jti` |
| `reports signing failure without an unsigned fallback` | Supply a legitimate identity implementation whose `signToken` throws. `expect(writeFailed.error).toBe(cause)` and captured write count is zero |

Regression guards expected to pass before implementation:

| Test | Trigger and assertions |
| --- | --- |
| `leaves pre-verification failures unsigned` | Schema failure (`INVALID_MESSAGE`), bad outer signature (`ACCESS_DENIED`), oversized frame (`MESSAGE_TOO_LARGE`): `expect(isSignedToken(reply)).toBe(false)` and no `req` |
| `does not bind a signed request without jti` | Valid signed outer request lacking `jti` receives unsigned reply with no `req` |
| `never signs errors answering abort messages` | Table: unsigned abort, invalid signature, replayed abort, wrong owner. Each reply is unsigned with no `req` |
| `keeps unselected and long-lived replies unsigned` | Predicate false, option absent/false, stream/channel result and error with `true` or true predicate: no signature or `req` |
| `does not attest bypassed authentication` | `server.handle(transport, { accessRules: false })` receives signed frame but replies unsigned |

Drive timeout deterministically using fake timers plus handler-start barriers.
For abort tests, keep execution pending until the abort-message error is observed, then release the handler.

- [ ] **Step 2: Run tests to verify failure.**

Run `pnpm --filter @enkaku/server run test:types` and `pnpm --filter @enkaku/server run test:unit test/signed-replies.test.ts`.
Expected: regression guards pass. Feature assertions fail because option/error types are missing and eligible replies remain unsigned.

- [ ] **Step 3: Implement verified metadata propagation and signing.**

Validate signing configuration in the constructor. Thread signer and selection through `handleMessages` into `safeWrite`.
Split outer verification from authorisation. Replace subsequent request processing with the returned snapshot before authorisation, replay, hooks, and execution.
Capture request-only metadata after verification, before authorisation. Pass it explicitly through policy, hook, limit, missing-handler, and execution writes.
Change affected helpers with 3+ parameters to named params objects, including the process/handler callback boundary carrying metadata.
The request handler receives the verified message and metadata through that callback, rather than closing over the original message.

Keep metadata absent for validation, oversized frames, failed verification, bypassed authentication, and abort/send messages.
Pass captured metadata into `executeHandler` result, error, and final abort acknowledgement writes.
Capture a `sendTimeout` closure on the original request controller. The timer invokes that closure with its original metadata.
Retain existing unsigned timeout handling for stream/channel controllers. Never fetch binding metadata by `rid` or from shared context.

Within `safeWrite`'s existing failure boundary, sign only selected metadata with verified signature and present `jti`.
Sign `{ ...payload, req: reply.jti, iat: Math.floor(Date.now() / 1000) }` using the configured identity.
Otherwise create the existing unsigned token without `req`. Signing exceptions emit `writeFailed` and never trigger an unsigned fallback.

- [ ] **Step 4: Run tests to verify success.**

Run `pnpm --filter @enkaku/server run test:types` and `pnpm --filter @enkaku/server run test:unit`.
Expected: matrix, lifecycle, existing safe-write, and authentication tests pass.

- [ ] **Step 5: Commit.**

Stage only this task's files. Commit with:

```text
feat(server): sign selected verified request replies

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo
```

### Task 3: Add client selection, secure challenges, and controller collision guards

**Files:**
- Modify: `packages/client/src/client.ts`
- Modify: `packages/client/package.json`
- Modify: `pnpm-lock.yaml`
- Create/Test: `packages/client/test/reply-selection.test.ts`

**Interfaces:**
- Consumes: `SigningIdentity`, `isSigningIdentity`, and `toB64U` from `@sozai/codec`.
- Produces: `ClientParams.verifyReply?: boolean | ((procedure: string) => boolean)`.
- Produces: controller fields `verifyReply: boolean` and `requestJti?: string`.
- Produces: `#assertAvailableID({ rid, verifyReply }: AssertAvailableIDParams): void` shared by request/stream/channel registration.
- Produces: `#write(params: WriteParams<Protocol>): Promise<void>`, replacing positional internal arguments with a named params object.

- [ ] **Step 1: Write feature tests and regression guards.**

Feature assertions expected to fail first:

| Test | Assertions |
| --- | --- |
| `requires configured server and signing identity for verification` | Missing `serverID`, missing identity, non-signing identity, and promised identity throw synchronously when verification is enabled |
| `uses independent 128-bit request challenges` | With deterministic runtime IDs, captured selected `jti` matches `/^[A-Za-z0-9_-]{22}$/`, decodes to 16 bytes, differs across requests, and never uses runtime IDs |
| `rejects concurrent mixed-verification IDs in either order` | Selected then unselected and reverse both throw locally. Captured writes and original ownership remain unchanged |
| `rejects stream and channel collisions with selected requests` | Both calls throw before registration/write. Original request remains usable |
| `rejects selected requests colliding with streams or channels` | Existing unselected long-lived call remains usable, selected request writes nothing |
| `allows sequential reuse of selected IDs` | Settled selected `rid` can be reused |
| `refuses selected streams and channels before writes` | `true` and selecting predicate throw for each API. False predicate permits both APIs |

Regression guards expected to pass before implementation:

| Test | Assertions |
| --- | --- |
| `preserves promised identities when verification is disabled` | Option absent/false still signs outgoing requests after identity resolution |
| `preserves unselected collisions` | Two unselected calls retain current behaviour |
| `leaves unselected token creation unchanged` | Runtime-generated signed claims and unsigned option-off envelopes retain existing shapes |

- [ ] **Step 2: Run tests to verify failure.**

Run `pnpm --filter @enkaku/client run test:types` and `pnpm --filter @enkaku/client run test:unit test/reply-selection.test.ts`.
Expected: regression guards pass. Feature assertions fail because verification options and collision guards are missing.

- [ ] **Step 3: Implement call selection and challenge recording.**

Require a resolved signing identity whenever `verifyReply` is enabled. Preserve existing promised identities on the disabled branch.
Evaluate selection before registration. Reject duplicate active IDs when either controller requires verification.
Use bound signed replies in these tests, keeping the suite compatible with Task 4 verification.
For selected requests, override runtime challenge generation using `toB64U(crypto.getRandomValues(new Uint8Array(16)))`.
Record the resulting signed token's actual `payload.jti` on its captured owner before `safeWrite` can expose a reply.
Do not overwrite that binding when writing an abort. Keep unselected message creation unchanged.
Add `@sozai/codec: catalog:` as a client dependency. Update only the corresponding lockfile resolution with `pnpm install --lockfile-only`.

- [ ] **Step 4: Run tests to verify success.**

Run `pnpm --filter @enkaku/client run test:types` and `pnpm --filter @enkaku/client run test:unit`.
Expected: selection, existing replay claims, and controller lifecycle tests pass.

- [ ] **Step 5: Commit.**

Stage only this task's files. Commit with:

```text
feat(client): select verified calls and protect request bindings

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo
```

### Task 4: Verify client replies through one completion gate

**Files:**
- Modify: `packages/client/src/client.ts`
- Modify: `packages/client/src/error.ts`
- Modify: `packages/client/src/index.ts`
- Create: `packages/client/src/reply-verification.ts`
- Create/Test: `packages/client/test/reply-verification.test.ts`

**Interfaces:**
- Consumes: Task 3 captured controller selection and `requestJti`.
- Produces: exported `ServerAuthenticationError extends Error` with `code`, `expected?: string`, and `actual?: string` getters.
- Produces: `ServerAuthenticationErrorParams = { code: 'unsigned' | 'invalid-signature' | 'identity-mismatch' | 'unbound'; expected?: string; actual?: string; cause?: unknown }`.
- Produces: `client.verifiedServerID: string | undefined` getter backed by `#verifiedServerID`.
- Produces: internal `ReplyVerificationOutcome = { verified: true; serverID: string; payload: UnknownReplyPayload } | { verified: false; error: ServerAuthenticationError }`.
- Produces: `verifyServerReply({ message, serverID, requestJti }: VerifyServerReplyParams): Promise<ReplyVerificationOutcome>`.
- Produces: `completeReplyVerification({ outcome, isCurrent, onVerified, onFailure }: CompleteReplyVerificationParams): Promise<void>`.
  `outcome` is a promise. `isCurrent(): boolean`, `onVerified(outcome): void`, and `onFailure(error): void` are internal callbacks.

- [ ] **Step 1: Write the failing tests.**

Use genuine signed replies and direct transports for public behaviour. Test the internal completion helper directly with `defer` promises for deterministic races.
Force short peer4 issuers with a legitimate signer wrapper passing `embedLongForm: false`, so the test covers first-contact document resolution.

| Test | Assertions |
| --- | --- |
| `verifies normalised peer4 identities` | Long configured DID and short server issuer resolve. `expect(client.verifiedServerID).toBe(normalizeDID(serverID))` before resolution observers run |
| `sets identity before rejecting a verified error` | In rejection observer, original `RequestError` code/data survive and verified identity is already set |
| `classifies reply authentication failures` | Unsigned and headerless synthetic error -> `unsigned`. Valid other signer -> `identity-mismatch`. Missing/wrong `req` -> `unbound`. Tampered payload/signature -> `invalid-signature` |
| `reports identity-mismatch metadata` | Valid reply from another signer rejects `ServerAuthenticationError` with `code === 'identity-mismatch'`, `expected === normalizeDID(serverID)`, and `actual === normalizeDID(otherSigner.id)` |
| `enforces authentication failure precedence` | Table of overlapping failures: unsigned envelope with wrong issuer and missing `req` -> `unsigned`; tampered signed reply with wrong issuer and wrong `req` -> `invalid-signature`; valid other signer with wrong `req` -> `identity-mismatch`; valid expected signer with wrong `req` -> `unbound` |
| `records the token actually written` | A legitimate custom signer returns a different `jti`. Reply bound to that written token resolves, reply bound to the generated candidate rejects `unbound` |
| `rejects a previous signed reply after sequential ID reuse` | Same `rid`, new `jti`, old signed reply -> `unbound` |
| `resolves simultaneous requests in reverse order` | Each result matches its own challenge. Both resolve and identity is set |
| `isolates failed authentication from other requests` | Failed request rejects once, another succeeds, transport remains open, and failed `rid` can be reused |
| `keeps unselected replies on the legacy path` | Unsigned result/error accepted under false predicate. `verifiedServerID` remains undefined |
| `clears verified identity on either transport replacement path` | Dispose handler and error handler replacements each clear identity before new calls complete |
| `drops late verification outcomes` | Cross success/failure with abort, transport replacement, and sequential `rid` reuse. `expect(onVerified).not.toHaveBeenCalled()` and likewise `onFailure` |
| `allows only the first current verification outcome` | Two deferred outcomes compete. After first settles, second cannot reject, resolve, delete, or replace identity |
| `does not let an unsigned abort-message error impersonate an acknowledgement` | Pending selected request receives unsigned error sharing its `rid`: authentication rejects as `unsigned`, never original signed server error |

For completion tests, model captured transport identity, controller object identity, and settled state independently.
After each stale outcome, complete the replacement request normally to prove its registration survived.
Cover public abort and replacement while real verification is pending, alongside deterministic helper tests.

- [ ] **Step 2: Run tests to verify failure.**

Run `pnpm --filter @enkaku/client run test:types` and `pnpm --filter @enkaku/client run test:unit test/reply-verification.test.ts`.
Expected: absent authentication error/getter and unchecked routing fail.

- [ ] **Step 3: Implement verification and gated settlement.**

Check signed envelope status first, safely handling missing headers. Then call `verifyToken` and use only its returned snapshot.
For a configured long peer4 DID, derive its document with `validatePeer4LongForm(serverID)` from `@kokuin/token`.
Pass a local `DIDResolver` to verification, returning that document only for its matching short DID.
This verifies a short-form issuer on first contact without rewriting signed claims or adding public resolver options.
The document establishes key resolution only. Identity state still requires a verified, bound reply.
Compare `normalizeDID(iss)` with `normalizeDID(serverID)`, then compare `req` with the recorded challenge.
Reject missing recorded challenges as `unbound`. Enforce failure precedence: `unsigned`, `invalid-signature`, `identity-mismatch`, then `unbound`.
For identity mismatch, attach normalised configured and verified issuer DIDs as `expected` and `actual`. Attach DIDs only where known.
Keep helper exports internal to their module, outside the package barrel.

Capture controller and transport before awaiting verification. Process selected replies asynchronously without blocking routing of other replies.
Use one completion helper for every outcome. Its gate checks current transport, captured map owner, and unsettled state.
Also discard outcomes after abort has begun, including when `abortCleanupTimeout` temporarily retains the controller.
On verified success, set identity before settling with the verified payload. Preserve valueless results and original server errors.
On failure, reject with `ServerAuthenticationError` and remove only the captured owner. Widen controller rejection input to `Error`.
Never let authentication failures fall into the existing log-only catch. Never dispose the transport or abort other calls.
Clear identity in both replacement branches before emitting `transportReplaced`.

- [ ] **Step 4: Run tests to verify success.**

Run `pnpm --filter @enkaku/client run test:types` and `pnpm --filter @enkaku/client run test:unit`.
Expected: authentication, delayed outcomes, and existing abort/transport diagnostics pass.

- [ ] **Step 5: Commit.**

Stage only this task's files. Commit with:

```text
feat(client): authenticate bound replies before settlement

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo
```

### Task 5: Settle HTTP 204 request responses

**Files:**
- Modify: `packages/http-fetch/src/index.ts`
- Create/Test: `packages/http-fetch/test/request-no-content.test.ts`

**Interfaces:**
- Consumes: existing `createTransportStream` synthetic `EK_HTTP_REQUEST_FAILED` payload path.
- Produces: synthetic request failure for `res.status === 204 && msg.payload.typ === 'request'`, retaining `rid` and `data.status`.

- [ ] **Step 1: Write feature tests and regression guards.**

Feature assertions expected to fail first:

| Test | Assertions |
| --- | --- |
| `synthesises request failure for 204` | Inject fetch returning 204. Read `{ typ: 'error', rid, code: 'EK_HTTP_REQUEST_FAILED', data: { status: 204 } }` |

Regression guards expected to pass before implementation:

| Test | Assertions |
| --- | --- |
| `preserves non-request 204 acknowledgements` | Event, abort, send, and existing-session stream/channel acknowledgements enqueue no synthetic error |
| `retains non-success synthetic failures` | A 503 response still enqueues its original synthetic error |

Use a subsequent normal reply as an ordering barrier to assert absence of extra acknowledgement messages.

- [ ] **Step 2: Run tests to verify failure.**

Run `pnpm --filter @enkaku/http-fetch run test:types` and `pnpm --filter @enkaku/http-fetch run test:unit test/request-no-content.test.ts`.
Expected: regression guards pass. The request 204 feature assertion fails because no reply arrives within the bounded test.

- [ ] **Step 3: Implement request-only 204 synthesis.**

Extend the existing failure branch with the request-only 204 condition. Preserve abort and SSE acknowledgement handling and same-body retries.

- [ ] **Step 4: Run tests to verify success.**

Run `pnpm --filter @enkaku/http-fetch run test:types` and `pnpm --filter @enkaku/http-fetch run test:unit`.
Expected: 204, cancellation, concurrent sends, and response limit tests pass.

- [ ] **Step 5: Commit.**

Stage only this task's files. Commit with:

```text
fix(http-fetch): fail request replies with no content

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo
```

### Task 6: Verify authenticated round trips across transports (integration gate)

**Files:**
- Create/Test: `tests/integration/signed-replies.test.ts`

**Interfaces:**
- Consumes: Tasks 1-5 public APIs, `DirectTransports`, HTTP `ClientTransport`, and HTTP `ServerTransport.fetch`.
- Produces: the same signed request contract exercised over direct in-memory transport and HTTP fetch/serve.

- [ ] **Step 1: Implement the local transport fixture alongside the integration tests.**

This task is an integration verification gate for behaviour implemented in Tasks 1-5, without a red/green phase.
Implement a local named `createSignedReplyContext({ transportKind, ...options }): Promise<SignedReplyContext>` fixture contract.
Use it for table-driven direct/HTTP cases. Its return type exposes client, server events, captured frames, and async disposal.
Construct real signing identities and access rules for both transports. Use HTTP `ServerTransport.fetch` through an injected fetch adapter.
Use server events and deferred handlers as barriers.

| Test | Assertions |
| --- | --- |
| `authenticates the same round trip over direct and HTTP transports` | Both resolve selected value and valueless results, normalise long/short peer4 DIDs, and set identity before settlement |
| `preserves signed server failures through client verification` | Exercise every signed matrix case from Task 2. Client observes original code/msg/data, never `ServerAuthenticationError`, and identity is set |
| `rejects pre-verification server failures as unsigned` | Schema, outer signature, and `MESSAGE_TOO_LARGE` cases each reject `{ code: 'unsigned' }` |
| `rejects replies to signed requests lacking jti` | Public transport adapter re-signs outgoing request without `jti`. Server reply is unsigned and client rejects `unsigned` |
| `authenticates delegated callers using the outer binding` | Capability has a different challenge. Observed signed `req` equals outer RPC challenge, request resolves |
| `settles HTTP failures and no-content replies` | 503 and 204 selected requests reject `ServerAuthenticationError` with `unsigned`. Unverified 204 rejects `RequestError` with `EK_HTTP_REQUEST_FAILED` |
| `returns a bound replay error after a lost HTTP response` | Fetch adapter awaits completed server execution, discards its response, then throws `{ code: 'ECONNRESET' }`. Retry body is byte-identical, handler runs once, client gets verified `REPLAY_DETECTED` |
| `surfaces an in-flight peer-reset retry as unsigned HTTP failure` | First server execution remains pending while adapter triggers reset. Retry returns 409, client rejects `unsigned`, and handler runs once |
| `keeps predicate exclusions compatible over both transports` | Unselected requests, streams, and channels work. Terminal stream/channel results/errors remain unsigned even with server `signReply: true` |
| `keeps abort-message errors distinct from execution acknowledgement` | Capture unsigned abort errors separately from original request's signed final acknowledgement and compare their bindings |

Use public transport/fetch adapters for malformed or rewritten frames. Do not access client/server private state.
Release deferred handlers and dispose contexts in `finally`, including the in-flight retry case.

- [ ] **Step 2: Run the integration verification gate.**

Run `pnpm --filter @enkaku/protocol --filter @enkaku/server --filter @enkaku/client --filter @enkaku/http-fetch --filter @enkaku/http-serve run test:types`.
Run the integration-file type check below, then `pnpm --filter integration-tests test signed-replies.test.ts`.
Expected: all commands pass with the fixture implemented. Missing-fixture failures do not satisfy this gate.

```sh
pnpm exec tsc --ignoreConfig --noEmit --strict --target es2025 --module nodenext --moduleResolution nodenext --lib es2025,dom --types node --skipLibCheck tests/integration/signed-replies.test.ts
```

This explicit compiler invocation checks the new integration file because the integration package has no type-check script or tsconfig.
`--ignoreConfig` permits explicit input files under TypeScript 6 despite the root tsconfig.
Planning verification: the same command passed against existing `tests/integration/http-transport.test.ts`.
Do not add or claim an existing `integration-tests test:types` script.

- [ ] **Step 3: Resolve any integration failures.**

Fix fixture or assertion defects in this file. Fix discovered production defects in their owning tasks before accepting this integration gate.

- [ ] **Step 4: Run tests to verify success.**

Run `pnpm run build` and the package type checks from Step 2.
Run the explicit integration-file compiler invocation with `--ignoreConfig` from Step 2, then `pnpm --filter integration-tests test`.
Expected: every integration test passes and the new file type-checks.

- [ ] **Step 5: Commit.**

Stage only this task's file. Commit with:

```text
test: cover authenticated replies across transports

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo
```

### Task 7: Document the contract and record minor release intents

**Files:**
- Modify: `packages/server/README.md`
- Modify: `packages/client/README.md`
- Modify: `packages/protocol/README.md`
- Modify: `packages/http-fetch/README.md`
- Create: `.changeset/signed-replies.md`

**Interfaces:**
- Consumes: the tested public options, authentication errors, binding compatibility boundary, and HTTP behaviour.
- Produces: user-facing documentation and four minor intents, following `.changeset/react-receive-latest-errors.md` frontmatter.

- [ ] **Step 1: Define failing documentation assertions.**

Use this temporary shell check without adding a permanent documentation test:

```sh
rg -q 'signReply' packages/server/README.md &&
rg -q 'verifyReply' packages/client/README.md &&
rg -q 'verifiedServerID' packages/client/README.md &&
rg -q 'ServerAuthenticationError' packages/client/README.md &&
rg -q 'req' packages/protocol/README.md &&
rg -q '204' packages/http-fetch/README.md &&
rg -q 'execution outcome is unknown' packages/http-fetch/README.md &&
rg -q '"@enkaku/protocol": minor' .changeset/signed-replies.md &&
rg -q '"@enkaku/server": minor' .changeset/signed-replies.md &&
rg -q '"@enkaku/client": minor' .changeset/signed-replies.md &&
rg -q '"@enkaku/http-fetch": minor' .changeset/signed-replies.md
```

- [ ] **Step 2: Run the documentation check to verify failure.**

Run Step 1's command. Expected: non-zero exit because the contract documentation and intent do not exist.

- [ ] **Step 3: Write documentation and release intent.**

Document server signing selection, required identity, and unsigned stream/channel terminal replies.
Document client configuration, resolved identity requirement, local long-lived-call refusal, all four authentication codes, and reconnect identity clearing.
Include a predicate example allowing streams while verifying selected requests. Explain that `serverID` alone only sets request audience.
Describe key possession, live-relay limitations, and shared signing identity indistinguishability.
Document `req`, its 128-character bound, legacy unsigned compatibility, closed-validator upgrades, and unsigned-only envelope rejection.
Replace the HTTP README's unconditional duplicate-execution claim with replay-aware behaviour and an explicit unknown execution outcome.
Describe identical-body retry, bound replay error after completed execution, 409 during execution, and request-only 204 failure.
Document Kumiai ownership separately: forwarding options/getter remains downstream work. Downstream callers resolve promised identities before enabling `verifyReply`.
Kumiai versions with normalised proof-audience comparison accept any textual form of the DID.
Older versions require the hub's exact DID string as their audience.
Do not add links to ephemeral plans/specs in package READMEs or the changeset.

Use this intent frontmatter and a short behaviour summary:

```yaml
---
"@enkaku/protocol": minor
"@enkaku/server": minor
"@enkaku/client": minor
"@enkaku/http-fetch": minor
---
```

- [ ] **Step 4: Run final validation.**

Run Step 1's documentation check. Expected: exit zero.
Run `pnpm run build`, `pnpm run test:types`, and `pnpm test`. Expected: all pass.
Pair `pnpm --filter integration-tests test` with Task 6's explicit integration-file compiler invocation with `--ignoreConfig` and its package type checks.
Run `pnpm run check:comments` and `pnpm exec biome check packages/protocol packages/server packages/client packages/http-fetch tests/integration/signed-replies.test.ts`.
Expected: no new comments or formatting errors. Report unrelated existing failures without widening this feature's scope.

- [ ] **Step 5: Commit.**

Stage only this task's files. Commit with:

```text
docs: explain signed replies and record minor intents

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo
```

## Feasibility and handoff

No approved design requirement requires sibling repository changes or a new package.
The server's existing timer requires captured timeout-write ownership, which Task 2 supplies without request-binding lookup by `rid`.
The existing aggregate reply schema omits procedures without a result schema. Task 1 covers that public valueless-result gap.
The integration package lacks type-check scripts. Task 6 uses the existing TypeScript executable with explicit flags.
Constructor-time validation requires an already resolved signing client identity when verification is enabled.
Kumiai adoption and publishing remain outside this plan.
