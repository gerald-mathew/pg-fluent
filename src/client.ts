import pg from 'pg'
import { PostgrestClient, type PostgrestClientOptions } from '@supabase/postgrest-js'
import { PgFluentError } from './errors/index.js'
import { createFetchAdapter } from './adapter/fetch.js'
import { PgExecutor, type Executor, type TransactionOptions } from './exec/executor.js'
import type { RetryConfig } from './exec/retry.js'
import { Instrument, type Logger, type QueryEvent } from './observability/index.js'
import { installExtensions } from './extensions/to-sql.js'
import {
  makeIdentifier,
  makeSqlTag,
  runUnsafe,
  type IdentifierFragment,
  type RawResult,
  type SqlTag,
} from './raw/index.js'
import { buildErrorResponse, classifyError } from './response/error.js'
import type { ConnectionConfig, RoutedConnectionConfig, SingleConnectionConfig } from './connections/types.js'
import { isRouted } from './connections/types.js'
import { RoutingExecutor } from './connections/router.js'
import type { RouteContext } from './connections/router.js'
import { assertChannel, ListenManager } from './listen/manager.js'
import type { ListenMeta, ListenOptions, ListenSubscription } from './listen/manager.js'
import { runCopy, type CopyFromOptions } from './copy/copy.js'
import { PRIMARY_HEADER } from './extensions/constants.js'

export type { RetryConfig } from './exec/retry.js'
export type { ConnectionConfig, SingleConnectionConfig, RoutedConnectionConfig } from './connections/types.js'
export type { ReplicaConfig } from './connections/types.js'
export type { ListenMeta, ListenOptions, ListenSubscription } from './listen/manager.js'
export type { CopyFromOptions } from './copy/copy.js'

export interface PoolOptions {
  max?: number
  idleTimeoutMillis?: number
  connectionTimeoutMillis?: number
}

export interface PgFluentConfig {
  connectionString?: string
  host?: string
  port?: number
  database?: string
  user?: string
  password?: string
  ssl?: pg.PoolConfig['ssl']
  schemas?: string[]
  pool?: pg.Pool | (pg.PoolConfig & PoolOptions)
  maxRows?: number
  statementTimeoutMs?: number | null
  allowUnfilteredMutations?: boolean
  retries?: RetryConfig
  logger?: Logger
  onQuery?: (event: QueryEvent) => void
  /** Log parameter values (opt-in). Redact named columns via `redactColumns`. */
  logParams?: boolean
  redactColumns?: string[]
  /** Enable OpenTelemetry spans when `@opentelemetry/api` is installed. */
  telemetry?: boolean
  connections?: Record<string, ConnectionConfig>
  defaultConnection?: string
  /** Read replicas for the top-level/default connection. */
  replicas?: import('./connections/types.js').ReplicaConfig[]
}

