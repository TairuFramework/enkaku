# Enkaku server

## Installation

```sh
npm install @enkaku/server
```

## Invocation hook

`Server`, `serve()` and `server.handle(transport, options)` accept an optional `onInvocation: InvocationHook` callback.
The per-transport hook overrides the server hook.
The server awaits the hook after validation, authentication, access control, encryption and replay checks, before starting the handler.
It runs once for each request, stream, channel or event invocation, never for `send` or `abort` messages.

`InvocationContext` contains:

| Field | Meaning |
| --- | --- |
| `type` | `'request'`, `'stream'`, `'channel'` or `'event'` |
| `procedure` | Procedure name |
| `signal` | AbortSignal for cancellation while the hook awaits dispatch |
| `rid` | Request ID, absent for events |
| `caller` | `InvocationCaller` with verified `iss` and optional caller-asserted `sub` |
| `verifyDelegation()` | Asynchronous delegation check for this procedure and server |
| `transport` | Transport-specific context, typed as `unknown` |
| `message` | Original message |

With `requireAuth: false`, `caller` is absent and `verifyDelegation()` returns `false`.
`sub` becomes trustworthy only when `verifyDelegation()` returns `true`.
Missing or invalid delegation returns `false`, as does a subject matching the issuer. Unexpected verification failures reject the promise.
Transport cancellation aborts `signal` while the hook is pending. Hooks can use it to cancel asynchronous checks.
After cancellation, resolving the hook never starts the handler.
The check memoises its promise and shares it with access-control predicates.
The access-check functions return an `AccessDecision` exposing the same `verifyDelegation()` method.

```ts
import { InvocationRejectedError, Server } from '@enkaku/server'

import { AppErrors } from './error-registry.js'

const server = new Server({
  protocol,
  handlers,
  identity,
  accessRules,
  async onInvocation(ctx) {
    if (ctx.caller?.sub != null && !(await ctx.verifyDelegation())) {
      throw new InvocationRejectedError({
        error: AppErrors.create('DELEGATION_REQUIRED', {
          message: 'A valid delegation is required',
        }),
      })
    }
  },
})
```

Throwing `new InvocationRejectedError({ error })` skips the handler and sends the chosen coded error.
The invocation hook chooses what the caller sees, even when it rejects with an error received from a peer.
WARNING -- supply only details the caller may see. The server sends the code, message and data even for an internal reason.
Other hook exceptions produce `EK01` with reason `HANDLER_FAILED` and message `Invocation hook failed`.
Events receive no reply. All hook failures emit `handlerError` with category `'invocation'` and mark the invocation span as failed.

## Handler errors

The reply carries a category code in `code`, an exact reason in `data.reason` and a message in `msg`.
`HandlerError.from(cause)` preserves an explicit `HandlerError` or the details of a public coded error from any namespace.
Handlers can throw `new HandlerError(AppErrors.params(reason, options))` to expose those details explicitly.
The server never sends the cause.
Other failures, including errors received from peers, produce `EK01` with reason `HANDLER_FAILED` and message `Handler execution failed`.

Access checks run before handler lookup.
Denied callers receive `EK04` with reason `ACCESS_DENIED`.
An authorised call without a handler receives `EK11` with reason `NO_HANDLER`.
Events receive no reply.
The local `handlerError` event carries a `CodedError`.
For event handlers, it can retain a private message for local diagnostics.

## Outgoing stream backpressure

`Server` and `serve()` accept `streamHighWaterMark`, a positive finite safe integer defaulting to `1`.
It bounds the outgoing readable queue for each stream and channel handler, measured in values rather than bytes.
The channel's incoming pipe keeps its existing behaviour.

```ts
const server = serve({
  requireAuth: false,
  protocol,
  handlers,
  transport,
  streamHighWaterMark: 4,
})
```

When transport sends stall, the queue fills and the handler's next `writer.write()` stays pending.
The writer's `desiredSize` drops to `0` until downstream consumption resumes.
Values already in transport buffers sit outside this queue limit.
Handlers must await writes or respect `writer.ready` to avoid accumulating pending writes themselves.
The default now applies backpressure where previous versions allowed unbounded outgoing queues.

## Request IDs

One running request, stream or channel owns a request ID (`rid`) per transport.
The first opening to pass verification and policy checks wins.
A duplicate emits `handlerError` with `EK02` and reason `INVALID_MESSAGE` and receives no reply.
The ID can be reused as soon as the call replies.

## Channel sends

The server delivers a `send` message only when its `prc` matches the procedure of the channel open on its `rid`.
Any other `send`, including one addressed to a request or stream, is an invalid message.
The server emits `invalidMessage` and replies to the opener with error `EK02` and reason `INVALID_MESSAGE` on that `rid`.
As with other invalid sends, the client then treats the channel as failed, while the server handler may keep running.
`abort` messages carry no procedure.
With authentication enabled, the server reports refused `send` and `abort` messages locally unless the message passes signature and replay checks for the live call's opener.
With `requireAuth: false`, the server cannot distinguish callers.

## Invalid messages

