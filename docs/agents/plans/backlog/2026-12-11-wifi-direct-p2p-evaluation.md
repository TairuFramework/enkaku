# Wi-Fi Direct / device-to-device Wi-Fi evaluation

**Status:** evaluation / proposal. No code yet. Companion to the BLE and LAN evaluations (same date).

**Question:** can two mobile devices connect directly over Wi-Fi, with no router, and sync both ways with Enkaku? Does it work like the LAN option?

## TL;DR

- **Once a link exists, yes, it works like the LAN option.** Every Wi-Fi peer-to-peer technology below ends in ordinary IP sockets, or a message pipe. Enkaku would run over them with the TCP + JSON-lines transport, which would have to be made portable as described in the LAN evaluation.
- **Getting the link is the problem, and it depends on which platforms are involved:**
  - **Android ↔ Android:** works. Options are Wi-Fi Direct (`WifiP2pManager`), Wi-Fi Aware, or Google Nearby Connections.
  - **iOS ↔ iOS (and Mac):** works. The underlying link is AWDL (Apple's private peer-to-peer Wi-Fi), reached through Multipeer Connectivity, Network.framework's `includePeerToPeer`, or Wi-Fi Aware on iOS 26+.
  - **iOS ↔ Android:** **no reliable direct Wi-Fi option yet.** iOS has no Wi-Fi Direct API. iOS 26 added Wi-Fi Aware, which Android also supports, but developers report that cross-platform pairing and discovery still fail. The only React Native library says plainly that iPhone↔Android is unsupported.
  - **Practical iOS ↔ Android workaround:** the Android phone creates a **LocalOnlyHotspot**, sends the SSID, password and IP over **BLE or a QR code**, and the iPhone joins programmatically with `NEHotspotConfiguration`, showing a one-tap system prompt. After that it is a two-device LAN.
  - **Universal fallback:** BLE GATT. Slow, but it works on every platform.
- **Two-way sync:** a **channel** procedure gives bidirectional streaming over a single connection. For symmetric RPC, where each side can call the other's procedures, each device runs a `Server` and the peers open two transports.

## Technologies

| Technology | Android | iOS | Desktop | iOS↔Android | Notes |
| --- | --- | --- | --- | --- | --- |
| **Wi-Fi Direct (P2P)** | ✅ API 14+ (`WifiP2pManager`). The group owner gets `192.168.49.1`, and you then use plain sockets. | ❌ No API | Windows WinRT API, Linux `wpa_supplicant`, nothing on macOS. No maintained Node library. | ❌ | Android shows a system confirmation dialog when you connect, and pairing is often flaky. Needs `NEARBY_WIFI_DEVICES` (13+) or location permission (older). RN: `react-native-wifi-p2p` 3.6.1 (2025-12, Android only). |
| **Wi-Fi Aware (NAN)** | ✅ API 26+. Data paths need 29+, pairing 34+. Hardware-dependent. | ✅ iOS 26+ (`WiFiAware` framework), iPhone 12 and later. Needs an entitlement and Info.plist service declarations. | ❌ | ⚠️ Possible on paper (EU DMA required Apple to adopt it), but the forums report failed discovery and pairing between iOS and Android. | Pairing is mandatory and done by the user, once per device pair. Ends in real sockets with high bandwidth. RN: `react-native-wifi-aware` 0.1.0 (2026-09, Nitro, Expo plugin), which explicitly **does not support iOS↔Android**. |
| **AWDL via Multipeer / Network.framework** | ❌ | ✅ | ✅ macOS (native code, no Node) | ❌ | Multipeer handles discovery, invitation and encryption. `NWListener` / `NWBrowser` with `includePeerToPeer = true` gives Bonjour plus TCP over AWDL. |
| **Google Nearby Connections** | ✅ (uses BT, BLE, Wi-Fi Direct or hotspot automatically) | ❌ (`expo-nearby-connections` uses Multipeer on iOS instead) | ❌ | ❌ | `expo-nearby-connections` 1.1.1 is message-based, needs the New Arch, and does not connect across platforms. |
| **Android LocalOnlyHotspot + iPhone joins** | ✅ API 26+, random SSID and password, no internet | ✅ joins with `NEHotspotConfiguration` (`react-native-wifi-reborn` 4.14.1) | Desktop can join too | ✅ **works** | Credentials go over BLE or QR. iOS shows a "Join network?" prompt, and the iPhone loses Wi-Fi internet while joined (cellular may cover it). Android 8+ only. The iPhone cannot be the hotspot, because iOS Personal Hotspot is not programmable. |
| **BLE GATT** | ✅ | ✅ | ✅ | ✅ | Universal, but ~10–100 KB/s. See the BLE evaluation. |

## Enkaku mapping

- **Socket-based links** (Wi-Fi Direct, Wi-Fi Aware, AWDL through Network.framework, hotspot): these end up as TCP. Reuse `SocketTransport` once it is portable, with a `react-native-tcp-socket` socket, or with a socket-like adapter over the native connection object (for example `react-native-wifi-aware`'s `connection.send`). The peers then call `server.handle(transport)` on one side and `new Client({ transport })` on the other.
- **Message-based links** (Multipeer, Nearby, `expo-nearby-connections`): each message is already framed. Use an adapter like `@enkaku/message`, which sends one JSON-serialised Enkaku message per payload. Mind the per-message size limits.
- **Discovery:** each technology has its own discovery step, which also involves pairing for Wi-Fi Aware and invitations for Multipeer. That stays app-level or in the proposed discovery helpers. The transport only takes the resulting socket or session.

### Two-way sync

- Enkaku roles are asymmetric for each transport: one transport carries client→server requests and server→client responses.
- **Option 1, one connection (recommended for sync):** define a `channel` procedure such as `sync`. The initiator opens it, and both sides then stream changes to each other over the same channel. Both sides can initiate, and a simple tie-break (for example lower device ID wins) picks who connects.
- **Option 2, symmetric RPC:** both devices run a `Server`, and each connects to the other, giving two transports. On TCP links this costs one extra connection. On BLE or a single message session it would need multiplexing, so prefer option 1 there.
- Sync semantics (CRDTs, conflict resolution, resume cursors) belong to the app or downstream repos. Enkaku provides the typed pipe, streaming and backpressure.

## Recommendation

1. **Prefer shared infrastructure Wi-Fi (the LAN evaluation) when it exists.** It is the simplest path and works on every platform.
2. **For router-less mobile sync, layer the options by platform pair:**
   - Same ecosystem: Wi-Fi Aware (iOS 26+ / Android 10+ on modern hardware). Fall back to Multipeer on iOS or Nearby on Android, or use `expo-nearby-connections` for both.
   - iOS ↔ Android: BLE first, for discovery, pairing, credential exchange and small syncs. For bulk data, escalate to Android LocalOnlyHotspot + `NEHotspotConfiguration` join + TCP.
   - Revisit cross-platform Wi-Fi Aware once iOS↔Android interop is shown to work, both in Apple's implementation and in a library.
3. **Do not build a Wi-Fi Direct (P2P) transport.** It is Android-only, the UX is clunky, and Wi-Fi Aware and Nearby supersede it.
4. **Enkaku-side work is small and shared with the other evaluations:** the portable byte-stream / socket core and a message-session adapter. The radio and pairing logic should live in app code or a separate integration package, not in RPC core.

## Spike checklist (if pursued)

- Two Android devices: Wi-Fi Aware data path to TCP to `SocketTransport`, running a `sync` channel. Measure throughput and reconnects.
- Two iPhones on iOS 26: the same over `react-native-wifi-aware`. Also try `expo-nearby-connections` (Multipeer) with a message adapter.
- iPhone + Android: BLE exchanges the credentials, the Android phone runs LocalOnlyHotspot, the iPhone joins with `NEHotspotConfiguration`, then TCP. Measure join time, prompts, and the iPhone's internet loss.
- Optional: an iOS 26 ↔ Android Wi-Fi Aware interop attempt, to track readiness.

## Sources

- Apple developer forums, "Wi-Fi Aware between iOS 26 and Android device": https://developer.apple.com/forums/thread/790195
- Apple developer forums, "Is pairing required for Wi-Fi Aware between Android and Apple devices": https://developer.apple.com/forums/thread/791628
- Apple developer forums, "Wi-Fi Aware can't pair with Android Device": https://developer.apple.com/forums/thread/801280
- heise, "Peer-to-peer WLAN by order of the EU: Apple integrates Wi-Fi Aware": https://heise.de/-10446649
- MacRumors, "iOS 26 Adding Two New Wi-Fi Features": https://www.macrumors.com/2025/06/21/ios-26-adding-two-new-wi-fi-features/
- npm registry metadata and READMEs for the listed packages (checked 2026-12-11)
