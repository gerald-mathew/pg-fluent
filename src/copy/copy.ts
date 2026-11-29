import pg from 'pg'
import { PgFluentError } from '../errors/index.js'
import { quoteIdent } from '../sql/quote.js'

export interface CopyFromOptions {
  /** Column names, in order, for the COPY target. Inferred from rows when omitted. */
  columns?: string[]
  /** COPY format: `csv` (default) or `text`. */
  format?: 'csv' | 'text'
  /** Field delimiter for `csv` (default `,`) or `text` (default tab) format. */
  delimiter?: string
}

export interface CopyFromResult {
  data: { rowCount: number } | null
  error: unknown | null
}

/** pg-copy-streams is an optional peer; typed here as an ambient-like module. */
interface CopyStream {
  rowCount: number
  readonly writableEnded: boolean
  write(chunk: string | Buffer): boolean
  end(chunk?: string | Buffer): void
  once(event: 'finish' | 'drain' | 'close', listener: () => void): this
  once(event: 'error', listener: (err: Error) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  off?(event: string, listener: (...args: unknown[]) => void): this
}

export function escapeCsvField(value: string): string {
  // Strip control characters that would corrupt RFC 4180 records, and neutralise
  // spreadsheet formula prefixes without altering numeric negative values.
  const clean = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  const safe = /^[=+@]/.test(clean) ? `'${clean}` : clean
  if (/["\n\r,]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`
  }
  return safe
}

export function escapeTextField(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\0/g, '\\0')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
}

/** Render a COPY option value (e.g. a delimiter) as a safe SQL string literal. */
export function sqlStringLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
}

export function renderValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' || typeof value === 'string') return String(value)
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      throw new PgFluentError(
        'PGFLUENT_INVALID_QUERY',
        'COPY cannot encode circular object values'
      )
    }
  }
  if (typeof value === 'symbol' || typeof value === 'function') {
    throw new PgFluentError(
      'PGFLUENT_INVALID_QUERY',
      `COPY cannot encode ${typeof value} values`
    )
  }
  return String(value)
}

