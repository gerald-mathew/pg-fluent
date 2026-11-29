import { pgrstError } from '../errors/index.js'
import { ALLOW_UNFILTERED_HEADER, PRIMARY_HEADER, STREAM_HEADER, TIMEOUT_HEADER } from '../extensions/constants.js'
import { parseFilters, splitKeySegments } from './filter.js'
import { parseOrder } from './order.js'
import { parseSelect, splitTopLevel } from './select.js'
import type { EmbeddedParam, FilterNode, ParsedRequest, SelectItem } from './types.js'

export interface RawRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal
}

export interface RequestParseContext {
  /** Schemas the client is allowed to expose; first is the default. */
  schemas: string[]
  defaultSchema: string
}

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'])

interface PreferFlags {
  count?: 'exact' | 'planned' | 'estimated'
  returnRepresentation: boolean
  rollback: boolean
  maxAffected?: number
  resolution?: 'merge' | 'ignore'
  missingDefault: boolean
}

function parsePrefer(header: string | undefined): PreferFlags {
  const flags: PreferFlags = {
    returnRepresentation: false,
    rollback: false,
    missingDefault: false,
  }
  if (!header) return flags
  for (const part of header.split(',')) {
    const token = part.trim()
    if (token === 'return=representation') flags.returnRepresentation = true
    else if (token === 'return=minimal') flags.returnRepresentation = false
    else if (token === 'tx=rollback') flags.rollback = true
    else if (token === 'missing=default') flags.missingDefault = true
    else if (token.startsWith('count=')) {
      const v = token.slice('count='.length)
      if (v === 'exact' || v === 'planned' || v === 'estimated') flags.count = v
    } else if (token.startsWith('max-affected=')) {
      const n = Number(token.slice('max-affected='.length))
      if (Number.isInteger(n) && n >= 0) flags.maxAffected = n
    } else if (token === 'resolution=merge-duplicates') flags.resolution = 'merge'
    else if (token === 'resolution=ignore-duplicates') flags.resolution = 'ignore'
  }
  return flags
}

interface AcceptInfo {
  mediaType: ParsedRequest['mediaType']
  single: boolean
  stripNulls: boolean
  planFormat?: 'json' | 'text'
  planOptions?: string
}

function parseAccept(header: string | undefined): AcceptInfo {
  const info: AcceptInfo = { mediaType: 'json', single: false, stripNulls: false }
  if (!header) return info
  info.stripNulls = header.includes('nulls=stripped')
  if (header.includes('text/csv')) info.mediaType = 'csv'
  else if (header.includes('application/geo+json')) info.mediaType = 'geojson'
  else if (header.includes('application/vnd.pgrst.plan+')) {
    info.mediaType = 'plan'
    info.planFormat = header.includes('plan+text') ? 'text' : 'json'
    const opts = /options=([^;]*)/.exec(header)
    if (opts) info.planOptions = opts[1]!.trim()
  } else if (header.includes('application/vnd.pgrst.object+json')) {
    info.single = true
  }
  return info
}

function parseNumber(value: string | null, name: string): number | undefined {
  if (value === null) return undefined
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 0) {
    throw pgrstError('PGRST100', `Invalid ${name}: ${value}`)
  }
  return n
}

function parseColumns(value: string | null): string[] | undefined {
  if (value === null) return undefined
  const out: string[] = []
  for (const raw of splitTopLevel(value, ',')) {
    let col = raw.trim()
    if (col.startsWith('"') && col.endsWith('"')) col = col.slice(1, -1).replace(/""/g, '"')
    if (col !== '') out.push(col)
  }
  return out.length ? out : undefined
}

const EMBED_MODIFIERS = new Set(['order', 'limit', 'offset', 'or', 'and'])

/** Split an embedded query-string key such as `posts.comments.limit`. */
function classifyEmbeddedParam(key: string, value: string): EmbeddedParam {
  // Quote/escape aware: a dot inside a quoted alias is not a path separator.
  // `or`/`and` suffixes are logical params, not ordinary column filters.
  const segments = splitKeySegments(key)
  const last = segments[segments.length - 1]!
  const path = segments.slice(0, -1)
  if (EMBED_MODIFIERS.has(last)) {
    return { path, kind: last as EmbeddedParam['kind'], key: last, value }
  }
  return { path, kind: 'filter', key: last, value }
}

/** True when `path` (embed aliases) names a chain of embeds present in `items`. */
function embedPathExists(items: SelectItem[], path: string[]): boolean {
  if (path.length === 0) return true
  const [head, ...rest] = path
  return items.some(
    (item) => item.kind === 'embed' && item.alias === head && embedPathExists(item.columns, rest)
  )
}

function decodeSegment(segment: string): string {
  try {
    const decoded = decodeURIComponent(segment)
    // Validate resource name: no SQL injection, no path traversal
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(decoded)) {
      throw pgrstError('PGRST100', `Invalid resource name: ${segment}`)
    }
    return decoded
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as any).code === 'PGRST100') throw err
    throw pgrstError('PGRST100', `Invalid URL path segment: ${segment}`)
  }
}