export interface PgFluentExtras<Database = unknown> {
  readonly $pool: pg.Pool
  close(options?: { timeoutMs?: number }): Promise<void>
  /**
   * Run `fn` on a single dedicated connection inside a transaction. Nested
   * calls use savepoints. Throws (and rolls back) if `fn` throws; call
   * `trx.rollback()` to roll back deliberately and resolve with `undefined`.
   */
  transaction<T>(
    fn: (trx: PgFluentClient<Database>) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T>
  /** Alias for {@link transaction} when nesting; rolls back to a savepoint. */
  savepoint<T>(fn: (trx: PgFluentClient<Database>) => Promise<T>): Promise<T>
  /** Deliberately roll back the enclosing transaction. */
  rollback(): never
  /** Safe tagged-template SQL; interpolations are bound as parameters. */
  sql: SqlTag
  /** Execute a trusted SQL string with bound parameters. */
  unsafe<T = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[]
  ): Promise<RawResult<T>>
  /** Build a safely-quoted identifier fragment for use inside `sql`. */
  identifier(name: string): IdentifierFragment
  /** Switch to a named connection. */
  connection(name: string): PgFluentClient<Database>
  /** Force this read to execute against the primary instance. */
  primary(): PgFluentClient<Database>
  /** Clear the schema cache and wait for in-flight catalog loads. */
  refreshSchema(): Promise<void>
  /** Send a PostgreSQL notification. Payload is limited to 8000 bytes. */
  notify(channel: string, payload?: string): Promise<void>
  /**
   * Subscribe to a channel on a dedicated, non-pooled connection shared across
   * channels. Reconnects automatically (backoff + jitter) and re-`LISTEN`s on
   * every channel after reconnection.
   */
  listen(
    channel: string,
    callback: (payload: string, meta: ListenMeta) => void,
    options?: ListenOptions
  ): Promise<ListenSubscription>
  unlisten(channel: string): Promise<void>
  unlistenAll(): Promise<void>
  /**
   * Bulk-load rows via COPY FROM STDIN. Requires the optional peer dependency
   * `pg-copy-streams`. Not available inside transactions.
   */
  copyFrom(
    table: string,
    rows: readonly Record<string, unknown>[] | AsyncIterable<Record<string, unknown>>,
    options?: CopyFromOptions
  ): Promise<{ data: { rowCount: number } | null; error: unknown | null }>
}

/**
 * Client options for a database type. Honours a generated
 * `Database['__InternalSupabase']` override when present; otherwise assumes
 * PostgREST 13 (the features pg-fluent implements, e.g. `maxAffected`, spread).
 */
type ClientOptionsFor<Database> = 0 extends 1 & Database
  ? { PostgrestVersion: '13' }
  : Database extends { __InternalSupabase: infer I extends PostgrestClientOptions }
    ? I
    : { PostgrestVersion: '13' }

export type PgFluentClient<Database = any> = PostgrestClient<
  Database,
  ClientOptionsFor<Database>
> &
  PgFluentExtras<Database>

export const DEFAULT_MAX_ROWS = 1000
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30000
export const DEFAULT_RETRIES: RetryConfig = { max: 2, backoffMs: 50, idempotent: true }

const ROLLBACK = Symbol('pgfluent.rollback')

/** Shared by a client and every derived view (`primary()`, transaction clients). */
interface ClosedState {
  closed: boolean
}

function closedError(): PgFluentError {
  return new PgFluentError('PGFLUENT_CLOSED', 'Client is closed')
}

/** Guard every executor entry point so use-after-close cannot reach `pg`. */
function guardExecutor(executor: Executor, state: ClosedState): Executor {
  const check = (): void => {
    if (state.closed) throw closedError()
  }
  return {
    query(text, values, ctx) {
      check()
      return executor.query(text, values, ctx)
    },
    transaction(fn, options) {
      check()
      return executor.transaction(fn, options)
    },
    queryWithSignal: executor.queryWithSignal
      ? (text, values, signal, ctx) => {
          check()
          return executor.queryWithSignal!(text, values, signal, ctx)
        }
      : undefined,
    stream: executor.stream
      ? async function* (text, values, ctx, signal) {
          check()
          yield* executor.stream!(text, values, ctx, signal)
        }
      : undefined,
  }
}

/** Guard the fetch boundary used by the PostgREST builders. */
function guardFetch(fetchFn: typeof fetch, state: ClosedState): typeof fetch {
  const guarded = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    // Returning a classified response keeps the `{ data, error }` contract of
    // the PostgREST builders (and `.throwOnError()` still throws the same code).
    if (state.closed) return buildErrorResponse(closedError())
    return fetchFn(input, init)
  }) as typeof fetch
  const schemaCache = (fetchFn as any)?._schemaCache
  if (schemaCache !== undefined) (guarded as any)._schemaCache = schemaCache
  return guarded
}

