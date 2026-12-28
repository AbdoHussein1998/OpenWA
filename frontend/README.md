# Al-Hakim Frontend

React/Vite dashboard in a standalone folder and Node static-server image.

- `npm ci` installs frontend dependencies.
- `npm run dev` starts Vite with hot reload at `http://localhost:2886` and proxies `/api`, `/socket.io`, `/mcp` to local NestJS port 2785.
- `npm run build` compiles the frontend into `dist/`.
- `node server.mjs` serves a previously built `dist/` on port 4173, only for Nginx upstream use.

For both local servers from one command, go to the **repository root** and run `npm run dev`.

## Logging overview

The admin overview refreshes `GET /api/infra/logs/status` every ten seconds while visible. Optional `hotStorage.stream` fields show backend delivery state, pending bytes and records, acknowledgement timing and reconnects. Older servers can omit them. The browser live feed continues to use authenticated SSE. See the [operations runbook](../backend/docs/logging/11-realtime-operations-runbook.md).

## Chat history controls

Chats load 300 stored messages first. Admin and Operator can load up to 500 earlier messages three times per conversation per rolling day, with three minutes between starts across a session. Refetch requests 300 every ten minutes per conversation. Previously stored pages count. Live results may be partial and media may be unavailable.


## Stored session recovery

See the [session recovery runbook](../backend/docs/session-recovery-runbook.md) for stale connection status, Admin review, migration order and deployment checks. External recovery defaults to off.
