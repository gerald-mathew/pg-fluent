# Changelog

Notable changes to pg-fluent. Releases before 0.2.0 predate this file.

## 0.5.0 - 2026-12-05

### Breaking

- Error `details`/`hint` now use `null` when absent (PostgREST-compatible wire shape) instead of empty strings.
- `Executor.stream()` accepts an optional `AbortSignal` parameter (custom executor implementations must update their signature).
- `@opentelemetry/api` peer range widened to `^1.9.0`.

### Added

- Streaming reads now honor request abort/timeout signals.
- Read replicas can be configured on single/top-level connection configs (`replicas`).
- GitHub Packages mirror publish is gated on successful CI and verifies tag/version.
- Gen-types supports overloaded RPC signatures and aligns OUT/INOUT arguments.

### Fixed

- SQL injection hardening for COPY table identifiers; COPY now destroys pooled connections on non-completed failures and closes async iterators.
- Classified-shaped errors are redacted before responses; observability/log hooks are fail-safe and redact error messages.
- Planner/parser fixes: `isdistinct` null/boolean handling, plan-only related-order resolution, generated-column rejection for simple insert/PATCH, dotted JSON-path order parsing, and non-count `*` aggregate rejection.
- Adapter/exec fixes: abort checks after pool connect, timeout/abort for max-affected/`tx=rollback`/EXPLAIN paths, safer savepoint rollback handling, and per-call `db.unsafe()` opt-in (no global guard mutation).
- Router/listen/schema fixes: stream replica failover, read-your-writes refresh after transactions, subscribe/listen connect-failure handling, stop/connect race hardening, schema PK TOCTOU handling.
- Response fixes: counted PATCH/DELETE minimal `Content-Range`, CSV/GeoJSON non-array body guard, CSV formula neutralization on export, and missing HTTP status text mappings.
- CLI/gen-types fixes: redacted connection-string errors, unique-index one-to-one detection ignores partial/include-only indexes.

## 0.4.2 - 2026-12-05

### Added

- PostgreSQL 19 support, including integration coverage in CI.

### Changed

- Bumped `@supabase/postgrest-js` to `2.120.0` and refreshed transitive
  dependencies.

### Fixed

- Resolved `npm audit` findings for `cross-spawn` and `minimatch` via updated
  overrides.

## 0.4.1 - 2026-11-30

### Changed

- Version-only release; no functional changes.

## 0.4.0 - 2026-11-29

### Added

- Schema cache now has TTL, LRU eviction, stampede de-duplication, generation-aware
  refresh, and explicit `pg_catalog` qualification for all catalog lookups.
- LISTEN/NOTIFY now supports quoted channel names, deferred `UNLISTEN`, per-channel
  re-LISTEN retries, NOTICE events, and safe callback draining on `stop()`.
- New unit coverage for planner, parser, cache, COPY, RPC, redaction, retries,
  observability, embeds, clients, and LISTEN state transitions.

### Changed

- Upserts preserve omitted columns, batch inserts bind rows as a single JSONB
  parameter, and embedded filters are resolved for mutations.
- RPC overloads are disambiguated by argument types; `json[]`/`jsonb[]` arguments,
  cast modifiers, and scalar-result filters are handled explicitly.
- COPY now validates formats and table names, escapes delimiters and control
  characters, applies backpressure to async iterables, and destroys connections
  after stream failures.
- Transaction clients no longer share the parent's schema cache, and `close()`
  now invalidates derived clients consistently.

### Fixed

- Self-referential and composite-FK embeds, spread embeds, nested `!inner`
  filters, and multi-level relation filters.
- PATCH array validation, `GROUP BY *` with aggregates, and text-search config
  validation.
- Secret redaction in nested errors, awaited OpenTelemetry span cleanup, retry
  classification, primary routing for NOTIFY, and stream/connection cleanup.
- Parser handling of JSON path escapes, quoted identifiers, CSV column names,
  list escapes, order modifiers, and resource names.

## 0.3.0 - 2026-11-13

### Changed

- Plain reads (`select`, and streaming reads) now apply the filter directly to the
  source table instead of wrapping it in a `pgfl_filtered` CTE. The CTE is emitted
  only when the request needs it: `count: 'exact'` or a top-level `!inner` embed.
  Generated SQL is simpler and no longer depends on the planner inlining the CTE.
- When the CTE is still required, it is rendered `AS NOT MATERIALIZED` (PostgreSQL
  12+), so an exact count and the page query share one filtered scan instead of
  materializing every matching row. Caveat: a filter containing a volatile function
  (for example `random()`) is evaluated once per reference, so the count and the
  returned page can disagree.
- Deduplicated the per-row SELECT rendering for reads and streaming reads behind
  `renderInnerSql` and `withFilteredCte`.

### Added

- `.toSQL({ shape: 'data' })` returns row-returning SQL without the JSON response
  wrapper. No-argument `.toSQL()` is unchanged.
- Reads now retry serialization failures (`40001`) and deadlocks (`40P01`); writes
  are still never retried.

### Fixed

- `count=planned` now returns the PostgreSQL planner's row estimate; `count=estimated`
  returns an exact count up to `maxRows` and an estimate above it, matching PostgREST.
- Count queries now include `!inner` embed conditions, so counts agree with the
  returned rows.
- Count query failures now fail the request instead of silently omitting the count.
- Hardened `limit`/`offset`/`timeout` parsing to safe integers.

### Tests

- Added unit coverage for inline table reads, no-filter reads, the non-materialized
  exact-count CTE, and inline streaming.
- Added an `EXPLAIN` regression test asserting plain reads do not produce a
  `CTE Scan`.

## 0.2.1 - 2026-11-08

### Fixed

- `select('*')` combined with embeds emitted invalid SQL.
- npm audit findings resolved via the `minimatch` override.

### Changed

- Bumped `@supabase/postgrest-js` to `2.119.0`.
- Refreshed dev dependencies (ESLint 10, typescript-eslint, Vitest 5, tsup 9).

## 0.2.0 - 2026-10-13

### Added

- Embedded-filter guard, differential test suite, ESLint and coverage reporting,
  and trusted publishing from CI.
