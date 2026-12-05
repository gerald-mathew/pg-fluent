import { parseRequest, type RawRequest } from '../parser/request.js'
import { planRead, planStream, type ReadOptions, type ReadPlan } from '../planner/read.js'
import { buildReadResponse } from '../response/build.js'
import { buildErrorResponse } from '../response/error.js'
import { runAndRollback, type Executor, type QueryResult } from '../exec/executor.js'
import { withRetry, type RetryConfig } from '../exec/retry.js'
import type { Instrument, QueryOperation } from '../observability/index.js'
import { PgFluentError, pgrstError } from '../errors/index.js'
import { itemOutputKey } from '../parser/select.js'
import type { ParsedRequest } from '../parser/types.js'
import { planWrite } from '../planner/write.js'
import { planRpc } from '../planner/rpc.js'
import {
  resolveFilterRelationships,
  resolveOrderRelationships,
  resolveRelationships,
} from '../planner/embed.js'
import { SchemaCache } from '../schema/cache.js'
import { PLAN_HEADER, PLAN_SQL } from '../extensions/constants.js'
import type { RouteContext } from '../connections/router.js'

export interface AdapterOptions {
  executor: Executor
  schemas: string[]
  defaultSchema: string
  maxRows: number
  allowUnfilteredMutations: boolean
  retries?: RetryConfig
  instrument?: Instrument
  /** Optional function to resolve routing context for the request. */
  getRouteContext?: (req: ParsedRequest) => RouteContext | undefined
}

interface Executed extends QueryResult {
  attempts: number
}

/** Logical row count for a shaped (aggregated) result, else `rowCount`. */
function logicalRowCount(result: QueryResult): number | null {
  const first = result.rows[0]
  if (first && first['__pgfl_returned'] !== undefined && first['__pgfl_returned'] !== null) {
    return Number(first['__pgfl_returned'])
  }
  return result.rowCount
}

function operationFor(req: ParsedRequest): QueryOperation {
  if (req.resource.kind === 'rpc') return 'rpc'
  switch (req.method) {
    case 'POST':
      return 'insert'
    case 'PATCH':
      return 'update'
    case 'DELETE':
      return 'delete'
    default:
      return 'select'
  }
}

type FetchInput = Parameters<typeof fetch>[0]

function normalizeHeaders(headers: RequestInit['headers'] | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value
    })
    return out
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key.toLowerCase()] = value
    return out
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key.toLowerCase()] = String(value)
  }
  return out
}

function requestUrl(input: FetchInput): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function toRawRequest(input: FetchInput, init: RequestInit | undefined): RawRequest {
  const method = (init?.method ?? 'GET').toUpperCase()
  const body = init?.body
  return {
    url: requestUrl(input),
    method,
    headers: normalizeHeaders(init?.headers),
    body: typeof body === 'string' ? body : undefined,
    signal: init?.signal ?? undefined,
  }
}

function explicitColumns(req: ParsedRequest): string[] | undefined {
  const cols: string[] = []
  for (const item of req.select) {
    if (item.kind === 'star') return undefined
    const key = itemOutputKey(item)
    if (key !== undefined) cols.push(key)
  }
  return cols.length > 0 ? cols : undefined
}

/**
 * Execute a statement, honouring a per-request `.timeout(ms)`. When a timeout
 * is set the statement runs on a dedicated connection inside a short-lived
 * transaction so `SET LOCAL statement_timeout` applies; PostgreSQL cancels it
 * with SQLSTATE `57014`, which is surfaced as `PGFLUENT_TIMEOUT` (504).
 */
function queryWithSignal(
  executor: Executor,
  ctx: RouteContext | undefined,
  signal: AbortSignal | undefined,
  text: string,
  values: unknown[]
): Promise<QueryResult> {
  if (!signal) return executor.query(text, values, ctx)
  if (executor.queryWithSignal) return executor.queryWithSignal(text, values, signal, ctx)
  return executor.query(text, values, ctx)
}

async function runStatement(
  options: AdapterOptions,
  req: ParsedRequest,
  text: string,
  values: unknown[]
): Promise<Executed> {
  const ctx = options.getRouteContext?.(req)
  if (req.timeoutMs === undefined) {
    const result = await queryWithSignal(options.executor, ctx, req.signal, text, values)
    return { ...result, attempts: 1 }
  }
  const result = await options.executor.transaction(async (tx) => {
    await tx.query(`SET LOCAL statement_timeout = ${Math.trunc(req.timeoutMs!)}`)
    return queryWithSignal(tx, ctx, req.signal, text, values)
  })
  return { ...result, attempts: 1 }
}

/**
 * Run a read (GET/HEAD) statement with the configured transient-error retries.
 * Only idempotent work is retried; writes and volatile RPC never are.
 */
