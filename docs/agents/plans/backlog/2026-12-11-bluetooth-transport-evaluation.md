# Bluetooth transport evaluation

**Status:** evaluation / proposal. No code yet. Needs a decision on package layout (AGENTS.md: no new packages without sign-off).

**Goal:** Enkaku RPC over Bluetooth, used like `http-fetch` / `http-serve`. Clients and servers should run on Node/Electron and on Expo/React Native.

## TL;DR

- **Recommended:** a **GATT "serial pipe"** transport. Each platform adapter supplies a byte duplex, and shared code runs the existing JSON-lines framing over it (the same pipeline `@enkaku/socket` uses).
- **First target (best library support):** desktop (Node / Electron main) is the **BLE peripheral**, using `@stoprocent/bleno`. Phone (Expo) is the **BLE central**, using `react-native-ble-plx`. This works like HTTP: the desktop serves, phones connect.
- **Enkaku roles are separate from BLE roles.** Once the pipe exists, either end can run `Server.handle(transport)` or `new Client({ transport })`. That means a phone acting as BLE central can still host the Enkaku server.
- **Weak spot:** the phone as **BLE peripheral**. RN peripheral libraries are small and unproven, so we may need a thin custom Expo module.
- **Later fast path:** **L2CAP CoC**, which gives stream semantics and 2–5× the throughput. Leave space for it in the adapter interface. Node support is missing today.
- **Rejected:** Classic RFCOMM/SPP (no iOS without MFi). Multipeer and Nearby Connections (no iOS↔Android, no desktop).

## Why it fits the existing architecture

- `Transport` only needs a `ReadableWritablePair<R, W>` (`packages/transport/src/index.ts`).
- `@enkaku/socket` already turns a byte stream into messages with `fromJSONLines` / `toJSONLines` from `@sozai/stream`. That includes `maxLineLength`-style bounds. BLE can reuse this unchanged. `JSON.stringify` never emits a raw `\n`, so newline framing survives arbitrary MTU chunking.
- `Server.handle(transport)` (`packages/server/src/server.ts:1403`) accepts transports one connection at a time. A peripheral that accepts several centrals just calls `handle()` once per connection, the same way a socket server does.
- Signed tokens and the encryption policy from `@kokuin/*` cover authentication and confidentiality at the app level. This matters because BLE link security is often weak (see Security).

So the new code is limited to **platform adapters that produce a byte duplex**, plus a small shared core for chunking and flow control.

## Library landscape (npm, checked 2026-12-11)

| Platform | Role | Library | Latest | Notes |
| --- | --- | --- | --- | --- |
| Node / Electron main | central | `@stoprocent/noble` | 2.8.0 (2026-08) | Active fork. Native macOS and Windows (WinRT) bindings, HCI/UART, and a BlueZ D-Bus binding. Has write-without-response. |
| Node / Electron main | peripheral | `@stoprocent/bleno` | 0.13.1 (2026-07) | Active fork. macOS native, **Windows WinRT GATT server**, Linux HCI. **Multiple concurrent centrals**, MTU updates, notify/indicate. |
| Node | central | `@abandonware/noble` / `bleno` | 2025-02 | Older upstream, mostly superseded by the stoprocent forks. |
| Node (Linux) | central | `node-ble` | 1.13.0 (2025-01) | BlueZ D-Bus, no native build. Central only. |
| Node | central | `webbluetooth` | 7.1.1 (2026-11) | Web Bluetooth API in Node. Central only. |
| Electron renderer | central | Chromium Web Bluetooth | — | Central only. Main must handle `select-bluetooth-device`. Prefer noble in main, bridged with `@enkaku/electron`. |
| RN / Expo | central | `react-native-ble-plx` | 3.5.1 (2026-02) | Mature, has an Expo config plugin, MTU request, write-without-response, monitor. **Recommended.** |
| RN / Expo | central | `react-native-ble-manager` | 14.1.0 (2026-12) | Active alternative. |
| RN / Expo | peripheral | `munim-bluetooth-peripheral` | 0.4.4 (2026-02) | Claims Expo support plus read/write/notify. Small project, not yet verified. |
| RN / Expo | peripheral | `react-native-multi-ble-peripheral` | 0.1.8 (2025-11) | Small project. Its README patches native code. |
| RN / Expo | L2CAP central | `react-native-l2cap` | 0.1.1 (2026-06) | Nitro module with an Expo plugin. iOS 13+ / Android 10+. **Client-only, single channel.** |
| RN / Expo | P2P | `expo-nearby-connections` | 1.1.1 (2026-08) | Nearby on Android, Multipeer on iOS. **No iOS↔Android.** |