/** Parse a possibly schema-qualified table name without breaking quoted dots. */
export function quotedTableName(table: string): string {
  const parts: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < table.length; i++) {
    const c = table[i]!
    if (c === '"') {
      quoted = !quoted
      current += c
    } else if (c === '.' && !quoted) {
      parts.push(current)
      current = ''
    } else {
      current += c
    }
  }
  parts.push(current)
  if (quoted || parts.length > 2 || parts.some((p) => p === '')) {
    throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid COPY table name: ${table}`)
  }
  return parts
    .map((p) =>
      p.startsWith('"') && p.endsWith('"') && p.length >= 2 ? p : quoteIdent(p)
    )
    .join('.')
}

export function encodeRows(
  rows: readonly Record<string, unknown>[],
  columns: string[],
  format: 'csv' | 'text',
  delimiter: string
): string[] {
  const esc = format === 'csv' ? escapeCsvField : escapeTextField
  // COPY text format uses the `\N` sentinel for NULL; CSV treats an unquoted
  // empty field as NULL by default.
  const nullLiteral = format === 'csv' ? '' : '\\N'
  return rows.map((row) => {
    const fields = columns.map((col) => {
      if (!Object.prototype.hasOwnProperty.call(row, col)) {
        throw new PgFluentError(
          'PGFLUENT_INVALID_QUERY',
          `COPY row is missing column '${col}'`
        )
      }
      const raw = (row as Record<string, unknown>)[col]
      if (raw === null || raw === undefined) return nullLiteral
      const value = renderValue(raw)
      return value === '' && format === 'csv' && raw === '' ? '""' : esc(value)
    })
    return fields.join(delimiter)
  })
}

async function loadCopyModule(): Promise<{ copyFrom: (sql: string) => CopyStream }> {
  try {
    const mod = (await import('pg-copy-streams')) as unknown as {
      copyFrom?: (sql: string) => CopyStream
      from?: (sql: string) => CopyStream
    }
    const fn = mod.copyFrom ?? mod.from
    if (typeof fn !== 'function') {
      throw new Error('pg-copy-streams did not export copyFrom/from')
    }
    return { copyFrom: fn }
  } catch (err) {
    // Only mask "module not found" errors; re-throw other errors (e.g., version conflicts)
    const code = (err as { code?: unknown } | null)?.code
    if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') {
      throw new PgFluentError(
        'PGFLUENT_NOT_IMPLEMENTED',
        'db.copyFrom() requires the optional peer dependency "pg-copy-streams" (npm install pg-copy-streams)'
      )
    }
    throw err
  }
}

/**
 * Bulk-load rows via COPY FROM STDIN. Column names are quoted; all values are
 * escaped by this library. `pg-copy-streams` is an optional peer dependency.
 */
export async function runCopy(
  pool: pg.Pool,
  table: string,
  rowsOrStream: AsyncIterable<Record<string, unknown>> | readonly Record<string, unknown>[],
  options: CopyFromOptions = {}
): Promise<CopyFromResult> {
  try {
    const format = options.format ?? 'csv'
    if (format !== 'csv' && format !== 'text') {
      throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid COPY format: ${String(format)}`)
    }
    const mod = await loadCopyModule()
    const delimiter =
      options.delimiter ?? (format === 'csv' ? ',' : '\t')
    const columns =
      options.columns ??
      (Array.isArray(rowsOrStream) && rowsOrStream.length > 0
        ? Object.keys(rowsOrStream[0]!)
        : undefined)
    if (!columns || columns.length === 0) {
      throw new PgFluentError(
        'PGFLUENT_INVALID_QUERY',
        'db.copyFrom() needs a non-empty `columns` option or at least one row with keys to infer columns'
      )
    }

    const client = await pool.connect()
    let copyStream: CopyStream | undefined
    let streamError: Error | undefined
    try {
      const target = quotedTableName(table)
      const header = `(${columns.map((c) => quoteIdent(c)).join(', ')})`
      const copySql = `COPY ${target} ${header} FROM STDIN WITH (FORMAT ${format.toUpperCase()}, DELIMITER ${sqlStringLiteral(delimiter)})`
      copyStream = mod.copyFrom(copySql)
      // Record stream errors as they happen so a write-loop never hangs on a
      // dead stream and mid-stream failures reject the awaiting drain/finish.
      streamError = undefined
      copyStream.on('error', (err: Error) => {
        streamError = err
      })
      // `pg-copy-streams` makes `client.query(stream)` return the stream itself,
      // not a Promise. Guard both shapes so a synchronous return value does not
      // break COPY (and a rejected Promise is still captured).
      const queryResult: unknown = client.query(copyStream as unknown as Parameters<pg.Client['query']>[0])
      if (
        queryResult !== null &&
        typeof queryResult === 'object' &&
        typeof (queryResult as { catch?: unknown }).catch === 'function'
      ) {
        void (queryResult as Promise<unknown>).catch((err: unknown) => {
          if (streamError === undefined) streamError = err as Error
        })
      }

      const write = async (line: string): Promise<void> => {
        if (streamError !== undefined) throw streamError
        // Handle backpressure: if write returns false, wait for drain
        if (!copyStream!.write(line)) {
          await waitForStreamEvent(copyStream!, 'drain', () => streamError)
          if (streamError !== undefined) throw streamError
        }
      }

      if (Array.isArray(rowsOrStream)) {
        const lines = encodeRows(rowsOrStream, columns, format, delimiter)
        for (const line of lines) await write(`${line}\n`)
      } else {
        // Process async iterable with proper backpressure
        // We read rows one at a time and wait for each write to complete
        const iterator = (rowsOrStream as AsyncIterable<Record<string, unknown>>)[Symbol.asyncIterator]()
        for (;;) {
          if (streamError !== undefined) throw streamError
          const { value: row, done } = await iterator.next()
          if (done) break
          if (row === undefined) continue
          const line = encodeRows([row], columns, format, delimiter)[0]!
          await write(`${line}\n`)
        }
      }
      if (streamError !== undefined) throw streamError
      copyStream!.end()
      await waitForStreamEvent(copyStream!, 'finish', () => streamError)
      return { data: { rowCount: copyStream!.rowCount }, error: null }
    } finally {
      // If COPY failed, don't release the connection back to the pool
      // as it may be in an inconsistent state
      if (copyStream && streamError) {
        try { client.release(new Error('pg-fluent: connection destroyed after COPY failure')) } catch {}
      } else {
        client.release()
      }
    }
  } catch (err) {
    return { data: null, error: err as Error }
  }
}

function waitForStreamEvent(
  stream: CopyStream,
  event: 'finish' | 'drain',
  getError: () => Error | undefined
): Promise<void> {
  return new Promise((resolve, reject) => {
    const error = getError()
    if (error !== undefined) {
      reject(error)
      return
    }
    let settled = false
    const cleanup = () => {
      stream.off?.(event, onEvent)
      stream.off?.('error', onError)
      stream.off?.('close', onClose)
    }
    const succeed = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onEvent = () => succeed()
    const onError = (...args: unknown[]) => {
      const err = args[0]
      fail(err instanceof Error ? err : new Error(String(err)))
    }
    const onClose = () =>
      fail(getError() ?? new Error(`COPY stream closed before '${event}'`))
    stream.once(event, onEvent)
    stream.once('error', onError)
    stream.once('close', onClose)
  })
}
