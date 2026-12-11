# LAN discovery and transport evaluation

**Status:** evaluation / proposal. No code yet. It is a companion to `2026-12-11-bluetooth-transport-evaluation.md`.

**Goal:** find Enkaku peers on the local network and talk to them. Clients and servers should run on Node/Electron and on Expo/React Native.

## TL;DR

- **Discovery:** use **mDNS / DNS-SD (Bonjour, Avahi, Android NSD)**. Advertise a fixed service type (for example `_myapp-rpc._tcp`) with a TXT record describing how to connect. It is the only option that works on iOS without special Apple entitlements.
  - Node/Electron: `@homebridge/ciao` to advertise, `bonjour-service` to browse.
  - RN/Expo: `react-native-zeroconf` to browse and publish.
- **Fallback and pairing:** a **QR code** containing the URL and server identity. It covers networks that block multicast, such as guest Wi-Fi, many corporate networks and some mesh routers, and it is the safest way to establish trust.
- **Communication, desktop server → phone client:** **use the existing `http-serve` + `http-fetch` with no new transport code**. On RN, pass `expo/fetch` (streaming bodies) as `fetch`. The spike has to confirm SSE works.
- **Communication, phone as server or lower overhead:** **TCP + JSON-lines**. This means making `@enkaku/socket` portable so it accepts a `react-native-tcp-socket` socket (Node `net`-like API, server mode, TLS).
- **Rejected for LAN:** SSDP/UPnP and raw UDP broadcast beacons (iOS requires the restricted multicast entitlement), WebRTC data channels (signalling overhead for no gain on a LAN), and libp2p (too heavy).
- **Security:** treat the LAN as hostile. mDNS is unauthenticated and the traffic is cleartext. Rely on Enkaku signed tokens plus the JWE encryption policy, and bootstrap server identity through QR or pairing.

## Discovery options

| Option | Node/Electron | RN/Expo | Verdict |
| --- | --- | --- | --- |
| **mDNS / DNS-SD** | `@homebridge/ciao` 1.4.2 (2026-12; RFC 6762/6763-compliant advertiser, used by Homebridge), `bonjour-service` 1.4.4 (2026-07; pure TS, browse and publish) | `react-native-zeroconf` 0.17.7 (2026-10; browse **and publish**, iOS/Android/Windows/macOS, Expo dev build; 1.0 RC on New Arch / SDK 55+), `@dawidzawada/bonjour-zeroconf` 2.3.0 (Nitro, scan only) | **Recommended** |
| SSDP / UPnP | `node-ssdp` 6.0.0 | needs raw UDP multicast | ❌ On iOS this needs `com.apple.developer.networking.multicast`, which Apple must approve |
| UDP broadcast beacon | `node:dgram` | `react-native-udp` (last release 2023-01) | ❌ Same entitlement problem, and the RN library is stale |
| QR code / manual entry | — | `expo-camera` | ✅ **Fallback and trust bootstrap** |
| BLE advertisement carrying IP:port | bleno | ble-plx | Possible hybrid: BLE to find and pair, then LAN for traffic. See the BLE evaluation. |
| Subnet scan | — | — | ❌ Slow and noisy, and it still triggers the iOS local-network prompt |
| libp2p `@libp2p/mdns` | ✅ | partial | ❌ Brings in the whole libp2p stack |

### mDNS details

- **Service type:** use an app-chosen type such as `_<app>-rpc._tcp`, not a generic `_enkaku._tcp`. Different apps would otherwise see each other, and iOS requires every browsed type to be listed in `NSBonjourServices` **at build time**.
- **TXT record** (under about 400 bytes total):
  - `v`: protocol version
  - `t`: transport, `http` or `tcp`
  - `p`: HTTP path
  - `id`: server identity (DID or key fingerprint)
  - `tls`: certificate fingerprint, if TLS is used

  All TXT values are **hints, not trust**.
- **iOS:** needs `NSLocalNetworkUsageDescription` and `NSBonjourServices`. The local-network permission prompt appears on first use, and there is no API to query whether it was granted. Watch for the browse failing or returning nothing. Bonjour through `NWBrowser` / `NSNetService` does *not* need the multicast entitlement.
- **Android:** `NsdManager` was unreliable before Android 12 (for example, only one resolve at a time). `react-native-zeroconf` ships an alternative implementation built on an embedded mDNSResponder. The emulator can't see the host's LAN mDNS, so use real devices.
- **Desktop:**
  - Windows Firewall prompts the first time Node listens on UDP 5353 or a TCP port.
  - macOS and Linux generally coexist with mDNSResponder and Avahi through shared port 5353.
  - In Electron, run discovery in the **main** process and expose the results to the renderer over `@enkaku/electron`.
- **Addresses:** expect several per host (IPv4, IPv6 link-local, Docker/VPN interfaces). Try them in order and prefer IPv4 and non-virtual interfaces. Resolve again on reconnect, because DHCP leases change.

## Communication options

### 1. HTTP (existing `http-serve` / `http-fetch`): recommended for desktop server → any client

