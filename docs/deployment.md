# Deployment

Raylay runs anywhere — Docker, bare metal, or a single compiled binary with zero dependencies.

## Docker

### Run the prebuilt image (GHCR)

Multi-architecture images (`linux/amd64` and `linux/arm64`) are published to GitHub Container Registry on every release tag:

```bash
docker run -d \
  --name raylay \
  -p 3801:3801 \
  -p 3802:3802 \
  -e STORAGE_BACKEND=sqlite \
  -v raylay-data:/app/data \
  ghcr.io/raylay-io/raylay:latest
```

### Build locally

```bash
docker build -t raylay .
docker run -d \
  --name raylay \
  -p 3801:3801 \
  -p 3802:3802 \
  -e STORAGE_BACKEND=sqlite \
  -v raylay-data:/app/data \
  raylay
```

### docker-compose

```bash
docker compose up -d
```

See the repository root’s `docker-compose.yml` for the full configuration.

## Dockerfile Details

The Dockerfile uses a **two-stage build**:

1. **Build stage** — installs deps, compiles standalone binary with `bun build --compile`
2. **Runtime stage** — minimal Alpine image, non-root user, health check

Key features:
- **Non-root user** — runs as `raylay:raylay`
- **Health check** — `wget` to `/healthz` every 30s
- **Data volume** — `/app/data` for SQLite persistence
- **Minimal image** — only binary + specs, no source code or node_modules

## Environment Variables

See [Configuration](./configuration.md) for all variables.

Key production settings:
```bash
STORAGE_BACKEND=sqlite
SQLITE_PATH=/app/data/raylay.db
LOG_LEVEL=info
CORS_ORIGINS=https://your-domain.com
ROOM_MAX_PEERS=50
WS_MAX_MESSAGE_SIZE=131072
RATE_LIMIT_PER_SEC=100
```

## Build checks

Run `bun run ci` to lint, check types, verify the framework-agnostic client core, and build the server binary, SFU, and documentation. Installation (`bun install`) also builds `client/dist`.

## Production Checklist

- [ ] Set `CORS_ORIGINS` to your domain(s)
- [ ] Set `STORAGE_BACKEND=sqlite` for persistence
- [ ] Set `LOG_LEVEL=info` or `warn`
- [ ] Configure `ROOM_MAX_PEERS` based on expected load
- [ ] Set `WS_AUTH_TIMEOUT_MS` appropriately
- [ ] Set `RATE_LIMIT_PER_SEC` based on use case
- [ ] Mount volume for SQLite data (`/app/data`)
- [ ] Use reverse proxy (nginx/Caddy) for TLS termination
- [ ] Monitor `/healthz` and `/stats` endpoints

## Reverse Proxy (nginx)

```nginx
upstream raylay_http {
  server 127.0.0.1:3801;
}

upstream raylay_ws {
  server 127.0.0.1:3802;
}

server {
  listen 443 ssl http2;
  server_name raylay.example.com;

  ssl_certificate     /etc/ssl/cert.pem;
  ssl_certificate_key /etc/ssl/key.pem;

  # HTTP API
  location /api/ {
    proxy_pass http://raylay_http/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
  }

  # WebSocket
  location /ws {
    proxy_pass http://raylay_ws;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 86400;
  }
}
```

## Monitoring

### Health check
```bash
curl http://localhost:3801/healthz
```

### Server stats
```bash
curl http://localhost:3801/stats
```

Returns:
```json
{
  "totalRooms": 15,
  "activeRooms": 8,
  "totalPeers": 42,
  "uptime": 3600.0,
  "memoryUsage": { "rss": 52428800, "heapTotal": 20971520, "heapUsed": 15728640 }
}
```

### Structured logs

All logs are JSON-structured for easy ingestion by log aggregators:

```json
{
  "ts": "2024-01-01T00:00:00.000Z",
  "level": "info",
  "message": "peer_authenticated",
  "meta": { "roomId": "abc", "peerId": "xyz", "role": "host" }
}
```