/** Translate an intercepted HTTP request into a `ParsedRequest`. */
export function parseRequest(raw: RawRequest, ctx: RequestParseContext): ParsedRequest {
  if (!METHODS.has(raw.method)) {
    throw pgrstError('PGRST117', `Invalid HTTP method: ${raw.method}`)
  }
  const method = raw.method as ParsedRequest['method']
  const url = new URL(raw.url)
  const path = url.pathname.replace(/^\/+/, '')

  const isRead = method === 'GET' || method === 'HEAD'
  const profileHeader = isRead ? raw.headers['accept-profile'] : raw.headers['content-profile']
  const schema = profileHeader ?? ctx.defaultSchema
  // PostgreSQL unquoted identifiers are case-insensitive (folded to lowercase).
  // Compare case-insensitively to match PostgREST behavior.
  const normalizedSchemas = new Set(ctx.schemas.map((s) => s.toLowerCase()))
  if (!normalizedSchemas.has(schema.toLowerCase())) {
    throw pgrstError(
      'PGRST106',
      `The schema must be one of the following: ${ctx.schemas.join(', ')}`,
      { details: `Requested schema: ${schema}` }
    )
  }

  let resource: ParsedRequest['resource']
  let rpcName: string | undefined
  if (path.startsWith('rpc/')) {
    rpcName = decodeSegment(path.slice('rpc/'.length))
    resource = { kind: 'rpc', name: rpcName }
  } else {
    resource = { kind: 'table', name: decodeSegment(path) }
  }

  const params = url.searchParams
  let filters: FilterNode[] = []
  let query: Array<[string, string]> | undefined
  let embedded: EmbeddedParam[] = []
  if (resource.kind === 'rpc') {
    // For RPC calls, store all query params in `query` for the planner to
    // classify as function args or filters based on the function signature.
    query = [...params].map(([key, value]) => [key, value])
  } else {
    const parsed = parseFilters(params)
    filters = parsed.filters
    embedded = parsed.embedded.map((e) => classifyEmbeddedParam(e.key, e.value))
  }

  const select: SelectItem[] = parseSelect(params.get('select') ?? undefined)

  // A dotted filter/modifier (`posts.title=eq.x`, `posts.limit=5`) targets an embedded
  // resource on reads. If that embed is not in `select`, rejecting is safer than
  // silently dropping the filter, which would return unfiltered rows. Mutations
  // compile relation-prefixed filters to EXISTS and do not require a return
  // representation embed, so the same restriction does not apply to them.
  if (isRead) {
    for (const e of embedded) {
      if (!embedPathExists(select, e.path)) {
        throw pgrstError(
          'PGRST100',
          `Filter or modifier on '${[...e.path, e.key].filter((p) => p !== '').join('.')}' refers to an embedded resource that is not in select`,
          { details: 'Add the embedded resource to select(), or remove the dotted filter/modifier.' }
        )
      }
    }
  }

  // Honour every `order` param (URLSearchParams.get() would keep only the first).
  const order = parseOrder(params.getAll('order').join(','))
  const limit = parseNumber(params.get('limit'), 'limit')
  const offset = parseNumber(params.get('offset'), 'offset')
  const onConflict = parseColumns(params.get('on_conflict'))
  const columns = parseColumns(params.get('columns'))
  const prefer = parsePrefer(raw.headers['prefer'])
  const accept = parseAccept(raw.headers['accept'])

  const allowUnfiltered = raw.headers[ALLOW_UNFILTERED_HEADER] === '1'
  const timeoutRaw = raw.headers[TIMEOUT_HEADER]
  let timeoutMs: number | undefined
  if (timeoutRaw !== undefined && timeoutRaw !== '') {
    const n = Number(timeoutRaw)
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw pgrstError('PGRST100', `Invalid timeout: ${timeoutRaw}`)
    }
    // Cap timeout at 1 hour (3600000ms) to prevent abuse
    const MAX_TIMEOUT_MS = 3600000
    timeoutMs = Math.min(n, MAX_TIMEOUT_MS)
  }

  let body: unknown
  if (raw.body !== undefined && raw.body !== '') {
    const contentType = raw.headers['content-type'] ?? ''
    if (contentType.includes('application/json')) {
      try {
        body = JSON.parse(raw.body)
      } catch {
        throw pgrstError('PGRST102', 'Invalid request body: malformed JSON')
      }
    } else if (contentType.includes('application/x-www-form-urlencoded')) {
      // Parse urlencoded body
      const searchParams = new URLSearchParams(raw.body)
      body = Object.fromEntries(searchParams)
    } else if (contentType.includes('multipart/form-data')) {
      // For multipart, we'd need a proper parser - for now, throw a clear error
      throw pgrstError(
        'PGRST100',
        'multipart/form-data is not supported. Use application/json or application/x-www-form-urlencoded.'
      )
    } else if (contentType !== '') {
      // An explicit, unsupported media type must fail loudly: silently treating
      // e.g. `text/plain` or `application/xml` as JSON hides malformed payloads.
      throw pgrstError(
        'PGRST100',
        `Unsupported content-type for request body: ${contentType}. Use application/json or application/x-www-form-urlencoded.`
      )
    } else {
      // No content-type header: keep the historical JSON default.
      try {
        body = JSON.parse(raw.body)
      } catch {
        throw pgrstError('PGRST102', 'Invalid request body: malformed JSON')
      }
    }
  }

  return {
    method,
    schema,
    resource,
    select,
    filters,
    query,
    embedded,
    order,
    limit,
    offset,
    onConflict: onConflict,
    columns,
    count: prefer.count,
    returnRepresentation: prefer.returnRepresentation,
    resolution: prefer.resolution,
    missingDefault: prefer.missingDefault,
    single: accept.single,
    mediaType: accept.mediaType,
    planFormat: accept.planFormat,
    planOptions: accept.planOptions,
    stripNulls: accept.stripNulls,
    rollback: prefer.rollback,
    maxAffected: prefer.maxAffected,
    allowUnfiltered,
    timeoutMs,
    forcePrimary: raw.headers[PRIMARY_HEADER] === '1',
    stream: raw.headers[STREAM_HEADER] === '1',
    body,
    signal: raw.signal,
  }
}