With a `protocol`, the server validates each message and refuses it at its first broken rule.
The log record, the validation span, the reply and the `error` of the `invalidMessage` event read `Invalid protocol message`.
They name no value or key of the message, and `error` has no `cause`.
For a message covered by [`redactProcedures`](#payload-redaction), the log record has only the type, request ID and procedure, and the span reads `Error details redacted`.
For a message refused for another reason, for example an invalid signature, `error` can have a `cause`.
The `message` field of the event holds the refused message for code in the same process. Listeners must not log it.

## Payload redaction

`Server` and `serve()` accept `redactProcedures`, an array of procedure names or a predicate `(procedure: string) => boolean`.
A predicate that throws counts as a match.
The server never logs payloads of a redacted procedure, at any level.
This covers params, event data, sent and received channel or stream values, results, and handler or invocation hook errors.
Invalid messages that name a redacted procedure are logged with their type, request ID and procedure only.
Channel `send` messages use the procedure of the live request for their `rid`, not the client-supplied `prc`.
An invalid message is redacted when the live request for its `rid` or the message itself names a redacted procedure.
A message that fails while it is opened, for example because its transport cannot hold it, uses its own `prc` only.
With the option set, an invalid message naming no known procedure is also logged in this way, without a procedure.
So is an invalid `send` or `abort` that arrives while authentication of its request is still pending.
Log records keep the procedure name, request ID, message type, error code and reason.
Error records also keep the error name, never its message or cause.
Spans use the error’s own code and reason and ignore its causes.
Redacted logs and spans omit reasons outside the registry pattern.
Their error message and status message read `Error details redacted`, as does the validation error of an invalid message.
Messages on the wire are unchanged.
In-process `handlerError` and `invalidMessage` events still carry the payload, and the `error.cause` of `writeFailed` and `transportError` events can too.
Consumers must not log those payloads.
With the option set, the server logs errors that belong to no procedure by their name only.
These are errors of event listeners, transport reads, message release callbacks, the replay cache, and transport or server disposal.

```ts
const server = serve({
  requireAuth: false,
  protocol,
  handlers,
  transport,
  redactProcedures: ['secrets/provision', 'mcp/callTool'],
})
```

## Signed replies

`Server` and `serve()` accept `signReply: boolean | ((procedure: string) => boolean)`, disabled by default.
`true` selects every request procedure. A predicate selects requests by procedure name.
Enabling either form requires an identity satisfying `isSigningIdentity(identity)` from `@kokuin/token`.
Otherwise, construction throws the exported `ReplySigningIdentityError`.
`signReply` also needs `requireAuth` enabled so the server verifies incoming requests.
With `requireAuth: false`, requests are unverified and every reply is unsigned, even when `signReply` is enabled.

```ts
const server = new Server({
  protocol,
  handlers,
  identity,
  accessRules,
  signReply: (procedure) => procedure === 'account/read',
})
```

The server signs selected request results and errors only after verifying the incoming request signature and finding its `jti`.
Each signed reply carries the server's `iss`, an `iat`, and `req` matching the outer RPC token's `jti`.
A capability or delegation token's challenge never supplies this binding.
Authenticated access, replay, invocation, handler and timeout failures can therefore receive signed error replies.

Replay checks report `EK09 REPLAY_DETECTED` for duplicates. The first copy may have run.
Replay checks report `EK02 INVALID_MESSAGE_TIME` when the signed time is missing, too old or too far ahead.
After verifying the signature, the server reports `EK03 TOKEN_EXPIRED` if the message token is past its `exp`.
When a reply is allowed, the server sends it unsigned even when `signReply` is enabled.
A client that uses `verifyReply` reports `REPLY_UNSIGNED` for this reply.
An invalid signature or an expired capability still gives `EK04 ACCESS_DENIED`.
`EK02` means the server refused the message. Do not repeat it unchanged.
An error reply to a refused `send` fails the channel for the client. The handler may already have processed earlier messages.

Schema and signature failures, oversized messages, and requests without `jti` receive unsigned replies.
Errors answering an abort message do not inherit the original request's binding.
A signing failure emits `writeFailed` without an unsigned fallback.

Streams and channels always receive unsigned replies, including terminal results and errors, regardless of `signReply`.
Events have no reply. Clients must enable `verifyReply` separately to require authentication.

Signed replies prove possession of the expected signing key and bind a reply to its request.
They do not provide confidentiality or prevent a live relay from forwarding requests and returning the real server's signed replies.
Servers sharing one signing identity are indistinguishable to this check.

## Smaller signed replies

`Server` and `serve()` accept `omitSignedData?: boolean`, default `false`. When enabled, replies
signed through `signReply` omit only the outer token's `data` field. The signing identity's
token and nested capability tokens are preserved. Unsigned replies are unchanged. The default
preserves the existing wire output. This option does not enable reply signing.

The saving is the duplicate base64url header and payload - around 57% for a large text payload.
The receiver rebuilds the signed text using Kokuin's canonical JSON encoding, as used by its
built-in signers. A custom signer that signs different text will be refused; there is no
fallback. A peer in another language must produce the same canonical JSON or keep `data`.
Client and server can enable omission independently, provided the receiving peer supports
reconstruction when `data` is absent.

```typescript
const server = serve<MyProtocol>({
  transport,
  protocol,
  handlers,
  identity,
  signReply: true,
  omitSignedData: true,
})
```
