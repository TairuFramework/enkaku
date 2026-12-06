---
"@enkaku/react": minor
---

**Breaking:** return `{ value, error, loading }` from `useReceiveLatest` instead of the latest value directly.
Migrate `const latest = useReceiveLatest(call)` to `const { value: latest, error, loading } = useReceiveLatest(call)`.
The exported `ReceiveLatestState<Receive>` type matches the fields exposed by `useAsyncState`.

Reader rejection and reader acquisition failure populate `error: Error | null`, preserving existing Error objects and normalising other reasons.
The hook retains the latest value on completion or failure.
`loading` is true while reading, including after values arrive, and false when idle, completed, or failed.
Replacing or clearing the call resets the value and error.
Cleanup releases the reader without cancelling the source and ignores stale reader results.
