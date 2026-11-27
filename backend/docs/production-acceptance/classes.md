# Production acceptance components

| Component | Responsibility |
| --- | --- |
| `acceptance/check-compose.mjs` | Renders each Compose configuration in isolation and validates defaults and the staging mount without logging rendered values |
| `acceptance/check-dashboard.mjs` | Serves the built dashboard with loopback fixtures and verifies responsive admin and viewer behavior in Chrome |
| `acceptance/compose.evidence.yml` | Binds an existing evidence file to the staging API container read-only |
| `loadMigrationFiles` | Discovers timestamped data or main migrations for the running build |
| `backend/scripts/pg-uuid-smoke.js` | Applies the compiled data migrations to disposable PostgreSQL and checks UUID defaults |
| `backend/test/setup-e2e.ts` | Points e2e boot at disposable SQLite stores and uses the migrated schemas |
| `Proxies` and `proxyClient` | Gate retries on server capabilities and cancel operation reads when the page stops observing them |
| `ProxyBadge` | Displays persisted assignment, explicit direct routing or an unknown assignment |
| `RoleRoute` | Restricts dashboard navigation using the authenticated role |
| `check-i18n-parity.mjs` | Checks source locale parity, placeholders and exact existing fallback allowances |
