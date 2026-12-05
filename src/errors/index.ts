import { statusFromSqlState, PGFLUENT_STATUS } from './status-map.js'
import { redactObject, redactSecrets } from './redact.js'

export type PgFluentErrorCode =
  | 'PGFLUENT_INVALID_QUERY'
  | 'PGFLUENT_UNFILTERED_MUTATION'
  | 'PGFLUENT_NOT_IMPLEMENTED'
  | 'PGFLUENT_ABORTED'
  | 'PGFLUENT_TIMEOUT'
  | 'PGFLUENT_CONNECTION'
  | 'PGFLUENT_POOL_EXHAUSTED'
  | 'PGFLUENT_CLOSED'
  | 'PGFLUENT_INTERNAL'

/**
 * Classification of an error, independent of the wire format. Mirrors the
 * taxonomy in the specification (§9.2).
 */
export type ErrorKind =
  | 'validation'
  | 'parse'
  | 'database'
  | 'connection'
  | 'timeout'
  | 'aborted'
  | 'internal'
  | 'method'
  | 'accept'
  | 'range'
  | 'notfound'
  | 'multiple'
  | 'unauthorized'

const KIND_BY_CODE: Readonly<Record<string, ErrorKind>> = {
  PGFLUENT_INVALID_QUERY: 'validation',
  PGFLUENT_UNFILTERED_MUTATION: 'validation',
  PGFLUENT_NOT_IMPLEMENTED: 'validation',
  PGFLUENT_ABORTED: 'aborted',
  PGFLUENT_TIMEOUT: 'timeout',
  PGFLUENT_CONNECTION: 'connection',
  PGFLUENT_POOL_EXHAUSTED: 'connection',
  PGFLUENT_CLOSED: 'internal',
  PGFLUENT_INTERNAL: 'internal',
}

/**
 * Serialize an error field without leaking credentials from nested raw
 * objects. Strings keep their existing redaction; objects/arrays are
 * recursively redacted before being stringified. Absent fields stay `null`
 * (PostgREST uses null for missing details/hint).
 */
function redactErrorField(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return redactSecrets(value)
  const safe = redactObject(value)
  if (safe === null || safe === undefined) return null
  if (typeof safe === 'string') return safe
  try {
    return redactSecrets(JSON.stringify(safe) ?? '')
  } catch {
    return null
  }
}

function redactRequiredString(value: unknown): string {
  if (typeof value === 'string') return redactSecrets(value)
  if (value === null || value === undefined) return ''
  return redactSecrets(String(value))
}

/**
 * Error thrown or returned by pg-fluent for client-side / execution failures.
 * Database errors from PostgreSQL are represented separately (see
 * `databaseError`).
 */
export class PgFluentError extends Error {
  readonly code: PgFluentErrorCode
  readonly kind: ErrorKind
  readonly status: number
  readonly details: string | null
  readonly hint: string | null

  constructor(
    code: PgFluentErrorCode,
    message: string,
    options: { details?: string; hint?: string; cause?: unknown } = {}
  ) {
    super(message)
    this.name = 'PgFluentError'
    this.code = code
    this.kind = KIND_BY_CODE[code] ?? 'internal'
    this.status = PGFLUENT_STATUS[code] ?? 500
    this.details = redactErrorField(options.details)
    this.hint = redactErrorField(options.hint)
    if (options.cause !== undefined) this.cause = redactObject(options.cause)
  }

  toJSON(): PostgrestErrorShape {
    return {
      message: redactRequiredString(this.message),
      details: redactErrorField(this.details),
      hint: redactErrorField(this.hint),
      code: this.code,
    }
  }
}

/** The `{ data, error }` error shape, PostgREST-compatible. */
export interface PostgrestErrorShape {
  message: string
  details: string | null
  hint: string | null
  code: string
}

export interface ClassifiedError extends PostgrestErrorShape {
  kind: ErrorKind
  status: number
}

