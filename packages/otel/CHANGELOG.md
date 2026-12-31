# @enkaku/otel

## 0.23.4

### Patch Changes

- Move to `@sozai/otel` 0.5, where `withSpan` takes one parameters object, and to the Kokuin packages that use it.

## 0.23.3

## 0.23.2

## 0.23.1

## 0.23.0

## 0.22.5

## 0.22.4

## 0.22.3

## 0.22.2

## 0.22.0

### Minor Changes

- **Breaking:** raise the `@kokuin/token` floor to `^0.6.0` and `@kokuin/capability` to `^0.5.0`. No API these packages call changed, but `VerifyTokenHook` and the `methods` registry are kokuin types, so consumers sharing them must upgrade in step. Capability chains now accept grants from `did:kokuin:` management members (`mbr` claim); verifying those needs a `methods` registry whose controller resolver implements `resolveMember` — build it with a fresh `resolver.frozen()` per verification. A non-subject chain root without `mbr` now fails with `issuer should be subject`.

## 0.21.6

## 0.21.5

## 0.21.3

## 0.21.0

## 0.19.0

## 0.18.1

### Patch Changes

- Update OTel setup
