import pg, { type ClientConfig, type Pool, type PoolClient, type QueryResult as PgQueryResult } from 'pg'
import { PgFluentError } from '../errors/index.js'
import Cursor from 'pg-cursor'

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Tracks a single connection checkout. The guard is per checkout (not stored on
 * the client), so a pooled client reused for a later query can be released
 * again; it only prevents a second release from the outer transaction wrapper.
 */
interface ReleaseGuard {
  released: boolean
}

/** Return a pooled client to the pool. Passing an error destroys the connection. */
function releaseConnection(
  client: Pick<PoolClient, 'query'>,
  guard: ReleaseGuard,
  err?: Error
): void {
  if (guard.released) return
  guard.released = true
  const target = client as unknown as { release?: (error?: Error) => void }
  if (typeof target.release !== 'function') return
  try {
    target.release(err)
  } catch {
    // Best-effort eviction: the original error is still propagated to the caller.
  }
}

export interface QueryResult {
  rows: Record<string, unknown>[]
  rowCount: number | null
  /** Number of retry attempts (1 = no retries). */
  attempts?: number
}

export interface TransactionOptions {
  isolationLevel?: 'read uncommitted' | 'read committed' | 'repeatable read' | 'serializable'
  readOnly?: boolean
  /**
   * Retry the transaction callback this many times on serialization failures
   * (`40001`) or deadlocks (`40P01`). The callback must be idempotent.
   */
  retry?: number
  /** Server-side `idle_in_transaction_session_timeout` in milliseconds. */
  timeoutMs?: number
}

function isRetryableTransactionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === '40001' || code === '40P01'
}

export interface RouteContext {
  /** Force primary for this operation (e.g. `.primary()`, transaction, etc.). */
  forcePrimary?: boolean
  /** Treat as a mutation/write. */
  isWrite?: boolean
  /** Is this operation inside a transaction? */
  inTransaction?: boolean
  /** Schema cache/load operation should go to primary. */
  isSchemaLoad?: boolean
  /** The operation is a volatile RPC - must go primary. */
  isVolatileRpc?: boolean
  /** LISTEN/NOTIFY must go to primary. */
  isListenNotify?: boolean
}

export interface Executor {
  query(text: string, values?: unknown[], ctx?: RouteContext): Promise<QueryResult>
  transaction<T>(fn: (tx: Executor) => Promise<T>, options?: TransactionOptions): Promise<T>
  /**
   * Optional: run a statement that can be cancelled via an `AbortSignal`,
   * issuing a PostgreSQL cancel request for the backend PID. The connection is
   * destroyed afterwards so it never returns to the pool in an unknown state.
   */
  queryWithSignal?(
    text: string,
    values: unknown[] | undefined,
    signal: AbortSignal,
    ctx?: RouteContext
  ): Promise<QueryResult>
  stream?(
    text: string,
    values?: unknown[],
    ctx?: RouteContext,
    signal?: AbortSignal
  ): AsyncGenerator<Record<string, unknown>>
}

/** Wraps a value thrown to force a rollback while still returning the value. */
export class RollbackSignal<T = unknown> {
  constructor(readonly value: T) {}
}

/**
 * Run `fn` inside a transaction and always roll it back, returning whatever
 * `fn` produced. Used for `Prefer: tx=rollback` and `EXPLAIN (ANALYZE)` of a
 * mutation.
 */
export async function runAndRollback<T>(
  executor: Executor,
  fn: (tx: Executor) => Promise<T>
): Promise<T> {
  try {
    return await executor.transaction(async (tx) => {
      const value = await fn(tx)
      throw new RollbackSignal(value)
    })
  } catch (err) {
    if (err instanceof RollbackSignal) return err.value as T
    throw err
  }
}

/** Structural view of the `pg` client fields used for cancellation. */
interface CancelableClient {
  processID?: number
  connectionParameters?: Record<string, unknown>
}

function abortedError(cause?: unknown): PgFluentError {
  return new PgFluentError('PGFLUENT_ABORTED', 'The request was aborted', { cause })
}

/**
 * Cancel a backend from a brand-new client. The client whose query is being
 * aborted is busy (and the pool may be exhausted), so reusing it or checking
 * out another pooled connection can hang the cancellation.
 */
function cancelBackend(client: PoolClient, pid: number): void {
  const params = (client as unknown as { connectionParameters?: Record<string, unknown> })
    .connectionParameters
  const config: ClientConfig = {}
  if (params) {
    for (const key of [
      'connectionString',
      'host',
      'port',
      'database',
      'user',
      'password',
      'ssl',
    ] as const) {
      const value = params[key]
      if (value !== undefined) (config as Record<string, unknown>)[key] = value
    }
  }
  const cancelClient = new pg.Client(config)
  void (async () => {
    try {
      await cancelClient.connect()
      await cancelClient.query('SELECT pg_cancel_backend($1)', [pid])
    } catch {
      // Cancellation is best-effort; the aborted query is already failing.
    } finally {
      try {
        await cancelClient.end()
      } catch {
        // Ignore teardown failures.
      }
    }
  })()
}

