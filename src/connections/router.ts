import {
  type Executor,
  type QueryResult,
  type RouteContext,
  type TransactionOptions,
} from '../exec/executor.js'
import { PgFluentError } from '../errors/index.js'

export type { RouteContext } from '../exec/executor.js'

export type Route = 'primary' | 'replica'

export interface RoutingExecutorOptions {
  primary: Executor
  replicas?: Executor[]
  /** Cooldown in ms before trying an unhealthy replica again (default 5000). */
  replicaCooldownMs?: number
  /** Time window (ms) after a write during which reads are forced to primary for read-your-writes consistency. */
  readYourWritesMs?: number
}

const DEFAULT_COOLDOWN_MS = 5000
const DEFAULT_READ_YOUR_WRITES_MS = 200

function isConnectionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string') {
    // Common connection/endpoint errors
    if (code.startsWith('08') || code.startsWith('57P')) return true
    if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT') return true
    if (code === 'EHOSTUNREACH' || code === 'ENOTFOUND') return true
  }
  const msg = String((err as { message?: unknown } | null)?.message ?? '').toLowerCase()
  if (msg.includes('connection') && (msg.includes('reset') || msg.includes('refused') || msg.includes('closed'))) return true
  return false
}

export class RoutingExecutor implements Executor {
  private readonly primary: Executor
  private readonly replicas: Executor[]
  private readonly cooldownMs: number
  private readonly readYourWritesMs: number
  private nextReplica = 0
  private readonly unhealthy = new Map<number, number>() // index -> timestamp
  private lastWriteTime = 0

  constructor(options: RoutingExecutorOptions) {
    this.primary = options.primary
    this.replicas = options.replicas ?? []
    this.cooldownMs = options.replicaCooldownMs ?? DEFAULT_COOLDOWN_MS
    this.readYourWritesMs = options.readYourWritesMs ?? DEFAULT_READ_YOUR_WRITES_MS
  }

  private pickReplica(now: number): Executor | undefined {
    if (this.replicas.length === 0) return undefined
    const start = this.nextReplica
    for (let i = 0; i < this.replicas.length; i++) {
      const idx = (start + i) % this.replicas.length
      const until = this.unhealthy.get(idx)
      if (until === undefined || now >= until) {
        this.nextReplica = (idx + 1) % this.replicas.length
        return this.replicas[idx]
      }
    }
    // all unhealthy, fall through to primary
    return undefined
  }

  private markUnhealthy(executor: Executor): void {
    const idx = this.replicas.indexOf(executor)
    if (idx >= 0) {
      this.unhealthy.set(idx, Date.now() + this.cooldownMs)
    }
  }

  private choose(ctx?: RouteContext): Executor {
    if (!ctx) return this.primary
    if (ctx.forcePrimary || ctx.inTransaction || ctx.isWrite || ctx.isSchemaLoad || ctx.isVolatileRpc || ctx.isListenNotify) {
      return this.primary
    }
    // Read-your-writes: force primary for a short window after a write
    if (this.readYourWritesMs > 0 && Date.now() - this.lastWriteTime < this.readYourWritesMs) {
      return this.primary
    }
    const replica = this.pickReplica(Date.now())
    if (replica !== undefined) return replica
    return this.primary
  }

  async query(text: string, values?: unknown[], ctx?: RouteContext): Promise<QueryResult> {
    const exec = this.choose(ctx)
    try {
      const result = await exec.query(text, values)
      // Track write time for read-your-writes consistency
      if (ctx?.isWrite) this.lastWriteTime = Date.now()
      return result
    } catch (err) {
      // Only fallback on connection errors (never on query errors)
      if (this.replicas.length > 0 && exec !== this.primary && isConnectionError(err)) {
        this.markUnhealthy(exec)
        return this.primary.query(text, values)
      }
      throw err
    }
  }

  async queryWithSignal(
    text: string,
    values: unknown[] | undefined,
    signal: AbortSignal,
    ctx?: RouteContext
  ): Promise<QueryResult> {
    const exec = this.choose(ctx)
    try {
      const result = exec.queryWithSignal
        ? await exec.queryWithSignal(text, values, signal)
        : await exec.query(text, values)
      if (ctx?.isWrite) this.lastWriteTime = Date.now()
      return result
    } catch (err) {
      if (this.replicas.length > 0 && exec !== this.primary && isConnectionError(err)) {
        this.markUnhealthy(exec)
        if (this.primary.queryWithSignal) return this.primary.queryWithSignal(text, values, signal)
        return this.primary.query(text, values)
      }
      throw err
    }
  }

  async transaction<T>(fn: (tx: Executor) => Promise<T>, options?: TransactionOptions): Promise<T> {
    // Always route transactions to primary
    const result = await this.primary.transaction(fn, options)
    // A committed transaction may have written; force subsequent reads to
    // primary briefly so read-your-writes consistency is preserved.
    this.lastWriteTime = Date.now()
    return result
  }

  async *stream(
    text: string,
    values?: unknown[],
    ctx?: RouteContext,
    signal?: AbortSignal
  ): AsyncGenerator<Record<string, unknown>> {
    const exec = this.choose(ctx)
    if (!exec.stream) {
      throw new PgFluentError(
        'PGFLUENT_NOT_IMPLEMENTED',
        'Streaming is not supported by the selected executor'
      )
    }
    const source = exec.stream(text, values, ctx, signal)
    let first: IteratorResult<Record<string, unknown>>
    try {
      first = await source.next()
    } catch (err) {
      // A replica can fail before yielding its first row. Fall back to primary,
      // matching query()/queryWithSignal(). Errors after the first row cannot
      // be retried safely without duplicating data.
      if (this.replicas.length > 0 && exec !== this.primary && isConnectionError(err)) {
        this.markUnhealthy(exec)
        try {
          await source.return(undefined)
        } catch {
          // Best-effort cleanup; the primary stream below is authoritative.
        }
        const primary = this.primary
        if (!primary.stream) {
          throw new PgFluentError(
            'PGFLUENT_NOT_IMPLEMENTED',
            'Streaming is not supported by the primary executor'
          )
        }
        yield* primary.stream(text, values, ctx, signal)
        return
      }
      throw err
    }
    if (first.done) return
    yield first.value
    yield* source
  }

  /** Expose underlying executors (used for building named connections). */
  getPrimary(): Executor {
    return this.primary
  }

  getReplicas(): Executor[] {
    return this.replicas.slice()
  }
}
