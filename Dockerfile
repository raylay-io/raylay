# ── Stage 1: Build ────────────────────────────────────────────────────────────
FROM oven/bun:1-alpine AS build

WORKDIR /app

# Workspace manifests must be present so `bun install --frozen-lockfile` sees
# the same workspace set as bun.lock. The root `prepare` script also builds
# client during install, so its sources have to be here too.
COPY package.json bun.lock* tsconfig.json ./
COPY client/ client/
COPY sfu/ sfu/

RUN bun install --frozen-lockfile

# `server/` is not read by `bun install`, so it is copied after the install layer:
# edits to server code then reuse the (slow) dependency layer.
COPY server/ server/
COPY specs/ specs/

# @raylay-io/sfu is consumed as compiled dist by the server binary.
RUN bun run --cwd sfu build

# Build standalone binary
RUN bun build --compile --minify --bytecode --sourcemap ./server/main.ts --outfile ./raylay

# ── Stage 2: Runtime ─────────────────────────────────────────────────────────
FROM oven/bun:1-alpine AS runtime

WORKDIR /app

# Create non-root user
RUN addgroup -S raylay && adduser -S raylay -G raylay

# Copy built binary + specs
COPY --from=build /app/raylay ./raylay
COPY --from=build /app/specs/ ./specs/

# Create data directory for SQLite
RUN mkdir -p /app/data && chown -R raylay:raylay /app/data

# Switch to non-root
USER raylay

# Default ports
EXPOSE 3801 3802

# Default env vars
ENV HTTP_PORT=3801 \
    WS_PORT=3802 \
    HOST=0.0.0.0 \
    STORAGE_BACKEND=memory \
    SQLITE_PATH=/app/data/raylay.db \
    LOG_LEVEL=info

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3801/healthz || exit 1

ENTRYPOINT ["./raylay"]