const ISOLATION: Readonly<Record<string, string>> = {
  'read uncommitted': 'READ UNCOMMITTED',
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
}

function isolationClause(options: TransactionOptions | undefined): string {
  let clause = 'BEGIN'
  if (options?.isolationLevel) {
    const iso = ISOLATION[options.isolationLevel]
    if (!iso) {
      throw new PgFluentError(
        'PGFLUENT_INVALID_QUERY',
        `Unknown isolation level: ${options.isolationLevel}`
      )
    }
    clause += ` ISOLATION LEVEL ${iso}`
  }
  if (options?.readOnly) clause += ' READ ONLY'
  return clause
}

/** Executor pinned to a single pooled connection; supports nested savepoints. */
export class PgClientExecutor implements Executor {
  constructor(
    private readonly client: Pick<PoolClient, 'query'>,
    private readonly depth = 0,
    private readonly releaseGuard: ReleaseGuard = { released: false }
  ) {}

  async query(text: string, values?: unknown[]): Promise<QueryResult> {
    const result = (await this.client.query(text, values as never[])) as PgQueryResult
    return {
      rows: result.rows as Record<string, unknown>[],
      rowCount: result.rowCount,
      attempts: 1,
    }
  }

  async *stream(
    text: string,
    values?: unknown[],
    _ctx?: RouteContext,
    signal?: AbortSignal
  ): AsyncGenerator<Record<string, unknown>> {
    if (signal?.aborted) throw abortedError()
    const client = this.client as any
    const cursor = new Cursor(text, values || [])
    const onAbort = (): void => {
      try {
        const pid = (client as CancelableClient).processID
        if (typeof pid === 'number') cancelBackend(client, pid)
      } catch {
        // Best-effort cancel; the read below also rejects on abort.
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (signal?.aborted) throw abortedError()
      client.query(cursor)
      while (true) {
        if (signal?.aborted) throw abortedError()
        const rows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
          let settled = false
          const settle = (fn: () => void): void => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', abortRead)
            fn()
          }
          const abortRead = (): void => settle(() => reject(abortedError()))
          signal?.addEventListener('abort', abortRead, { once: true })
          cursor.read(100, (err: any, r: any) => {
            settle(() => {
              if (err) reject(err)
              else resolve(r || [])
            })
          })
        })
        if (rows.length === 0) break
        for (const row of rows) {
          if (signal?.aborted) throw abortedError()
          yield row as Record<string, unknown>
        }
      }
    } catch (err) {
      if (signal?.aborted) {
        if (err instanceof PgFluentError && err.code === 'PGFLUENT_ABORTED') throw err
        throw abortedError(err)
      }
      throw err
    } finally {
      signal?.removeEventListener('abort', onAbort)
      // Ensure cursor is closed even if the generator is abandoned or throws.
      try {
        cursor.close(() => {})
      } catch {
        // Best-effort cleanup
      }
      if (signal?.aborted) {
        // The connection may be mid-protocol after a cancel; never reuse it.
        releaseConnection(
          this.client,
          this.releaseGuard,
          new Error('pg-fluent: connection destroyed after abort')
        )
      }
    }
  }

  async queryWithSignal(
    text: string,
    values: unknown[] | undefined,
    signal: AbortSignal
  ): Promise<QueryResult> {
    if (signal.aborted) throw abortedError()
    const client = this.client as unknown as CancelableClient & Pick<PoolClient, 'query'>
    const onAbort = (): void => {
      try {
        const pid = client.processID
        if (typeof pid === 'number') cancelBackend(client as unknown as PoolClient, pid)
      } catch {
        // Best-effort cancel; the query may already be settling.
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await this.query(text, values)
    } catch (err) {
      if (signal.aborted) throw abortedError(err)
      throw err
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  async transaction<T>(
    fn: (tx: Executor) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T> {
    const root = this.depth === 0
    const savepoint = `pgfl_sp_${this.depth}`
    await this.client.query(root ? isolationClause(options) : `SAVEPOINT ${savepoint}`)
    if (root && options?.timeoutMs !== undefined) {
      await this.client.query(
        `SET LOCAL idle_in_transaction_session_timeout = ${Math.trunc(options.timeoutMs)}`
      )
    }
    const child = new PgClientExecutor(this.client, this.depth + 1, this.releaseGuard)
    try {
      const value = await fn(child)
      await this.client.query(root ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`)
      return value
    } catch (err) {
      // A failed rollback already destroyed the connection; a further rollback
      // attempt would only cascade and mask the original error.
      if (this.releaseGuard.released) throw err
      try {
        await this.client.query(root ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepoint}`)
      } catch (rollbackErr) {
        // Rollback failed - connection is in an unknown state. Destroy it so a
        // later borrower cannot inherit a half-open transaction.
        const pgErr = rollbackErr as { message?: string }
        releaseConnection(
          this.client,
          this.releaseGuard,
          new Error('pg-fluent: connection destroyed after failed rollback')
        )
        console.error?.('pg-fluent: savepoint rollback failed', {
          originalError: errorMessage(err),
          rollbackError: pgErr?.message,
        })
        throw new PgFluentError(
          'PGFLUENT_INTERNAL',
          'Transaction rollback failed, connection may be in an inconsistent state',
          { details: `Original: ${errorMessage(err)}, Rollback: ${pgErr?.message}` }
        )
      }
      throw err
    }
  }
}

export type PgQueryable = Pick<Pool | PoolClient, 'query'>

/** Executor over a pool (acquires a connection per transaction) or a client. */
export class PgExecutor implements Executor {
  constructor(private readonly source: PgQueryable) {}

  async query(text: string, values?: unknown[]): Promise<QueryResult> {
    const result = (await this.source.query(text, values as never[])) as PgQueryResult
    return {
      rows: result.rows as Record<string, unknown>[],
      rowCount: result.rowCount,
      attempts: 1,
    }
  }

  async *stream(
    text: string,
    values?: unknown[],
    ctx?: RouteContext,
    signal?: AbortSignal
  ): AsyncGenerator<Record<string, unknown>> {
    if (signal?.aborted) throw abortedError()
    const source = this.source as { connect?: Pool['connect'] }
    if (typeof source.connect === 'function') {
      const pool = this.source as Pool
      const client = await pool.connect()
      const releaseGuard: ReleaseGuard = { released: false }
      if (signal?.aborted) {
        releaseConnection(
          client,
          releaseGuard,
          new Error('pg-fluent: connection destroyed after abort')
        )
        throw abortedError()
      }
      try {
        const executor = new PgClientExecutor(client, 0, releaseGuard)
        for await (const row of executor.stream(text, values, ctx, signal)) {
          yield row
        }
      } finally {
        releaseConnection(
          client,
          releaseGuard,
          signal?.aborted ? new Error('pg-fluent: connection destroyed after abort') : undefined
        )
      }
    } else {
      const executor = new PgClientExecutor(this.source as PoolClient)
      for await (const row of executor.stream(text, values, ctx, signal)) {
        yield row
      }
    }
  }

  async queryWithSignal(
    text: string,
    values: unknown[] | undefined,
    signal: AbortSignal
  ): Promise<QueryResult> {
    const source = this.source as { connect?: Pool['connect'] }
    if (typeof source.connect !== 'function') {
      return new PgClientExecutor(this.source as PoolClient).queryWithSignal(text, values, signal)
    }
    if (signal.aborted) throw abortedError()
    const pool = this.source as Pool
    const client = await pool.connect()
    const releaseGuard: ReleaseGuard = { released: false }
    if (signal.aborted) {
      releaseConnection(
        client,
        releaseGuard,
        new Error('pg-fluent: connection destroyed after abort')
      )
      throw abortedError()
    }
    const pid = (client as unknown as { processID?: number | null }).processID
    let aborted = false
    const onAbort = (): void => {
      aborted = true
      if (pid !== undefined && pid !== null) cancelBackend(client, pid)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await new PgClientExecutor(client, 0, releaseGuard).query(text, values)
    } catch (err) {
      if (signal.aborted) throw abortedError(err)
      throw err
    } finally {
      signal.removeEventListener('abort', onAbort)
      releaseConnection(
        client,
        releaseGuard,
        aborted ? new Error('pg-fluent: connection destroyed after abort') : undefined
      )
    }
  }

  transaction<T>(fn: (tx: Executor) => Promise<T>, options?: TransactionOptions): Promise<T> {
    const source = this.source as { connect?: Pool['connect'] }
    if (typeof source.connect === 'function') {
      const pool = this.source as Pool
      const run = async (): Promise<T> => {
        const client = await pool.connect()
        const releaseGuard: ReleaseGuard = { released: false }
        try {
          return await new PgClientExecutor(client, 0, releaseGuard).transaction(fn, options)
        } finally {
          releaseConnection(client, releaseGuard)
        }
      }
      const retry = options?.retry ?? 0
      if (retry <= 0) return run()
      return (async () => {
        for (let attempt = 1; ; attempt += 1) {
          try {
            return await run()
          } catch (err) {
            if (attempt > retry || !isRetryableTransactionError(err)) throw err
          }
        }
      })()
    }
    if ('release' in this.source) {
      return new PgClientExecutor(this.source as PoolClient).transaction(fn, options)
    }
    throw new PgFluentError(
      'PGFLUENT_CLOSED',
      'Transactions require a pool or pooled connection executor'
    )
  }
}

export type ExecutorSource = Executor | PgQueryable

/** True for an object exposing `transaction` (i.e. an {@link Executor}). */
export function isExecutor(source: ExecutorSource): source is Executor {
  return typeof (source as Executor).transaction === 'function'
}

export function resolveExecutor(source: ExecutorSource): Executor {
  if (isExecutor(source)) return source
  return new PgExecutor(source as PgQueryable)
}