interface BuiltOptions {
  schemas: string[]
  defaultSchema: string
  maxRows: number
  allowUnfilteredMutations: boolean
  retries: RetryConfig
  instrument: Instrument
  /** Build clients for named connections. */
  getNamedClient?: (name: string) => PgFluentClient<any> | undefined
  /** LISTEN/NOTIFY manager (top-level clients only). */
  listener?: ListenManager
  /** Pin this client's requests to the primary (client-level `.primary()`). */
  forcePrimary?: boolean
  /** Derived view client: `close()` is a no-op; shares the parent's pools. */
  view?: boolean
  /** True for clients created inside `transaction()`. */
  inTransaction?: boolean
  /** Error listeners for pools to remove on close. */
  poolErrorListeners?: Array<{ pool: pg.Pool; listener: (err: unknown) => void }>
  /** Shared with derived clients so closing the root invalidates all views. */
  closed: ClosedState
}

function buildPoolForSingle(
  config: SingleConnectionConfig,
  statementTimeoutDefault: number | null,
  schemas: string[] = []
): { pool: pg.Pool; owned: boolean; onIdleError: (err: unknown) => void } {
  if (config.pool instanceof pg.Pool) {
    return { pool: config.pool, owned: false, onIdleError: () => {} }
  }
  const poolConfig: pg.PoolConfig = {}
  if (config.connectionString !== undefined) poolConfig.connectionString = config.connectionString
  if (config.host !== undefined) poolConfig.host = config.host
  if (config.port !== undefined) poolConfig.port = config.port
  if (config.database !== undefined) poolConfig.database = config.database
  if (config.user !== undefined) poolConfig.user = config.user
  if (config.password !== undefined) poolConfig.password = config.password
  if (config.ssl !== undefined) poolConfig.ssl = config.ssl
  if (config.pool !== undefined && !(config.pool instanceof pg.Pool)) {
    // Apply user pool config but prevent overriding critical settings
    const { statement_timeout: _statementTimeout, ...userPoolConfig } = config.pool
    Object.assign(poolConfig, userPoolConfig)
  }

  // Ensure RPC/function bodies that use unqualified names resolve in configured schemas.
  if (poolConfig.options === undefined && schemas.length > 0) {
    const sp = schemas.map((s) => `"${s.replace(/"/g, '""')}"`).join(',')
    poolConfig.options = `-c search_path=${sp},public`
  }

  const timeout = config.statementTimeoutMs === undefined ? statementTimeoutDefault : config.statementTimeoutMs
  if (timeout !== null) poolConfig.statement_timeout = timeout

  const pool = new pg.Pool(poolConfig)
  // The caller installs (and later removes) the real idle-error listener so we
  // never leave an anonymous listener attached to a recreated/closed pool.
  const onIdleError = (_err: unknown): void => {}

  return { pool, owned: true, onIdleError }
}

/**
 * A LISTEN connection is a standalone `pg.Client`, so it needs the real
 * connection settings rather than only `pool.options` (which can be empty or
 * partial when the user supplied their own pool instance).
 */
function buildListenConfig(
  config: SingleConnectionConfig,
  pool: pg.Pool,
  statementTimeoutDefault: number | null,
  schemas: string[] = []
): pg.PoolConfig {
  const listenConfig: pg.PoolConfig = { ...pool.options }
  if (config.connectionString !== undefined) listenConfig.connectionString = config.connectionString
  if (config.host !== undefined) listenConfig.host = config.host
  if (config.port !== undefined) listenConfig.port = config.port
  if (config.database !== undefined) listenConfig.database = config.database
  if (config.user !== undefined) listenConfig.user = config.user
  if (config.password !== undefined) listenConfig.password = config.password
  if (config.ssl !== undefined) listenConfig.ssl = config.ssl
  if (config.pool !== undefined && !(config.pool instanceof pg.Pool)) {
    const { statement_timeout: _statementTimeout, ...userPoolConfig } = config.pool
    Object.assign(listenConfig, userPoolConfig)
  }
  if (listenConfig.options === undefined && schemas.length > 0) {
    const sp = schemas.map((s) => `"${s.replace(/"/g, '""')}"`).join(',')
    listenConfig.options = `-c search_path=${sp},public`
  }
  // Pool-only knobs have no meaning for a standalone client.
  delete listenConfig.max
  delete listenConfig.idleTimeoutMillis
  delete listenConfig.connectionTimeoutMillis
  delete listenConfig.maxUses
  const timeout = config.statementTimeoutMs === undefined ? statementTimeoutDefault : config.statementTimeoutMs
  if (timeout !== null) listenConfig.statement_timeout = timeout
  else delete listenConfig.statement_timeout
  return listenConfig
}