- No new transport. The desktop hosts the `http-serve` handler on `0.0.0.0:<port>` and advertises it over mDNS.
- **RN client caveat:** `http-fetch` reads SSE through `response.body.getReader()` (`packages/http-fetch/src/index.ts:228`). React Native's built-in `fetch` has no streaming bodies. Expo SDK 52+ `expo/fetch` does, and `createHTTPTransport` already accepts a `fetch` / `runtime` override, so this should only need configuration. **Verify in the spike**, including long-lived SSE when the app is backgrounded.
- **Cleartext HTTP:**
  - iOS ATS needs `NSAllowsLocalNetworking`.
  - Android needs a network security config permitting cleartext to local addresses, or `usesCleartextTraffic`.
- **Phone as HTTP server:** no maintained RN HTTP server exists. ❌ Use TCP instead (option 2).

### 2. TCP + JSON-lines (`@enkaku/socket`, made portable): recommended for phone-as-server or lower overhead

- Fully bidirectional on one connection. There is no POST-per-message or SSE overhead, and one connection maps to one `server.handle(transport)`.
- On Node, `createTransportStream` already accepts any `net.Socket`, so `net.connect({ host, port })` works today. However, `SocketTransport`'s string form only takes a Unix/IPC path (`connectSocket(path)`). We should add `{ host, port }`.
- **RN:** `react-native-tcp-socket` 6.4.3 (2026-09) mirrors Node `net` (events, `write`, `destroy`, `createServer`) and supports TLS. That makes the **phone the server** possible. It is also an Expo dev-build module.
- **Required refactor:** `@enkaku/socket` imports `node:net` at module top (`packages/socket/src/index.ts:1`), which Metro can't bundle. Split it:
  - a platform-neutral core: `createTransportStream` plus `SocketTransport` over a structural `SocketLike` type
  - a `./node` entry: `connectSocket`, path and host/port helpers

  The BLE proposal needs the same "byte duplex → JSON-lines" core, so this could be **one shared byte-stream core** used by socket, TCP-RN and BLE.

### 3. WebSocket: alternative, not recommended yet

- RN has a built-in `WebSocket`, and Node 22+ has a global `WebSocket` client (a server would need `ws`). That would avoid the streaming-fetch question on RN entirely.
- Enkaku deliberately has no WebSocket transport (see `docs/agents/architecture.md`). Revisit only if HTTP+SSE on RN proves unreliable and TCP isn't wanted.

### 4. WebRTC data channels (`node-datachannel`, `react-native-webrtc`): ❌ for LAN

- Built-in DTLS and NAT traversal are only worth it **beyond** the LAN, and WebRTC still needs a signalling channel. Note it as the path if remote P2P becomes a goal.

## Security on the LAN

- mDNS answers are unauthenticated, so any host can advertise or impersonate a service. HTTP and TCP are cleartext.
- **Client → server authentication:** already handled by `@kokuin` signed tokens and procedure access control.
- **Confidentiality:** use the server's `encryptionPolicy` (JWE), or TLS.
- **TLS on a LAN:** there is no public CA. One option is a self-signed certificate pinned by the fingerprint in the QR code or TXT record (`react-native-tcp-socket` supports custom CAs). Pinning for `fetch` on RN is harder. App-level JWE is simpler and works the same over HTTP, TCP and BLE.
- **Server identity:** the TXT `id` is spoofable. Bind it through a QR or pairing flow, or have the client verify a server-signed challenge or response before trusting the server. *Open question:* check what server-side signing Enkaku / `@kokuin` already offers.
- Replay protection hardening (`next/` plan) matters more on shared networks.

## Proposed design

1. **Discovery helpers** (thin wrappers, separate from transports):
   - `advertise({ type, port, txt, signal })` returns a disposer.
   - `browse({ type, signal })` returns an `AsyncIterable` of `{ name, addresses, port, txt, event: 'up' | 'down' }`.
   - Node implementation: ciao (advertise) and bonjour-service (browse). RN implementation: react-native-zeroconf.
   - Plus a `parseConnectionInfo(txt | qrPayload)` helper that returns a transport choice and the server identity.
2. **Transports:** reuse HTTP as-is (documenting `expo/fetch`). Make `@enkaku/socket` portable and add host/port connect. Share the byte-stream core with BLE.
3. **Packaging (needs decision):** discovery isn't RPC. Options:
   - (a) `@enkaku/discovery` (new package, with `./node` and `./react-native` subpaths)
   - (b) put it in `@sozai/*` as a general runtime utility
   - (c) leave it app-level and only document the recipe

   Recommendation: (a) if Enkaku should own "find a server, then build a transport"; otherwise (c) to start.

## Suggested phases

0. **Decide** the discovery packaging and whether to make socket portable.
1. **Spike (~2 days):**
   - Node `http-serve` advertised through ciao, with an Expo dev-build app browsing through react-native-zeroconf and calling it with `http-fetch` + `expo/fetch`. Test request, stream, channel, and backgrounding.
   - Measure discovery reliability on iOS and Android and on a guest network.
   - Try `react-native-tcp-socket` against `SocketTransport` on Node.
2. **Socket refactor:** platform-neutral core plus a `./node` entry, `{ host, port }` support, RN adapter, tests over an in-memory duplex.
3. **Discovery helpers** plus a QR payload format.
4. **Example app:** desktop server ↔ Expo client, with QR pairing that pins the server identity.
