import { PgFluentError } from '../errors/index.js'
import type { ClassifiedError } from '../errors/index.js'
import type { Executor } from '../exec/executor.js'
import { classifyError } from '../response/error.js'
import { quoteIdent } from '../sql/quote.js'

/** Result shape shared by `sql` / `unsafe` (mirrors upstream `{ data, error, count }`). */
export interface RawResult<T = Record<string, unknown>> {
  data: T[] | null
  error: ClassifiedError | null
  count: number | null
  status: number
  statusText: string
}

/** A safe identifier fragment produced by `db.identifier(name)`. */
export interface IdentifierFragment {
  readonly __pgflIdent: true
  readonly name: string
}

/** A composable SQL fragment produced by the `sql` tag. */
export interface SqlFragment {
  readonly __pgflSql: true
  readonly strings: readonly string[]
  readonly values: readonly unknown[]
}

export type SqlInterpolation = SqlFragment | IdentifierFragment

function isFragment(value: unknown): value is SqlFragment {
  return (
    typeof value === 'object' && value !== null && (value as { __pgflSql?: unknown }).__pgflSql === true
  )
}

function isIdentifier(value: unknown): value is IdentifierFragment {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __pgflIdent?: unknown }).__pgflIdent === true
  )
}

/**
 * Compile a tagged template into SQL text, binding plain interpolations as
 * parameters (`$1`, `$2`, …). Nested `sql` fragments are inlined and share the
 * parent's parameter numbering; identifiers are quoted.
 */
function compile(
  strings: readonly string[],
  values: readonly unknown[],
  params: unknown[]
): string {
  let text = ''
  for (let i = 0; i < strings.length; i++) {
    text += strings[i]
    if (i >= values.length) continue
    const value = values[i]
    if (isFragment(value)) {
      text += compile(value.strings, value.values, params)
    } else if (isIdentifier(value)) {
      text += quoteIdent(value.name)
    } else {
      params.push(value)
      text += `$${params.length}`
    }
  }
  return text
}

async function executeRaw<T>(
  executor: Executor,
  text: string,
  params: unknown[]
): Promise<RawResult<T>> {
  try {
    const result = await executor.query(text, params)
    return {
      data: result.rows as T[],
      error: null,
      count: result.rowCount,
      status: 200,
      statusText: 'OK',
    }
  } catch (err) {
    const error = classifyError(err)
    return { data: null, error, count: null, status: error.status, statusText: 'Error' }
  }
}

/** A composable, awaitable `sql` tag result. */
export class SqlQuery<T = Record<string, unknown>>
  implements PromiseLike<RawResult<T>>, SqlFragment
{
  readonly __pgflSql = true as const
  constructor(
    private readonly executor: Executor,
    readonly strings: readonly string[],
    readonly values: readonly unknown[]
  ) {}

  /** The SQL text this fragment would produce (with `$n` placeholders). */
  get text(): string {
    return compile(this.strings, this.values, [])
  }

  /** The compiled `{ text, values }` without executing. */
  toSQL(): { text: string; values: unknown[] } {
    const params: unknown[] = []
    const text = compile(this.strings, this.values, params)
    return { text, values: params }
  }

  then<TResult1 = RawResult<T>, TResult2 = never>(
    onfulfilled?: ((value: RawResult<T>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    const params: unknown[] = []
    const text = compile(this.strings, this.values, params)
    return executeRaw<T>(this.executor, text, params).then(onfulfilled, onrejected)
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
  ): Promise<RawResult<T> | TResult> {
    return this.then(undefined, onrejected)
  }

  finally(onfinally?: (() => void) | null): Promise<RawResult<T>> {
    return this.then(
      (value) => {
        onfinally?.()
        return value
      },
      (reason) => {
        onfinally?.()
        throw reason
      }
    )
  }
}

export interface SqlTag {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): SqlQuery<T>
}

export function makeSqlTag(executor: Executor): SqlTag {
  return <T>(strings: TemplateStringsArray, ...values: unknown[]) =>
    new SqlQuery<T>(executor, [...strings], values)
}

export function makeIdentifier(name: string): IdentifierFragment {
  return { __pgflIdent: true, name }
}

/**
 * Opt-in for raw SQL text that carries no bound parameters. Passing a
 * template literal with interpolated values to `db.unsafe(...)` produces
 * exactly that shape, so it requires an explicit acknowledgement. Calls
 * that bind values are the library's normal programmatic path and stay
 * unguarded.
 */
let allowUnsafeSql = false

/** Enable/disable the parameterless `runUnsafe()` guard. */
export function setAllowUnsafeSql(enabled: boolean): void {
  allowUnsafeSql = enabled
}

export function isUnsafeSqlAllowed(): boolean {
  return allowUnsafeSql
}

/**
 * Execute raw SQL. Parameterless text requires an explicit opt-in: either the
 * per-call `allowParameterlessUnsafe` flag (used by `db.unsafe()`) or the
 * legacy global `setAllowUnsafeSql(true)`. Calls that bind values are the
 * library's normal programmatic path and stay unguarded.
 */
export function runUnsafe<T = Record<string, unknown>>(
  executor: Executor,
  text: string,
  params: readonly unknown[] = [],
  allowParameterlessUnsafe = false
): Promise<RawResult<T>> {
  if (!allowParameterlessUnsafe && !allowUnsafeSql && params.length === 0) {
    throw new PgFluentError(
      'PGFLUENT_INVALID_QUERY',
      'runUnsafe() requires opt-in via setAllowUnsafeSql(true) for raw SQL text with no bound parameters.',
      {
        details: 'Interpolating values into SQL text is unsafe.',
        hint: 'Use the sql tag (db.sql`...`) or pass values as bound parameters: db.unsafe(text, [value]).',
      }
    )
  }
  return executeRaw<T>(executor, text, [...params])
}

export { quoteIdent }
