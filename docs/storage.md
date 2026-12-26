# Storage

Raylay supports two storage backends, selected via the `STORAGE_BACKEND` environment variable.

## In-Memory (Default)

```bash
STORAGE_BACKEND=memory  # or just don't set it
```

All data lives in a `Map`. Fast and simple, but lost on restart. Good for development and stateless deployments.

## SQLite (Persistent)

```bash
STORAGE_BACKEND=sqlite
SQLITE_PATH=./data/raylay.db
```

Persists rooms and peers across restarts. Uses WAL mode for concurrent read/write performance and keeps a token cache in memory for fast lookups.

### Features

- Automatic schema creation on first run
- Foreign key constraints (peers cascade-delete with their room)
- Indexed token lookups
- `sync()` method to persist room state changes

### Schema

The `rooms` table stores room configuration and state. The `peers` table stores connected peers and cascade-deletes when a room is removed.

```sql
CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  access_token TEXT NOT NULL UNIQUE,
  host_token TEXT NOT NULL UNIQUE,
  host_id TEXT,
  mode TEXT NOT NULL DEFAULT 'broadcast',
  relay_enabled INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE peers (
  id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  role TEXT NOT NULL,
  last_seen INTEGER NOT NULL,
  connection_type TEXT,
  network_location TEXT DEFAULT 'unknown',
  last_ping INTEGER,
  PRIMARY KEY (id, room_id),
  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);
```

### Data Directory

When using SQLite, the data directory is created automatically. In Docker, it's mounted as a volume:

```yaml
volumes:
  - raylay-data:/app/data
```

## IRoomRepository Interface

Both backends implement this interface. Switching between them requires only changing the `STORAGE_BACKEND` environment variable.

```typescript
interface IRoomRepository {
  create(room: Room): Promise<Room>;
  findById(id: string): Promise<Room | null>;
  findByAccessToken(token: string): Room | null;
  findByHostToken(token: string): Room | null;
  deleteById(id: string): Promise<boolean>;
  list(): Room[];
  cleanup(opts?: CleanupOptions): void;
}
```

## Cleanup

Both backends run periodic cleanup:

- **Max room age** — rooms older than `ROOM_MAX_AGE_MS` (default: 1 hour) are deleted
- **Empty room idle** — empty rooms idle for `ROOM_EMPTY_IDLE_MS` (default: 10 min) are deleted
- **Cleanup interval** — runs every `ROOM_CLEANUP_INTERVAL_MS` (default: 60 sec)

## Custom Storage Backend

To use a different store (Redis, Postgres, etc.), implement the `IRoomRepository` interface and instantiate it in `main.ts`:

```typescript
import { IRoomRepository } from '@/domain/interfaces/RoomRepository';

class RedisRoomRepository implements IRoomRepository {
  // ... implement all methods
}
```

Then instantiate it in `main.ts`.
