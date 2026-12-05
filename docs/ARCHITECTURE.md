# Architecture

`pg-fluent` executes PostgREST-style requests directly against PostgreSQL.

## Request flow

1. **Fluent call** (`from().select()...`) is built by `@supabase/postgrest-js`.
2. **Adapter** (`src/adapter/fetch.ts`) intercepts the request and parses method, path, headers, query params, and Prefer options.
3. **Parser** (`src/parser/*`) turns URL/query syntax into a typed request plan input (select tree, filters, order, embeds, mutation payload, RPC args).
4. **Schema cache** (`src/schema/cache.ts`) introspects `pg_catalog` for tables/columns/PKs/relationships (TTL/LRU/stampede-safe, refreshable).
5. **Planner** (`src/planner/*`) resolves relationships and builds SQL for reads, writes, RPC, embeds, and count variants.
6. **SQL/exec** (`src/sql/*`, `src/exec/*`) quotes identifiers/literals safely, binds parameters, applies timeout/abort, and runs via `pg` (pool or dedicated tx client). Routing (`src/connections/router.ts`) can send eligible reads to replicas.
7. **Response** (`src/response/*`) shapes results into PostgREST-compatible JSON/CSV/GeoJSON/error envelopes and status codes.

## Key behaviors

- **Safety:** values are parameterized; identifiers/structure are validated and quoted. `db.unsafe()` is the explicit raw-SQL escape hatch.
- **Transactions:** `db.transaction()` uses a dedicated client; nested calls use savepoints.
- **LISTEN/NOTIFY:** `src/listen/manager.ts` uses a dedicated non-pooled connection, reconnects with backoff, and re-LISTENs channels.
- **COPY:** `src/copy/copy.ts` streams rows via `pg-copy-streams`; failures destroy the pooled connection instead of reusing a poisoned COPY state.
- **Observability:** `src/observability/index.ts` emits optional query events/logs and OTel spans; hooks are fail-safe and secrets are redacted.
