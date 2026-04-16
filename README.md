# gears-desktop-pc

Windows desktop application foundation for Gears.

Current scaffold:

- `frontend/` - Next.js 16 + TypeScript + Tailwind (UI shell)
- `backend/` - Go HTTP API (health + SSE starter)

## Run backend

```powershell
cd backend
go run ./cmd/server
```

Backend defaults to `http://127.0.0.1:8088`.

## Run frontend

```powershell
cd frontend
npm run dev
```

Frontend defaults to backend URL `http://127.0.0.1:8088`.
Override with env var in `frontend/.env.local`:

```env
NEXT_PUBLIC_BACKEND_BASE_URL=http://127.0.0.1:8088
```

## Immediate roadmap

1. Add workspace open/list/current UI against backend routes.
2. Add watch start/stop actions.
3. Stream and render watch logs/inbox in real time.
4. Add Tauri host shell and sidecar process control.
