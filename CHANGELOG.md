# Changelog

All notable changes to Raylay are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Select microphones and cameras by device ID or cycle through inputs in `joinCall`, `Room` and React's `useMediaRoom`. Sessions and rooms forward the browser's `devicechange` event.
- Configure `meshThreshold` for larger direct calls or a different handoff point to the SFU. The default remains three participants including the local user.

### Fixed

- Preserve mute and active inputs when switching devices, release disconnected tracks and discard late capture results after cancellation.
- Replace active RTP tracks in mesh and SFU, retaining the selected inputs for late joiners.
- Restore mesh calls after signaling reconnects, handle simultaneous negotiation and propagate the active SFU mode to late joiners.
- Route SFU ICE candidates to the negotiated transport and gather candidates once for bundled audio and video.

## [0.1.0] — 2026-12-26

Initial public release of **Raylay Client SDK (`@raylay-io/client`)**, **Raylay Server**, and the experimental **SFU (`@raylay-io/sfu`)**.

### Added

- **Client SDK (`@raylay-io/client`)**
  - Framework-agnostic TypeScript core (`RaylayClient`) with auto-reconnect, outbound message buffering, presence, host-owned shared `roomState`, `broadcast`, `relay`, direct messages, and clock sync.
  - Drop-in WebRTC calls (`joinCall`, `Room`, `CallController`, `AudioSink`, `AudioLevelMonitor`, `IceServerProvider`) working over either Raylay Server or any existing signaling backend via `createTransport` / `TransportAdapter`.
  - Zero-server P2P pairing (`EdgeSession`, `EdgeMesh`, `EdgeMeshRoom`) with compact base64 offer/answer payloads and WebRTC data channels.
  - Optional framework adapters: `@raylay-io/client/react`, `@raylay-io/client/react-media`, `@raylay-io/client/react-room`, `@raylay-io/client/react-edge`, and `@raylay-io/client/vue`.
- **Raylay Server (`server/`)**
  - HTTP management API (`POST /create-room`, `POST /resolve-token`, `POST /claim-host`, `POST /turn-credentials`, roles & permissions, snapshots, audit trail, OpenAPI `/api-docs` and `/docs`).
  - WebSocket room hub for authentication, presence, trusted WebRTC signaling (`offer` / `answer` / `ice`), shared room state, relay, and broadcast.
  - In-memory and SQLite storage backends, rate limiting, API key & admin authentication, webhooks, lifecycle hooks, middleware, `/healthz`, and `/metrics`.
  - Single-binary Bun build and multi-stage `Dockerfile` + `docker-compose.yml`.
- **Experimental SFU (`sfu/`)**
  - Single-node server-side WebRTC SFU built on `werift` for routing RTP/RTCP in larger group calls when P2P mesh scales out.
- **Documentation & Quickstart**
  - Two-participant terminal quickstart (`examples/quickstart.js`).
  - Full VitePress documentation site covering SDK usage, calls, Edge pairing, protocols, and self-hosting.
