# Contributing to Raylay

Keep the first room as easy to run as it is today. Someone syncing a slide between two participants should be able to add calls later without changing how they publish state.

## Designing an SDK change

- **Start with a working room.** Show the smallest change to a real example that solves the problem. Prefer an existing room event or transport adapter when it fits.
- **Keep capabilities independent.** A state-only client needs no media permissions. Calls can use the application's signaling channel. Pairing by QR should work without starting the server. Keep framework bindings behind their own imports.
- **Leave control with the application.** Document who can change state, which messages reach late joiners, where traffic goes and how callers release resources. Ask for device access only when the user selects a feature that needs it.
- **Keep imports free of side effects.** The client declares `sideEffects: false`. Start connections, timers and device capture through explicit calls. Avoid module-level registration and global mutations.

## Reviewing an SDK release

1. Run the previous [quickstart](./docs/getting-started.md) unchanged with the candidate package. Check that the guest still confirms the host's slide and the process exits.
2. Show the example with the new option enabled and with it removed. Compare required imports, dependencies, setup, network requests and permissions.
3. Compare the **same** consumer on both versions with the same bundler. After building the packages, run `bun build examples/quickstart.js --target=browser` and inspect the included modules. Check the minified output separately. Explain any added cost in the release notes.
4. Exercise the affected lifecycle, including failure and cleanup. For changes to a message format, check compatibility with previously issued messages and document any migration.

## Requirements

- [Bun](https://bun.sh/) 1.x (tested with Bun 1.4+)
- A modern browser with WebSocket and WebRTC support

## Local setup

From the repository root, run `bun install` and `bun run dev`.

See the [repository layout](./README.md#repository-layout) for the server, SDK and SFU paths.

## Quality Checks

Run the full check suite before opening a pull request:

```bash
bun run ci
```

ESLint covers the server, client, SFU and JavaScript example. Run `bun run lint:fix` to apply automatic fixes.

Individual checks:

```bash
bun run lint
bun run typecheck
bun run build
bun run build:sfu
bun run docs:build
```

## Guidelines

- Keep React and Vue imports in their optional framework adapters.
- Avoid `any` in public TypeScript APIs.
- Use abstract examples in documentation (`shared-room`, `participant-a`, `example.com`).
