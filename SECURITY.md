# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Raylay (server authentication, token handling, WebSocket/SFU isolation, or TURN credential issuance), **please do not open a public GitHub issue**.

Instead, report it privately via GitHub Security Advisories for this repository, or contact the maintainers directly with:

- Affected component (`server/`, `@raylay-io/client`, or `sfu/`)
- Steps to reproduce or a minimal proof of concept
- Potential impact and any suggested remediation

We will acknowledge receipt and work with you on a coordinated fix and disclosure.

## Deployment Security Checklist

Before exposing a self-hosted Raylay instance to the internet:

- Set `API_KEY` to protect management HTTP endpoints (`POST /create-room`, `GET /rooms`, `DELETE /rooms/:id`, etc.).
- Set `SUPERADMIN_TOKEN` if you use operator or server-inspection endpoints.
- Configure `CORS_ORIGINS` to your application origins instead of `*`.
- Run behind TLS (`https://` / `wss://`); browsers require a secure context for `getUserMedia` and WebRTC media.
- Protect your `TURN_SHARED_SECRET` and use time-limited credentials (`TURN_CREDENTIAL_TTL_SECONDS`).

See [docs/security.md](./docs/security.md) for the full operational security guide.