async function runReadStatement(
  options: AdapterOptions,
  req: ParsedRequest,
  text: string,
  values: unknown[]
): Promise<Executed> {
  const retries = options.retries
  if (!retries || retries.max <= 0) return runStatement(options, req, text, values)
  const { value, attempts } = await withRetry(retries, () =>
    runStatement(options, req, text, values)
  )
  return { ...value, attempts }
}

/** Execute a statement, applying retries for reads and instrumentation. */
async function executeStatement(
  options: AdapterOptions,
  req: ParsedRequest,
  text: string,
  values: unknown[],
  read: boolean
): Promise<Executed> {
  const run = (): Promise<Executed> =>
    read ? runReadStatement(options, req, text, values) : runStatement(options, req, text, values)
  const instrument = options.instrument
  if (!instrument) return run()
  return instrument.run(
    {
      operation: operationFor(req),
      schema: req.schema,
      table: req.resource.name,
      queryText: text,
      params: values,
      count: logicalRowCount,
    },
    run
  )
}

async function countRows(
  options: AdapterOptions,
  req: ParsedRequest,
  text: string,
  values: unknown[]
): Promise<number> {
  const result = await executeStatement(options, req, text, values, true)
  const raw = result.rows[0] ? Object.values(result.rows[0])[0] : undefined
  const count = Number(raw)
  if (!Number.isFinite(count)) {
    throw new PgFluentError('PGFLUENT_INTERNAL', 'Count query returned an invalid result')
  }
  return count
}

async function estimateRows(
  options: AdapterOptions,
  req: ParsedRequest,
  plan: ReadPlan
): Promise<number> {
  if (plan.countPlanText === undefined) {
    throw new PgFluentError('PGFLUENT_INTERNAL', 'Missing planner query for count estimate')
  }
  const text = `EXPLAIN (FORMAT JSON) ${plan.countPlanText}`
  const result = await executeStatement(options, req, text, plan.countValues ?? [], true)
  const raw = result.rows[0]?.['QUERY PLAN']
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = undefined
    }
  }
  const rows = Number(
    (parsed as Array<{ Plan?: Record<string, unknown> }> | undefined)?.[0]?.Plan?.['Plan Rows']
  )
  if (!Number.isFinite(rows)) {
    throw new PgFluentError('PGFLUENT_INTERNAL', 'Could not read the planner row estimate')
  }
  return rows
}

async function resolveCount(
  options: AdapterOptions,
  req: ParsedRequest,
  plan: ReadPlan
): Promise<number | undefined> {
  // Scalar RPC plans have no secondary statement; preserve the previous
  // behaviour of omitting the count rather than failing an otherwise valid read.
  if (req.count === 'planned') {
    if (plan.countPlanText === undefined) return undefined
    return estimateRows(options, req, plan)
  }

  if (req.count === 'estimated') {
    if (plan.countText === undefined) return undefined
    const exact = await countRows(options, req, plan.countText, plan.countValues ?? [])
    if (options.maxRows === Infinity || exact <= options.maxRows) return exact
    return Math.max(exact, await estimateRows(options, req, plan))
  }

  if (plan.countText !== undefined) {
    return countRows(options, req, plan.countText, plan.countValues ?? [])
  }
  return undefined
}

/**
 * Read options for a request. When `*` is combined with aggregates, every
 * table column must appear in GROUP BY, so resolve them from the schema cache.
 */
async function readOptionsFor(
  req: ParsedRequest,
  options: AdapterOptions,
  schemaCache: SchemaCache
): Promise<ReadOptions> {
  const base: ReadOptions = { maxRows: options.maxRows }
  if (
    req.resource.kind !== 'table' ||
    !req.select.some((item) => item.kind === 'star') ||
    !req.select.some((item) => item.kind === 'aggregate')
  ) {
    return base
  }
  const table = await schemaCache.getTable(req.schema, req.resource.name)
  return { ...base, tableColumns: table?.columns.map((column) => column.name) }
}

interface RenderedPlan {
  text: string
  values: unknown[]
  dataText?: string
}

/** Render the SQL for any request kind without executing it. */
async function buildPlan(
  req: ParsedRequest,
  options: AdapterOptions,
  schemaCache: SchemaCache
): Promise<RenderedPlan> {
  if (req.resource.kind === 'rpc') {
    const plan = await planRpc(req, { maxRows: options.maxRows, schemaCache })
    return { text: plan.text, values: plan.values, dataText: plan.dataText ?? plan.text }
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    await resolveRelationships(req, schemaCache)
    await resolveOrderRelationships(req, schemaCache)
    await resolveFilterRelationships(req, schemaCache)
    const plan = planRead(req, await readOptionsFor(req, options, schemaCache))
    return { text: plan.text, values: plan.values, dataText: plan.dataText ?? plan.text }
  }
  await resolveFilterRelationships(req, schemaCache)
  const plan = await planWrite(req, {
    allowUnfilteredMutations: options.allowUnfilteredMutations,
    schemaCache,
  })
  return { text: plan.text, values: plan.values, dataText: plan.text }
}