/** A thrown/returned error carrying a PostgREST-style `PGRSTxxx` code. */
export class PostgrestRequestError extends Error implements ClassifiedError {
  readonly code: string
  readonly kind: ErrorKind
  readonly status: number
  readonly details: string | null
  readonly hint: string | null

  constructor(code: string, message: string, parts: { details?: string | null; hint?: string | null } = {}) {
    super(message)
    this.name = 'PostgrestRequestError'
    this.code = code
    this.kind = classifyPgrstKind(code)
    this.status = statusFromSqlState(code)
    this.details = redactErrorField(parts.details)
    this.hint = redactErrorField(parts.hint)
  }

  toJSON(): PostgrestErrorShape {
    return {
      message: redactRequiredString(this.message),
      details: redactErrorField(this.details),
      hint: redactErrorField(this.hint),
      code: this.code,
    }
  }
}

/** Build a classified error with a PostgREST (PGRSTxxx) code. */
export function pgrstError(
  code: string,
  message: string,
  parts: { details?: string | null; hint?: string | null } = {}
): PostgrestRequestError {
  return new PostgrestRequestError(code, message, parts)
}

/** Classify PostgREST error code into an error kind. */
function classifyPgrstKind(code: string): ErrorKind {
  if (code === 'PGRST100') return 'parse'
  if (code === 'PGRST101' || code === 'PGRST105' || code === 'PGRST117') return 'method'
  if (code === 'PGRST106' || code === 'PGRST107' || code === 'PGRST116') return 'accept'
  if (code === 'PGRST102' || code === 'PGRST108' || code === 'PGRST114' || code === 'PGRST115' || code === 'PGRST118' || code === 'PGRST120' || code === 'PGRST122' || code === 'PGRST123' || code === 'PGRST124' || code === 'PGRST127' || code === 'PGRST128' || code === 'PGRST200' || code === 'PGRST204') return 'validation'
  if (code === 'PGRST103') return 'range'
  if (code === 'PGRST125' || code === 'PGRST126' || code === 'PGRST202' || code === 'PGRST205') return 'notfound'
  if (code === 'PGRST201' || code === 'PGRST203') return 'multiple'
  if (code === 'PGRST301' || code === 'PGRST302' || code === 'PGRST303') return 'unauthorized'
  if (code === 'PGRST111' || code === 'PGRST112' || code === 'PGRST121' || code === 'PGRST300' || code === 'PGRSTX00') return 'internal'
  return 'validation'
}

/** Shape of the errors returned by the `pg` driver. */
export interface PgDatabaseError {
  message?: string
  code?: string
  detail?: string | null
  hint?: string | null
  position?: string
  internalQuery?: string
  severity?: string
}

/**
 * Convert a PostgreSQL error into the PostgREST error shape. The `code` is the
 * SQLSTATE, `details`/`hint` map to PostgreSQL's detail/hint, and the HTTP
 * status comes from the status map in `status-map.ts`.
 */
/**
 * SQLSTATE codes that indicate a timeout: statement_timeout (57014) and
 * lock_timeout (57015). Configuration limits (53400) are not timeouts and map
 * to a regular database error / HTTP 500.
 */
const TIMEOUT_SQLSTATES = new Set(['57014', '57015'])

export function databaseError(err: PgDatabaseError): ClassifiedError {
  return {
    message: redactRequiredString(err.message),
    details: redactErrorField(err.detail),
    hint: redactErrorField(err.hint),
    code: err.code ?? '',
    kind: err.code && TIMEOUT_SQLSTATES.has(err.code) ? 'timeout' : 'database',
    status: statusFromSqlState(err.code),
  }
}

export function fromPgFluentError(err: PgFluentError): ClassifiedError {
  return {
    message: redactRequiredString(err.message),
    details: redactErrorField(err.details),
    hint: redactErrorField(err.hint),
    code: err.code,
    kind: err.kind,
    status: err.status,
  }
}

export { statusFromSqlState } from './status-map.js'
export { redactSecrets, redactConnectionString, redactObject } from './redact.js'
