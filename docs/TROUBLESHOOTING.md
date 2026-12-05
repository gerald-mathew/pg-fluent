# Troubleshooting

## No rows / cardinality errors

- `data: []` (or `null` for `maybeSingle()`) with no error means the query succeeded but matched no rows.
- `PGRST116` (406) means a single-object response was requested but zero or multiple rows were returned.

## Unfiltered mutation blocked

- `PGFLUENT_UNFILTERED_MUTATION` means a PATCH/DELETE had no filters. Add a filter, or opt in explicitly with `.allowUnfiltered()` / `allowUnfilteredMutations: true`.

## Timeouts / aborts

- `PGFLUENT_TIMEOUT` (504) indicates a statement timeout.
- `PGFLUENT_ABORTED` indicates the request signal was aborted.
- For per-request control use `.timeout(ms)` / `.abortSignal(signal)`.

## Connection / pool errors

- `PGFLUENT_CONNECTION` / `PGFLUENT_POOL_EXHAUSTED` indicate connection-pool or connectivity issues. Check `connectionString`, pool limits, and database availability.
- Streaming and COPY failures destroy affected pooled connections so poisoned connections are not reused.

## LISTEN/NOTIFY

- LISTEN requires a direct/session connection; transaction-mode poolers (e.g. PgBouncer transaction pooling) are not compatible.
- Notifications missed during disconnect are lost (PostgreSQL semantics). Use `listen(..., { onReconnect })` to re-sync.
- `listen()` is unavailable inside transaction clients.

## Schema cache / type generation

- If schema changes are not reflected, call `await db.refreshSchema()`.
- For NOTIFY-driven refresh, see `docs/schema-notify.sql`.
- `pg-fluent gen types` requires a reachable database and never prints the connection string.

## RLS / auth

- `pg-fluent` runs SQL as the configured database role. Supabase RLS policies for `anon`/`authenticated` JWT contexts are not emulated automatically. Use a least-privilege role and do not expose the client to untrusted input.