async function planResponse(
  req: ParsedRequest,
  options: AdapterOptions,
  schemaCache: SchemaCache
): Promise<Response> {
  try {
    const plan = await buildPlan(req, options, schemaCache)
    return new Response(
      JSON.stringify({
        text: plan.text,
        values: plan.values,
        ...(plan.dataText !== undefined ? { dataText: plan.dataText } : {}),
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    )
  } catch (err) {
    return buildErrorResponse(err)
  }
}

const EXPLAIN_OPTIONS = new Set(['analyze', 'verbose', 'settings', 'buffers', 'wal'])

function explainTokens(options: string | undefined): string[] {
  return (options ?? '')
    .split('|')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== '')
}

async function explainResponse(
  req: ParsedRequest,
  options: AdapterOptions,
  schemaCache: SchemaCache
): Promise<Response> {
  try {
    const plan = await buildPlan(req, options, schemaCache)
    const tokens = explainTokens(req.planOptions)
    const analyze = tokens.includes('analyze')
    const format = req.planFormat === 'json' ? 'JSON' : 'TEXT'
    const clauses = tokens
      .filter((token) => EXPLAIN_OPTIONS.has(token))
      .map((token) => token.toUpperCase())
    clauses.push(`FORMAT ${format}`)
    const text = `EXPLAIN (${clauses.join(', ')}) ${plan.text}`

    const isMutation = req.method !== 'GET' && req.method !== 'HEAD'
    const ctx = options.getRouteContext?.(req)
    let result: QueryResult
    if (analyze && isMutation) {
      result = await runAndRollback(options.executor, async (tx) => {
        if (req.timeoutMs !== undefined) {
          await tx.query(`SET LOCAL statement_timeout = ${Math.trunc(req.timeoutMs!)}`)
        }
        return queryWithSignal(tx, ctx, req.signal, text, plan.values)
      })
    } else {
      // `.timeout()` needs a transaction for `SET LOCAL`, so route through the
      // shared runner rather than issuing the query directly on the pool.
      result = await runStatement(options, req, text, plan.values)
    }

    let body: string
    if (format === 'JSON') {
      body = JSON.stringify(result.rows[0]?.['QUERY PLAN'] ?? [])
    } else {
      body = result.rows.map((row) => String(row['QUERY PLAN'])).join('\n')
    }

    return new Response(body, {
      status: 200,
      statusText: 'OK',
      headers: {
        'Content-Type':
          format === 'JSON'
            ? 'application/json; charset=utf-8'
            : 'application/vnd.pgrst.plan+text; charset=utf-8',
      },
    })
  } catch (err) {
    return buildErrorResponse(err)
  }
}

/**
 * Build the signal passed to a streaming executor. When a timeout is set, a
 * linked controller aborts after `timeoutMs` and also forwards the request
 * signal. Without a timeout the request signal is passed through unchanged.
 */
function streamAbort(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined
): { signal: AbortSignal | undefined; timedOut: () => boolean; dispose: () => void } {
  if (timeoutMs === undefined) {
    return { signal, timedOut: () => false, dispose: () => {} }
  }
  const controller = new AbortController()
  let timedOut = false
  const onAbort = (): void => controller.abort(signal?.reason)
  if (signal?.aborted) {
    controller.abort(signal.reason)
  } else {
    signal?.addEventListener('abort', onAbort, { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new PgFluentError('PGFLUENT_TIMEOUT', 'The request timed out'))
    }, Math.max(0, Math.trunc(timeoutMs)))
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Stream one JSON-encoded row per chunk from a server-side cursor. The body
 * is newline-delimited JSON; each `__pgfl_row` value is already a JSON string,
 * so it is passed through verbatim.
 */
function streamResponse(
  executor: Executor,
  ctx: RouteContext | undefined,
  text: string,
  values: unknown[],
  signal?: AbortSignal,
  timeoutMs?: number
): Response {
  if (typeof executor.stream !== 'function') {
    return buildErrorResponse(
      new PgFluentError(
        'PGFLUENT_NOT_IMPLEMENTED',
        'Streaming is not supported by the current executor'
      )
    )
  }
  const abort = streamAbort(signal, timeoutMs)
  const generator = executor.stream(text, values, ctx, abort.signal)
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const row of generator) {
          const line = row['__pgfl_row']
          if (typeof line === 'string') controller.enqueue(encoder.encode(`${line}\n`))
        }
        controller.close()
      } catch (err) {
        controller.error(
          abort.timedOut()
            ? new PgFluentError('PGFLUENT_TIMEOUT', 'The request timed out', { cause: err })
            : err
        )
      } finally {
        abort.dispose()
      }
    },
    async cancel() {
      abort.dispose()
      try {
        await generator.return?.(undefined)
      } catch {
        // Best-effort cursor release on cancellation.
      }
    },
  })
  return new Response(body, {
    status: 200,
    statusText: 'OK',
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
  })
}

