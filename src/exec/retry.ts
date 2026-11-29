export interface RetryConfig {
  max: number
  backoffMs: number
  /**
   * Set to `false` when the work must not be executed twice. Configs created
   * before this flag existed keep the legacy retry behaviour; new callers
   * should state their intent explicitly.
   */
  idempotent?: boolean
}

/** SQLSTATEs that are safe to retry for general queries (connection failures, server shutdown). */
const GENERAL_TRANSIENT_SQLSTATES = new Set([
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
])

/** SQLSTATEs that are only safe to retry inside explicit transaction retry logic (not general queries). */
const TRANSACTION_TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
])

const TRANSIENT_MESSAGE =
  /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|Connection terminated|connection terminated|server closed the connection|timeout exceeded when trying to connect|Client has encountered a connection error/i

/**
 * True when an error is likely transient and worth retrying for general queries:
 * connection-level failures and server shutdown/restart.
 */
export function isTransientError(err: unknown): boolean {
  return isTransientErrorFor(err, false)
}

/**
 * True when an error is transient for transaction retry logic (includes serialization
 * failures and deadlocks). Only use inside explicit transaction retry handling.
 */
export function isTransactionTransientError(err: unknown): boolean {
  return isTransientErrorFor(err, true)
}

function isTransientErrorFor(err: unknown, includeTransactionErrors: boolean): boolean {
  if (err === null || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (code === 'PGFLUENT_CONNECTION') return true
  if (typeof code === 'string') {
    if (code.startsWith('08')) return true
    if (GENERAL_TRANSIENT_SQLSTATES.has(code)) return true
    if (includeTransactionErrors && TRANSACTION_TRANSIENT_SQLSTATES.has(code)) return true
  }
  const message = (err as { message?: unknown }).message
  return typeof message === 'string' && TRANSIENT_MESSAGE.test(message)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export interface RetryResult<T> {
  value: T
  attempts: number
}

export interface WithRetryOptions {
  /** Overrides `retries.idempotent` for this particular call. */
  idempotent?: boolean
}

/**
 * Run `fn` up to `retries.max` extra times when it rejects with a transient
 * error, applying exponential backoff with jitter. Retries are skipped
 * entirely for non-idempotent work, so a failed write is never replayed.
 */
export async function withRetry<T>(
  retries: RetryConfig | undefined,
  fn: (attempt: number) => Promise<T>,
  isRetryable: (err: unknown) => boolean = isTransientError,
  options: WithRetryOptions = {}
): Promise<RetryResult<T>> {
  const idempotent = options.idempotent ?? retries?.idempotent ?? true
  if (!idempotent) return { value: await fn(1), attempts: 1 }
  const max = retries?.max ?? 0
  const backoff = retries?.backoffMs ?? 0
  let attempt = 0
  for (;;) {
    attempt += 1
    try {
      return { value: await fn(attempt), attempts: attempt }
    } catch (err) {
      if (attempt > max || !isRetryable(err)) throw err
      const base = backoff > 0 ? backoff * 2 ** (attempt - 1) : 0
      const jitter = base > 0 ? Math.floor((Math.random() * base) / 2) : 0
      if (base + jitter > 0) await sleep(base + jitter)
    }
  }
}
