# desktop-pc backend

Minimal Go backend for the Windows desktop app.

## Run

```powershell
cd backend
go run ./cmd/server
```

Canonical packaged binary name:

```powershell
go build -o gears_desktop_backend.exe ./cmd/server
```

Default address: `:8088`

Environment override:

- `DESKTOP_PC_BACKEND_ADDR` (for example `127.0.0.1:8090`)

## Endpoints

- `GET /health` - service health and UTC timestamp
- `GET /events/stream` - Server-Sent Events heartbeat stream (5s interval)
- `GET /api/workspaces` - list registered desktop workspaces
- `GET /api/workspaces/current` - get active workspace
- `POST /api/workspaces/open` - open/register workspace and set active (`{ "path": "C:/path" }`)
- `POST /api/workspaces/use` - set active by id (`{ "id": 1 }`)
- `GET /api/watch/status?path=...` - get watch status for workspace
- `POST /api/watch/start` - start watch for workspace (`{ "path": "C:/path" }`)
- `POST /api/watch/stop` - stop watch for workspace (`{ "path": "C:/path" }`)
- `GET /api/logs/watch/stream` - SSE stream of backend watch log lines
- `POST /api/db/preset-query` - run preset project DB query (`{ "preset": "command_log|projects|content_items", "limit": 100 }`)

## Optional Environment

- `DESKTOP_PC_GEARS_PATH` absolute path to `gears` or `gears.exe`.
	Use this when the CLI is not discoverable on PATH.
