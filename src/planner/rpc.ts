import { PgFluentError, PostgrestRequestError } from '../errors/index.js'
import { looksLikeFilterValue, parseFilters } from '../parser/filter.js'
import type { ParsedRequest } from '../parser/types.js'
import type { FunctionInfo, SchemaCache } from '../schema/cache.js'
import { quoteIdent, quoteQualified } from '../sql/quote.js'
import { planSelectCore, type ReadPlan } from './read.js'

export interface RpcOptions {
  maxRows: number
  schemaCache: SchemaCache
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])

interface CallArg {
  name?: string
  value: unknown
  /** Cast to apply to the bound parameter (e.g. `jsonb`), or `null`. */
  cast: string | null
}

/** JSON/JSONB arguments must be sent as JSON text, not a Postgres array literal. */
function jsonCast(type: string): string | null {
  const normalized = type.trim().toLowerCase()
  // Handle schema-qualified types like "public.jsonb" or just "jsonb"
  const baseType = normalized.includes('.') ? normalized.split('.').pop()! : normalized
  const scalar = baseType.replace(/\[\]$/, '')
  if (scalar !== 'json' && scalar !== 'jsonb') return null
  return baseType.endsWith('[]') ? `${scalar}[]` : scalar
}

function argNameSet(fn: FunctionInfo): Set<string> {
  return new Set(fn.args.map((a) => a.name).filter((n): n is string => Boolean(n)))
}

function requiredArgNames(fn: FunctionInfo): string[] {
  return fn.args.filter((a) => a.name && !a.hasDefault).map((a) => a.name!)
}

function signature(fn: FunctionInfo): string {
  return fn.args.map((a) => `${a.name ?? '?'} ${a.type}`).join(', ')
}

function notFound(schema: string, name: string, provided: string[]): never {
  throw new PostgrestRequestError(
    'PGRST202',
    `Could not find the function ${schema}.${name}(${provided.join(', ')}) in the schema cache`
  )
}

function ambiguous(schema: string, name: string, overloads: FunctionInfo[]): never {
  const candidates = overloads.map((o) => `${name}(${signature(o)})`).join(', ')
  throw new PostgrestRequestError(
    'PGRST203',
    `Could not choose the best candidate function between: ${candidates}`,
    { details: `Schema: ${schema}` }
  )
}

/** Choose the overload that accepts exactly the provided argument names. */
function pickOverload(
  schema: string,
  name: string,
  overloads: FunctionInfo[],
  provided: string[]
): FunctionInfo {
  const matches = overloads.filter((fn) => {
    const names = argNameSet(fn)
    if (!provided.every((n) => names.has(n))) return false
    return requiredArgNames(fn).every((n) => provided.includes(n))
  })
  if (matches.length === 0) throw notFound(schema, name, provided)
  if (matches.length === 1) return matches[0]!
  const exact = matches.filter((fn) => {
    const names = argNameSet(fn)
    return names.size === provided.length && provided.every((n) => names.has(n))
  })
  if (exact.length === 1) return exact[0]!
  throw ambiguous(schema, name, exact.length ? exact : matches)
}

function buildNamedArgs(fn: FunctionInfo, provided: Map<string, unknown>): CallArg[] {
  const args: CallArg[] = []
  for (const arg of fn.args) {
    if (arg.name === undefined) {
      if (!arg.hasDefault) {
        throw new PgFluentError(
          'PGFLUENT_INVALID_QUERY',
          'Cannot call a function with unnamed arguments by name'
        )
      }
      continue
    }
    if (provided.has(arg.name)) {
      args.push({ name: arg.name, value: provided.get(arg.name), cast: jsonCast(arg.type) })
    } else if (!arg.hasDefault) throw notFound(fn.schema, fn.name, [...provided.keys()])
  }
  return args
}

function buildPositionalArgs(fn: FunctionInfo, body: unknown[]): CallArg[] {
  return fn.args.map((arg, i) => ({ name: arg.name, value: body[i], cast: jsonCast(arg.type) }))
}

