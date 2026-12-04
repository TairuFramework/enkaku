---
"@enkaku/react": patch
---

Subscribe to streams supplied on mount, including under StrictMode effect replay. Stop reading on replacement or unmount without cancelling the source stream, and handle stream errors. Release cached request and stream references on replacement, completion, and unmount, and prevent repeated releases from evicting replacement calls.