Every RN option needs an Expo **dev build** (`expo prebuild` / EAS). None of them work in Expo Go.

## Options considered

### A. GATT serial pipe (recommended)

A custom service with two characteristics:

- `rx`: central→peripheral, **Write Without Response** (with Write With Response as a fallback).
- `tx`: peripheral→central, **Notify** (with Indicate as a slow, reliable fallback).
- Optional `ctl` (read/notify): protocol version, negotiated chunk size, close reason.

Bytes are the JSON-lines stream, chunked to `ATT_MTU - 3`. The negotiated MTU is typically 185 on iOS and up to 517 on Android. The default is 23, which leaves only 20 bytes per chunk.

- ✅ Supported by every library above, on every platform and in both roles.
- ✅ Reuses the existing framing and size limits.
- ⚠️ Throughput: realistically **~10–100 KB/s**, depending on phone, PHY, DLE and connection interval. JWS-signed Enkaku messages are about 1 KB or more, so expect **tens to low hundreds of messages per second**. That is fine for RPC but poor for bulk streams.
- ⚠️ Flow control is not uniform across platforms (see Hard problems).

### B. L2CAP Connection-Oriented Channels

- ✅ Behaves like a socket: ordered, credit-based flow control built in, no MTU chunking, much higher throughput. It maps 1:1 onto the `@enkaku/socket` model.
- ❌ Node has no support: noble/bleno only list it as "planned". Linux would need a native addon for `AF_BLUETOOTH`/`BTPROTO_L2CAP` LE CoC sockets. macOS would need `CBPeripheralManager.publishL2CAPChannel` bindings. Windows has no public LE CoC API.
- ❌ On RN, the only library is new and client-only. iOS publishes a dynamic PSM, which you still have to discover through a GATT characteristic.
- **Verdict:** a later optimisation, mainly for iOS↔Android or a custom native host. Design the adapter interface so L2CAP drops in as another byte-duplex provider.

### C. Classic Bluetooth RFCOMM/SPP

- ❌ Not available on iOS without MFi (External Accessory). Node libraries are stale. **Rejected.**

### D. Apple Multipeer / Google Nearby Connections

- ❌ No iOS↔Android and no Node/Electron. It might be worth a separate, mobile-only transport someday. **Out of scope.**

### E. Web Bluetooth everywhere (browser, Electron renderer, `webbluetooth` in Node)

- ✅ One API for every central.
- ❌ Central only, a chooser UI is required in browsers and Electron, and RN can't use it. At most a secondary client adapter. **Not the primary path.**

## Topologies

| Scenario | BLE central | BLE peripheral | Feasibility |
| --- | --- | --- | --- |
| Phone app → desktop service (HTTP-like) | Expo + ble-plx | Node/Electron + bleno | **High.** Do this first. |
| Desktop → desktop | Node + noble | Node + bleno | High. On Linux, one HCI adapter can't run noble and bleno in the same process. Run them on separate machines or dongles. |
| Desktop → phone service | Node + noble | Expo + RN peripheral | Medium. Depends on the RN peripheral library or a custom Expo module. iOS background advertising is restricted: the local name is dropped and only the service UUID appears in the overflow area. |
| Phone ↔ phone | Expo + ble-plx | Expo + RN peripheral | Medium. Same dependency as the row above. |
| Electron renderer | — | — | Run BLE in **main** and bridge to the renderer with `@enkaku/electron` IPC. Avoid Web Bluetooth's chooser and permission quirks. |

## Proposed design

### Layers

1. **Byte-link contract.** This is the only per-platform surface:
   ```ts
   type BLELink = {
     readable: ReadableStream<Uint8Array>
     writable: WritableStream<Uint8Array> // writer.ready reflects platform readiness
     maxChunkSize: number                  // ATT_MTU - 3, updated on MTU change
     closed: Promise<{ reason?: unknown }>
   }
   ```
2. **Core** (platform-neutral): chunker and reassembler, optional credit-based flow control, and `createTransportStream(link)`, which reuses the JSON-lines framing. It also defines `BLETransport<R, W> extends Transport<R, W>` with a `link: BLELink | (() => Promise<BLELink>)` source (the same shape as `SocketSource`), plus the GATT profile constants (service and characteristic UUIDs, protocol version).
3. **Adapters:**
   - Node peripheral (`@stoprocent/bleno`): `startPeripheral({ serviceUUID, name, signal })` emits one `BLELink` per connected central. Usage: `peripheral.on('link', (link) => server.handle(new BLETransport({ link })))`.
   - Node central (`@stoprocent/noble`): `connectPeripheral({ id | filter, timeoutMs, signal })` returns a `BLELink`.
   - RN central (`react-native-ble-plx`): `connectPeripheral(manager, deviceID, opts)` returns a `BLELink`. It requests MTU 517 on Android.
   - RN peripheral: evaluate `munim-bluetooth-peripheral` in the spike. Otherwise build a minimal Expo module wrapping `CBPeripheralManager` and `BluetoothGattServer`.
   - Later: L2CAP adapters that return the same `BLELink`.