function buildClient<Database>(
  executor: Executor,
  pool: pg.Pool,
  owned: boolean,
  ownedPools: pg.Pool[] | undefined,
  options: BuiltOptions,
  existingFetchAdapter?: typeof fetch
): PgFluentClient<Database> {
  installExtensions()

  const closedState = options.closed
  const checkClosed = (): void => {
    if (closedState.closed) throw closedError()
  }
  const guardedExecutor = guardExecutor(executor, closedState)

  const baseFetchAdapter =
    existingFetchAdapter ??
    createFetchAdapter({
      executor: guardedExecutor,
      schemas: options.schemas,
      defaultSchema: options.defaultSchema,
      maxRows: options.maxRows,
      allowUnfilteredMutations: options.allowUnfilteredMutations,
      retries: options.retries,
      instrument: options.instrument,
      getRouteContext: (req) => {
        const ctx: RouteContext = {
          forcePrimary: req.forcePrimary,
          isWrite: req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE',
          isVolatileRpc: req.resource.kind === 'rpc',
        }
        return ctx
      },
    })
  const fetchAdapter = guardFetch(baseFetchAdapter, closedState)

  const rest = new PostgrestClient<Database, ClientOptionsFor<Database>>(
    'http://pg-fluent.local',
    {
      fetch: fetchAdapter,
      schema: options.defaultSchema as never,
      retry: false,
    }
  )

  if (options.forcePrimary) {
    try {
      (rest as any).headers?.set?.(PRIMARY_HEADER, '1')
    } catch {
      // The headers container is opaque; the builder-level `.primary()` still works.
    }
  }

  let closing: Promise<void> | null = null

  const runTransaction = async <T>(
    fn: (trx: PgFluentClient<Database>) => Promise<T>,
    txOptions?: TransactionOptions
  ): Promise<T> => {
    checkClosed()
    try {
      return await guardedExecutor.transaction(async (tx) => {
        const trx = buildClient<Database>(tx, pool, false, undefined, {
          ...options,
          closed: closedState,
          // A transaction client gets its own fetch adapter / schema cache so
          // catalog entries observed inside the transaction never leak to the
          // parent. It is a view: closing it must not tear down shared pools.
          listener: undefined,
          view: true,
          inTransaction: true,
        })
        return fn(trx)
      }, txOptions)
    } catch (err) {
      if (err === ROLLBACK) return undefined as T
      throw err
    }
  }

  const extras: PgFluentExtras<Database> = {
    $pool: pool,
    async close(closeOptions?: { timeoutMs?: number }): Promise<void> {
      if (closing) return closing
      closing = (async () => {
        if (closedState.closed) return
        // Derived view clients share the parent's pools and listener; closing a view must not
        // tear them down while the parent remains in use.
        if (options.view) return
        closedState.closed = true
        const pools = new Set<pg.Pool>()
        if (owned) pools.add(pool)
        for (const p of ownedPools ?? []) pools.add(p)
        // Remove pool error listeners before ending pools to avoid memory leaks
        for (const { pool: p, listener } of options.poolErrorListeners ?? []) {
          p.off('error', listener)
        }
        const tasks: Promise<unknown>[] = []
        if (options.listener) tasks.push(options.listener.stop())
        for (const p of pools) tasks.push(p.end())
        if (tasks.length === 0) return
        const timeoutMs = closeOptions?.timeoutMs
        if (timeoutMs === undefined) {
          await Promise.allSettled(tasks)
          return
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const guard = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new PgFluentError(
                  'PGFLUENT_CLOSED',
                  `Timed out closing the connection pool after ${timeoutMs} ms`
                )
              ),
            timeoutMs
          )
          timer.unref?.()
        })
        try {
          await Promise.race([Promise.allSettled(tasks).then(() => undefined), guard])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      })()
      return closing
    },
    transaction: runTransaction,
    savepoint<T>(fn: (trx: PgFluentClient<Database>) => Promise<T>): Promise<T> {
      return runTransaction(fn)
    },
    rollback(): never {
      throw ROLLBACK
    },
    sql: makeSqlTag(guardedExecutor),
    async unsafe<T = Record<string, unknown>>(
      text: string,
      params?: readonly unknown[]
    ): Promise<RawResult<T>> {
      // `db.unsafe()` is the documented trusted-SQL escape hatch, so it passes
      // the per-call opt-in to the lower-level parameterless-SQL guard instead
      // of mutating global state. The closed check happens in the guarded
      // executor and is returned as a classified `{ data, error }` result.
      try {
        return await runUnsafe<T>(guardedExecutor, text, params, true)
      } catch (err) {
        const error = classifyError(err)
        return { data: null, error, count: null, status: error.status, statusText: 'Error' }
      }
    },
    identifier: makeIdentifier,
    connection(name: string): PgFluentClient<Database> {
      checkClosed()
      const c = options.getNamedClient?.(name)
      if (!c) throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Unknown connection: ${name}`)
      return c as any
    },
    primary(): PgFluentClient<Database> {
      checkClosed()
      // Return a derived client whose requests carry the primary header, instead of
      // permanently mutating the shared header set of this client.
      return buildClient<Database>(
        executor,
        pool,
        false,
        undefined,
        {
          ...options,
          closed: closedState,
          forcePrimary: true,
          view: true,
          listener: options.listener,
        },
        baseFetchAdapter
      )
    },
    async refreshSchema(): Promise<void> {
      checkClosed()
      const schemaCache = (baseFetchAdapter as any)?._schemaCache
      if (schemaCache && typeof schemaCache.refresh === 'function') {
        await schemaCache.refresh()
      } else if (schemaCache && typeof schemaCache.clear === 'function') {
        schemaCache.clear()
      }
    },
    async notify(channel: string, payload?: string): Promise<void> {
      checkClosed()
      assertChannel(channel)
      if (payload !== undefined && Buffer.byteLength(payload, 'utf8') > 8000) {
        throw new PgFluentError(
          'PGFLUENT_INVALID_QUERY',
          `NOTIFY payload exceeds the 8000 byte limit (${Buffer.byteLength(payload, 'utf8')} bytes)`
        )
      }
      const text = payload !== undefined
        ? 'SELECT pg_notify($1, $2)'
        : 'SELECT pg_notify($1)'
      const params = payload !== undefined ? [channel, payload] : [channel]
      await guardedExecutor.query(text, params, { isListenNotify: true, forcePrimary: true })
    },
    async listen(
      channel: string,
      callback: (payload: string, meta: ListenMeta) => void,
      listenOptions?: ListenOptions
    ): Promise<ListenSubscription> {
      checkClosed()
      assertChannel(channel)
      if (!options.listener) {
        throw new PgFluentError(
          'PGFLUENT_INVALID_QUERY',
          'db.listen() is not available on a transaction client'
        )
      }
      return options.listener.subscribe(channel, callback, listenOptions)
    },
    async unlisten(channel: string): Promise<void> {
      checkClosed()
      assertChannel(channel)
      await options.listener?.unsubscribe(channel)
    },
    async unlistenAll(): Promise<void> {
      checkClosed()
      await options.listener?.unlistenAll()
    },
    async copyFrom(
      table: string,
      rows: readonly Record<string, unknown>[] | AsyncIterable<Record<string, unknown>>,
      copyOptions?: CopyFromOptions
    ): Promise<{ data: { rowCount: number } | null; error: unknown | null }> {
      checkClosed()
      if (options.inTransaction || options.listener === undefined) {
        return {
          data: null,
          error: new PgFluentError(
            'PGFLUENT_INVALID_QUERY',
            'db.copyFrom() is not available inside a transaction'
          ),
        }
      }
      return runCopy(pool, table, rows, copyOptions)
    },
  } as any

  return Object.assign(rest, extras) as any
}

export function createClient<Database = any>(config: PgFluentConfig = {}): PgFluentClient<Database> {
  const schemas = config.schemas && config.schemas.length > 0 ? config.schemas : ['public']
  const defaultSchema = schemas[0]!
  const maxRows = config.maxRows ?? DEFAULT_MAX_ROWS
  if (maxRows !== Infinity && (!Number.isSafeInteger(maxRows) || maxRows < 0)) {
    throw new PgFluentError(
      'PGFLUENT_INVALID_QUERY',
      `maxRows must be a non-negative integer or Infinity, received ${String(maxRows)}`
    )
  }
  const statementTimeoutDefault = config.statementTimeoutMs === undefined ? DEFAULT_STATEMENT_TIMEOUT_MS : config.statementTimeoutMs

  const namedClients = new Map<string, PgFluentClient<any>>()
  const getNamedClient = (name: string): PgFluentClient<any> | undefined => namedClients.get(name)

const buildOne = (name: string, cfg: PgFluentConfig): PgFluentClient<any> => {
    const closedState: ClosedState = { closed: false }
    const instrument = new Instrument({
      logger: cfg.logger,
      onQuery: cfg.onQuery,
      logParams: cfg.logParams,
      redactColumns: cfg.redactColumns,
      telemetry: cfg.telemetry,
    })

  // Idle pooled-client errors otherwise surface as uncaught 'error' events.
    const onIdleError = (err: unknown): void => {
      cfg.logger?.error?.('pg-fluent: pooled client errored', {
        code: (err as { code?: unknown } | null)?.code,
        message: String((err as { message?: unknown } | null)?.message ?? err),
      })
    }

    let bundle
    const named = cfg.connections?.[name]
    if (named) {
      bundle = (function () {
        if (isRouted(named)) {
          const routed = named as RoutedConnectionConfig
          const primary = buildPoolForSingle(routed.primary, statementTimeoutDefault, schemas)
          primary.pool.on('error', onIdleError)
          const replicas: Executor[] = []
          const allPools: pg.Pool[] = []
          if (primary.owned) allPools.push(primary.pool)
          const poolErrorListeners: Array<{ pool: pg.Pool; listener: (err: unknown) => void }> = [
            { pool: primary.pool, listener: onIdleError },
          ]
          for (const rep of routed.replicas ?? []) {
            const sp2 = buildPoolForSingle(rep, statementTimeoutDefault, schemas)
            sp2.pool.on('error', onIdleError)
            replicas.push(new PgExecutor(sp2.pool))
            if (sp2.owned) allPools.push(sp2.pool)
            poolErrorListeners.push({ pool: sp2.pool, listener: onIdleError })
          }
          const executor = new RoutingExecutor({ primary: new PgExecutor(primary.pool), replicas })
          return {
            executor,
            pool: primary.pool,
            owned: primary.owned,
            ownedPools: allPools,
            poolErrorListeners,
            listenConfig: buildListenConfig(routed.primary, primary.pool, statementTimeoutDefault, schemas),
          }
        }
        const c = named as SingleConnectionConfig
        const primary = buildPoolForSingle(c, statementTimeoutDefault, schemas)
        primary.pool.on('error', onIdleError)
        const allPools = primary.owned ? [primary.pool] : []
        const poolErrorListeners: Array<{ pool: pg.Pool; listener: (err: unknown) => void }> = [
          { pool: primary.pool, listener: onIdleError },
        ]
        const replicas: Executor[] = []
        for (const rep of c.replicas ?? []) {
          const sp2 = buildPoolForSingle(rep, statementTimeoutDefault, schemas)
          sp2.pool.on('error', onIdleError)
          replicas.push(new PgExecutor(sp2.pool))
          if (sp2.owned) allPools.push(sp2.pool)
          poolErrorListeners.push({ pool: sp2.pool, listener: onIdleError })
        }
        const executor = replicas.length > 0
          ? new RoutingExecutor({ primary: new PgExecutor(primary.pool), replicas })
          : new PgExecutor(primary.pool)
        return {
          executor,
          pool: primary.pool,
          owned: primary.owned,
          ownedPools: allPools,
          poolErrorListeners,
          listenConfig: buildListenConfig(c, primary.pool, statementTimeoutDefault, schemas),
        }
      })()
    } else {
      const base: SingleConnectionConfig = {
        connectionString: cfg.connectionString,
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: cfg.ssl,
        pool: cfg.pool,
        statementTimeoutMs: cfg.statementTimeoutMs,
        replicas: (cfg as unknown as SingleConnectionConfig).replicas,
      }
      const primary = buildPoolForSingle(base, statementTimeoutDefault, schemas)
      primary.pool.on('error', onIdleError)
      const allPools = primary.owned ? [primary.pool] : []
      const poolErrorListeners: Array<{ pool: pg.Pool; listener: (err: unknown) => void }> = [
        { pool: primary.pool, listener: onIdleError },
      ]
      const replicas: Executor[] = []
      for (const rep of base.replicas ?? []) {
        const sp2 = buildPoolForSingle(rep, statementTimeoutDefault, schemas)
        sp2.pool.on('error', onIdleError)
        replicas.push(new PgExecutor(sp2.pool))
        if (sp2.owned) allPools.push(sp2.pool)
        poolErrorListeners.push({ pool: sp2.pool, listener: onIdleError })
      }
      const executor = replicas.length > 0
        ? new RoutingExecutor({ primary: new PgExecutor(primary.pool), replicas })
        : new PgExecutor(primary.pool)
      bundle = {
        executor,
        pool: primary.pool,
        owned: primary.owned,
        ownedPools: allPools,
        poolErrorListeners,
        listenConfig: buildListenConfig(base, primary.pool, statementTimeoutDefault, schemas),
      }
    }

  return buildClient<Database>(bundle.executor, bundle.pool, bundle.owned, bundle.ownedPools, {
    schemas,
    defaultSchema,
    maxRows,
    allowUnfilteredMutations: cfg.allowUnfilteredMutations ?? false,
    retries: cfg.retries ?? DEFAULT_RETRIES,
    instrument,
    getNamedClient,
    closed: closedState,
    listener: new ListenManager(bundle.listenConfig, { maxReconnectAttempts: 10 }),
    poolErrorListeners: bundle.poolErrorListeners,
  }) as unknown as PgFluentClient<any>
}

  const defaultName = config.defaultConnection && config.connections?.[config.defaultConnection] ? config.defaultConnection : (config.connections ? Object.keys(config.connections)[0] ?? 'default' : 'default')
  const defaultClient = buildOne(defaultName, config)
  namedClients.set(defaultName, defaultClient)
  if (config.connections) {
    for (const name of Object.keys(config.connections)) {
      if (!namedClients.has(name)) {
        namedClients.set(name, buildOne(name, config))
      }
    }
  }
  return defaultClient as unknown as PgFluentClient<Database>
}
