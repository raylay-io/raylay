# What is Raylay?

Raylay is a TypeScript SDK and a self-hosted server for shared rooms. Use the SDK to pair nearby devices or add calls to an existing application. Run the server when you need room tokens, shared state, presence or signaling.

## One room model across four scales

<RaylayDiagram name="spectrum" caption="Raylay lets you move from zero servers to a full self-hosted platform without changing how your application thinks about rooms." />

| Scale | What you run | Best for |
|---|---|---|
| **0 servers (`EdgeMesh`)** | Static web page only | Instant device-to-device pairing over QR codes, offline or air-gapped data sync |
| **Your existing backend** | `@raylay-io/client` + `TransportAdapter` | Drop-in 1:1 and small-group audio/video calls inside an existing chat, CRM, or LMS |
| **1 laptop on LAN** | Raylay Server behind your HTTPS proxy | Interactive lectures, workshops, and live demos where phones join by QR |
| **Self-hosted server** | Single Bun binary or Docker + optional SFU/TURN | Persistent rooms, signaling, shared state and group calls |

## SDK and server

1. **Client SDK (`@raylay-io/client`)** — Framework-independent TypeScript core for WebSocket rooms (`RaylayClient`), WebRTC media & calls (`joinCall`, `Room`, `CallController`, `AudioSink`), hybrid data channels (`DataChannels`), and direct QR pairing (`EdgeMesh`), plus thin React and Vue bindings.
2. **Self-hosted Server (`server/`)** — Bun + Elysia runtime providing HTTP room management, WebSocket relay/broadcast/state/presence, ephemeral HMAC TURN credentials, webhooks, lifecycle hooks, middleware, and an optional experimental SFU (`sfu/`).

## Where to go next

- Want to see concrete recipes? Read [Use cases](./use-cases.md).
- Want the full mental model in one page? Read [Core concepts](./concepts.md).
- Ready to run code? Jump to [Quickstart](./getting-started.md).
- Evaluating alternatives? Read [When to choose Raylay](./comparison.md).
