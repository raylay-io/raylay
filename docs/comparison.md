# When to choose Raylay

There are mature, well-engineered platforms for real-time collaboration and video infrastructure. Raylay does not try to replace all of them — it is built for teams who want **one self-hosted, framework-independent room engine** instead of stitching together separate SaaS products or writing WebRTC and WebSocket plumbing from scratch.

## Decision guide by scenario

| What you are building | Best fit | Why |
|---|---|---|
| **1:1 or small-group calls inside an existing app** (chat, CRM, LMS) | **Raylay** | `@raylay-io/client` plugs into your existing WebSocket via `TransportAdapter` — no separate media server or vendor lock-in. |
| **Interactive rooms** (workshops, lectures, lobbies, shared tools) with self-hosting | **Raylay** | Rooms, roles, presence, shared state, and optional media share one lightweight Bun server and MIT license. |
| **On-premise, LAN, or air-gapped rooms** | **Raylay** | Runs as a single binary on your LAN or through direct QR pairing with `EdgeMesh`. |
| **Large-scale video conferencing (20–1000+ users), SIP, or native mobile SDKs** | **LiveKit** | Distributed Go SFU, simulcast/SVC, iOS/Android/Flutter SDKs, recording/egress, and telephony. |
| **Google Docs / Figma-style offline CRDT document editing** | **Liveblocks** or **Yjs + Hocuspocus** | Purpose-built CRDT merge engines, rich-text bindings (Tiptap/Lexical), and managed comment threads. |
| **Global edge stateful rooms with zero ops** | **PartyKit / Cloudflare Durable Objects** | Managed edge distribution on Cloudflare's network with no servers to operate. |

## Where Raylay's design pays off

### 1. Keep your own backend for calls
Most teams already run a backend with authentication and a WebSocket or message bus. Standing up a full media platform just for 1:1 or 4-person calls is often overkill, while raw `RTCPeerConnection` leaves you debugging glare, autoplay blocking, speaking indicators, and device error normalization across browsers.

Raylay gives you `joinCall()`, `CallController` (invite/accept/decline/busy/timeout), `AudioSink`, `AudioLevelMonitor`, and `useMediaRoom` over a 10-line `TransportAdapter`.

### 2. One model across the entire deployment spectrum
You do not have to maintain separate architectures for local demos, on-premise deployments, and cloud self-hosting:
- **Zero servers:** `EdgeMesh` pairs two devices over compact QR payloads.
- **One laptop on LAN:** Run Raylay Server behind an HTTPS proxy so phones join a workshop or lecture over Wi-Fi.
- **Self-hosted production:** `bun build --compile` produces a single executable with SQLite persistence, TURN credential minting, webhooks, and metrics.

### 3. Honest boundaries to know upfront
- **SFU maturity:** Raylay's server-side SFU (`sfu/`) is experimental and single-node. For large broadcast calls or multi-region SFU clusters, use LiveKit.
- **State model:** Server room state uses host-owned JSON replacement, not CRDTs. Concurrent editors need an operation-based model over `relay` or `DataChannels` (or Yjs alongside Raylay).
- **NAT traversal:** Like any WebRTC stack, reliable calls across corporate firewalls require a STUN/TURN server (such as `coturn`). Raylay includes a Docker Compose setup and ephemeral TURN credential endpoint, but you still host or provide TURN.