/** How plausibly a JavaScript argument value maps to a PostgreSQL type. */
function typeScore(type: string, value: unknown): number {
  if (value === null || value === undefined) return 1
  const normalized = type.trim().toLowerCase()
  const base = normalized.replace(/\[\]$/, '').replace(/^.*\./, '')
  if (Array.isArray(value)) return normalized.endsWith('[]') ? 3 : 0
  if (typeof value === 'boolean') return /^(boolean|bool)$/.test(base) ? 3 : 0
  if (typeof value === 'number') {
    return /int|numeric|decimal|real|double|float|money|oid/.test(base) ? 3 : 0
  }
  if (typeof value === 'string') {
    if (/^(json|jsonb)$/.test(base)) return /^[{[]/.test(value.trim()) ? 2 : 1
    if (
      /^(text|varchar|character varying|char|character|citext|uuid|date|time|timestamp|timestamptz|interval|inet|cidr|macaddr|name)$/.test(
        base
      )
    ) {
      return 3
    }
    return 1
  }
  if (typeof value === 'object') return /^(json|jsonb|record|composite)$/.test(base) ? 3 : 0
  return 0
}

/** Disambiguate positional overloads of the same arity by argument types. */
function pickPositional(
  schema: string,
  name: string,
  overloads: FunctionInfo[],
  body: unknown[]
): FunctionInfo {
  const ranked = overloads.map((fn) => ({
    fn,
    score: fn.args.reduce((sum, arg, i) => sum + typeScore(arg.type, body[i]), 0),
  }))
  const best = Math.max(...ranked.map((r) => r.score))
  const top = ranked.filter((r) => r.score === best).map((r) => r.fn)
  if (top.length === 1) return top[0]!
  throw ambiguous(schema, name, best === 0 ? overloads : top)
}

function renderCall(
  schema: string,
  name: string,
  args: CallArg[]
): { fromExpr: string; values: unknown[] } {
  const clause = args
    .map((arg, i) => {
      const placeholder = `$${i + 1}${arg.cast ? `::${arg.cast}` : ''}`
      return arg.name !== undefined ? `${quoteIdent(arg.name)} := ${placeholder}` : placeholder
    })
    .join(', ')
  return {
    fromExpr: `${quoteQualified(schema, name)}(${clause})`,
    values: args.map((a) => {
      if (!a.cast) return a.value
      // A JSON array parameter needs one JSON text value per element so the
      // driver emits a Postgres array literal that can be cast to json[]/jsonb[].
      if (a.cast.endsWith('[]') && Array.isArray(a.value)) {
        return a.value.map((item) =>
          typeof item === 'string' ? item : JSON.stringify(item)
        )
      }
      return typeof a.value === 'string' ? a.value : JSON.stringify(a.value)
    }),
  }
}

function planScalar(fn: FunctionInfo, fromExpr: string, values: unknown[]): ReadPlan {
  if (fn.returnsSet) {
    const text =
      `SELECT COALESCE(array_to_json(array_agg("pgfl_scalar"."v")), '[]')::text AS "__pgfl_body",\n` +
      `  count(*)::int AS "__pgfl_returned"\n` +
      `FROM (SELECT ${fromExpr} AS "v") AS "pgfl_scalar"`
    return { text, values, aggregate: false, effectiveOffset: 0 }
  }
  const text = `SELECT to_json(${fromExpr})::text AS "__pgfl_body",\n  1 AS "__pgfl_returned"`
  return { text, values, aggregate: false, effectiveOffset: 0 }
}

function applyFilters(req: ParsedRequest, entries: Array<[string, string]>): ParsedRequest {
  if (entries.length === 0) return { ...req, filters: [] }
  const parsed = parseFilters(new URLSearchParams(entries))
  if (parsed.embedded.length > 0) {
    throw new PgFluentError(
      'PGFLUENT_NOT_IMPLEMENTED',
      'Embedded RPC result filters are not supported yet',
      { details: parsed.embedded.map((e) => e.key).join(', ') }
    )
  }
  return { ...req, filters: parsed.filters }
}

function finish(
  req: ParsedRequest,
  fn: FunctionInfo,
  fromExpr: string,
  values: unknown[],
  maxRows: number
): ReadPlan {
  if (!fn.returnsRows) {
    if (req.filters.length > 0) {
      throw new PostgrestRequestError(
        'PGRST100',
        'Filtering is not supported for scalar RPC results'
      )
    }
    return planScalar(fn, fromExpr, values)
  }
  const effective = fn.returnsSet ? req : { ...req, single: true }
  return planSelectCore(effective, { maxRows }, fromExpr, values)
}

/** Plan an RPC call (`POST|GET|HEAD /rpc/{fn}`) against the schema cache. */
export async function planRpc(req: ParsedRequest, options: RpcOptions): Promise<ReadPlan> {
  if (req.resource.kind !== 'rpc') {
    throw new PgFluentError('PGFLUENT_INVALID_QUERY', 'RPC requires a function resource')
  }
  const schema = req.schema
  const name = req.resource.name
  const overloads = await options.schemaCache.getFunction(schema, name)
  if (overloads.length === 0) throw notFound(schema, name, [])

  let fn: FunctionInfo
  let args: CallArg[]
  let filterEntries: Array<[string, string]>

  if (req.method === 'POST') {
    const body = req.body
    filterEntries = req.query ?? []
    if (Array.isArray(body)) {
      const byArity = overloads.filter((f) => f.args.length === body.length)
      if (byArity.length === 0) throw notFound(schema, name, [])
      fn = byArity.length === 1 ? byArity[0]! : pickPositional(schema, name, byArity, body)
      args = buildPositionalArgs(fn, body)
    } else if (body !== undefined && body !== null && typeof body === 'object') {
      const obj = body as Record<string, unknown>
      const provided = Object.keys(obj)
      if (overloads.length === 1) {
        const only = overloads[0]!
        const named = only.args.filter((a) => a.name !== undefined)
        if (
          only.args.length === 1 &&
          named.length === 1 &&
          /json/i.test(named[0]!.type) &&
          !provided.includes(named[0]!.name!)
        ) {
          const { fromExpr, values } = renderCall(only.schema, only.name, [
            { name: named[0]!.name, value: obj, cast: jsonCast(named[0]!.type) },
          ])
          return finish(applyFilters(req, filterEntries), only, fromExpr, values, options.maxRows)
        }
      }
      fn = pickOverload(schema, name, overloads, provided)
      args = buildNamedArgs(fn, new Map(Object.entries(obj)))
    } else {
      fn = pickOverload(schema, name, overloads, [])
      args = buildNamedArgs(fn, new Map())
    }
  } else {
    const allArgNames = new Set(
      overloads.flatMap((f) => f.args.map((a) => a.name).filter((n): n is string => Boolean(n)))
    )
    const argEntries: Array<[string, string]> = []
    const rest: Array<[string, string]> = []
    for (const [key, value] of req.query ?? []) {
      if (RESERVED.has(key)) continue
      if (allArgNames.has(key)) argEntries.push([key, value])
      else if (looksLikeFilterValue(value)) rest.push([key, value])
      else argEntries.push([key, value])
    }
    fn = pickOverload(schema, name, overloads, argEntries.map(([k]) => k))
    args = buildNamedArgs(fn, new Map(argEntries))
    filterEntries = rest
  }

  const { fromExpr, values } = renderCall(fn.schema, fn.name, args)
  return finish(applyFilters(req, filterEntries), fn, fromExpr, values, options.maxRows)
}