4. **Discovery** stays out of the transport. Provide `scan({ serviceUUID })` helpers per adapter, and let the app choose the device, the way it chooses a URL for HTTP.

### Packaging (needs decision)

- **Option 1:** `@enkaku/ble` (core plus Node adapters as subpath exports, with `@stoprocent/*` as optional peer dependencies) and `@enkaku/ble-react-native`. That is two new packages.
- **Option 2:** a single `@enkaku/ble` with subpath exports `./node` and `./react-native` and all native libraries as optional peer dependencies. That is one new package, but the RN and Node peer-dependency mix is awkward for bundlers.
- Recommendation: **Option 1**. It matches the `http-fetch` / `http-serve` split by runtime.

## Hard problems to solve in the spike

1. **Flow control and backpressure.** Write-without-response can drop data or fail when the OS queue is full. iOS exposes `canSendWriteWithoutResponse`. Notifications return `false` from `updateValue` until `peripheralManagerIsReady(toUpdateSubscribers:)`. Android has `onNotificationSent`. bleno's readiness signal still needs checking. These need to map onto `writer.ready` and the server's `streamHighWaterMark` model. If any adapter can't expose readiness, add an **app-level credit window**, or fall back to write-with-response / indications at a throughput cost.
2. **Per-central routing on the peripheral.** Notifications on a shared characteristic fan out to every subscriber by default. CoreBluetooth (`onSubscribedCentrals:`) and Android (per-`BluetoothDevice` notify) can target one central. Confirm that stoprocent bleno's multi-connection mode can too. If not, add a session ID byte to each chunk.
3. **MTU negotiation timing.** Chunk size is only known after the exchange, and iOS doesn't let the app pick it. Start at 20 bytes and update `maxChunkSize` from MTU events.
4. **Lifecycle.** A link-layer disconnect must dispose the transport and emit `readFailed`/`disposed`. Supervision timeouts and iOS backgrounding must surface as errors, not hangs (see `completed/2026-07-11-transport-lifecycle-hardening`). Reconnection stays the client's job, as it does for sockets.
5. **Security.** Unpaired BLE traffic is plaintext, and "Just Works" pairing has no MITM protection. Treat the link as untrusted: require signed tokens, and use `encryptionPolicy` (JWE) wherever confidentiality matters. Optionally offer encrypted characteristic permissions, which trigger OS pairing.
6. **Permissions and packaging.**
   - Android 12+: `BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT` and `BLUETOOTH_ADVERTISE`.
   - iOS: `NSBluetoothAlwaysUsageDescription`, plus the `bluetooth-central` / `bluetooth-peripheral` background modes if needed.
   - macOS Electron: the usage string, plus the `com.apple.security.device.bluetooth` entitlement under hardened runtime.
   - Electron: rebuild the native modules for its ABI.
   - Linux: `cap_net_raw` for HCI, or the D-Bus binding.
7. **Testing.** CI has no radios. Test the core against an **in-memory fake link** that simulates MTU chunking, readiness stalls, drops and disconnects. Keep a short manual hardware matrix: macOS/Windows/Linux peripheral × iOS/Android central.
8. **OTel.** Add `TRANSPORT_BLE_CONNECT` span names and `transport.type = 'ble'` in `@enkaku/otel`.

## Suggested phases

0. **Decide** the packaging option above.
1. **Spike (~2–3 days):** bleno peripheral on macOS and Windows, plus a bare Expo dev-build app with ble-plx on iOS and Android. Measure MTU, throughput, drop behaviour, readiness signals and multi-central routing. Also try `munim-bluetooth-peripheral` for the phone-as-peripheral case.
2. **Core:** link contract, chunker, `BLETransport`, fake-link tests.
3. **Node adapters:** peripheral first (bleno), then central (noble).
4. **RN central adapter:** ble-plx, with an example Expo app talking to a Node server.
5. **Optional:** RN peripheral (library or custom Expo module), Electron main↔renderer example, L2CAP fast path.