export function createFetchAdapter(options: AdapterOptions): typeof fetch {
  const schemaCache = new SchemaCache(options.executor)
  const fetchFn: any = async function pgFluentFetch(input: any, init: any): Promise<Response> {
    const raw = toRawRequest(input, init)
    const planOnly = raw.headers[PLAN_HEADER] === PLAN_SQL
    let req: ParsedRequest
    try {
      req = parseRequest(raw, {
        schemas: options.schemas,
        defaultSchema: options.defaultSchema,
      })
    } catch (err) {
      return buildErrorResponse(err)
    }

    try {
      if (planOnly) {
        return await planResponse(req, options, schemaCache)
      }

      if (req.mediaType === 'plan') {
        return await explainResponse(req, options, schemaCache)
      }

      if (req.resource.kind === 'rpc') {
        const plan = await planRpc(req, {
          maxRows: options.maxRows,
          schemaCache,
        })
        const result = await executeStatement(
          options,
          req,
          plan.text,
          plan.values,
          req.method === 'GET'
        )
        const countOverride = await resolveCount(options, req, plan)
        return buildReadResponse({
          plan,
          req,
          result,
          columns: explicitColumns(req),
          countOverride,
        })
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        await resolveRelationships(req, schemaCache)
        await resolveOrderRelationships(req, schemaCache)
        await resolveFilterRelationships(req, schemaCache)
        if (req.stream) {
          if (req.method !== 'GET') {
            return buildErrorResponse(
              new PgFluentError('PGFLUENT_INVALID_QUERY', 'Streaming is not available for HEAD queries')
            )
          }
          const streamPlan = planStream(req, await readOptionsFor(req, options, schemaCache))
          return streamResponse(
            options.executor,
            options.getRouteContext?.(req),
            streamPlan.text,
            streamPlan.values,
            req.signal,
            req.timeoutMs
          )
        }
        const plan = planRead(req, await readOptionsFor(req, options, schemaCache))
        const result = await executeStatement(options, req, plan.text, plan.values, true)
        const countOverride = await resolveCount(options, req, plan)
        return buildReadResponse({
          plan,
          req,
          result,
          columns: explicitColumns(req),
          countOverride,
        })
      }

      await resolveFilterRelationships(req, schemaCache)
      const plan = await planWrite(req, {
        allowUnfilteredMutations: options.allowUnfilteredMutations,
        schemaCache,
      })
      if (process.env['PGFLUENT_DEBUG']) {
        process.stderr.write(`[pg-fluent] ${plan.text}\n`)
      }

      if (req.rollback || req.maxAffected !== undefined) {
        const run = async (tx: Executor): Promise<Response> => {
          const execute = async (): Promise<QueryResult> => {
            if (req.timeoutMs !== undefined) {
              await tx.query(`SET LOCAL statement_timeout = ${Math.trunc(req.timeoutMs!)}`)
            }
            return queryWithSignal(
              tx,
              options.getRouteContext?.(req),
              req.signal,
              plan.text,
              plan.values
            )
          }
          const result = options.instrument
            ? await options.instrument.run(
                {
                  operation: operationFor(req),
                  schema: req.schema,
                  table: req.resource.name,
                  queryText: plan.text,
                  params: plan.values,
                  count: logicalRowCount,
                },
                execute
              )
            : await execute()
          if (req.maxAffected !== undefined && plan.affected(result) > req.maxAffected) {
            throw pgrstError(
              'PGRST124',
              'The query result exceeds the maximum number of affected rows',
              {
                details:
                  `The result of the query contains ${plan.affected(result)} rows, which is ` +
                  `greater than the max-affected limit of ${req.maxAffected}`,
              }
            )
          }
          return plan.respond(result)
        }
        // `tx=rollback` always rolls back; `max-affected` alone commits when within limit.
        return req.rollback
          ? await runAndRollback(options.executor, run)
          : await options.executor.transaction(run)
      }

      const result = await executeStatement(options, req, plan.text, plan.values, false)
      return plan.respond(result)
    } catch (err) {
      if (err instanceof PgFluentError && err.code === 'PGFLUENT_NOT_IMPLEMENTED') {
        return buildErrorResponse(err)
      }
      return buildErrorResponse(err)
    }
  }
  fetchFn._schemaCache = schemaCache
  return fetchFn
}
