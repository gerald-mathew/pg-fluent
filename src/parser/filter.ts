import { PgFluentError } from '../errors/index.js'
import { escapedJsonChar, hasJsonPathOperator, splitTopLevel } from './select.js'
import type { ColumnPath, FilterCondition, FilterNode, FilterOperator } from './types.js'

const OPERATORS = new Set<string>([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'ilike',
  'match',
  'imatch',
  'is',
  'isdistinct',
  'in',
  'cs',
  'cd',
  'ov',
  'sl',
  'sr',
  'nxl',
  'nxr',
  'adj',
  'fts',
  'plfts',
  'phfts',
  'wfts',
])

function parseError(message: string): PgFluentError {
  return new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid filter: ${message}`)
}

/** Split a dotted key into segments, respecting double quotes and escapes. */
export function splitKeySegments(key: string): string[] {
  const out: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < key.length; i++) {
    const escaped = escapedJsonChar(key, i)
    if (escaped && !quoted) {
      current += escaped.char
      i = escaped.next - 1
      continue
    }
    const c = key[i]!
    if (c === '"') {
      if (quoted && key[i + 1] === '"') {
        current += '"'
        i++
        continue
      }
      quoted = !quoted
      continue
    }
    if (c === '.' && !quoted) {
      out.push(current)
      current = ''
      continue
    }
    current += c
  }
  out.push(current)
  return out
}

/**
 * Parse a query-string key into an optional embedded relation path and a
 * column path (with JSON access steps).
 */
export function parseKeyPath(key: string): { relation: string[]; path: ColumnPath } {
  // `->` inside a quoted identifier names a plain column, not a JSON access;
  // `\-` is the escape for a literal hyphen inside an unquoted key.
  if (hasJsonPathOperator(key)) return { relation: [], path: parseJsonPath(key) }
  const segments = splitKeySegments(key)
  if (segments.length === 1) return { relation: [], path: { base: segments[0] ?? '', steps: [] } }
  return {
    relation: segments.slice(0, -1),
    path: { base: segments[segments.length - 1]!, steps: [] },
  }
}

function parseJsonPath(input: string): ColumnPath {
  const parts: string[] = []
  let current = ''
  let quoted = false
  let i = 0
  while (i < input.length) {
    if (!quoted) {
      const escaped = escapedJsonChar(input, i)
      if (escaped) {
        current += escaped.char
        i = escaped.next
        continue
      }
    }
    const c = input[i]!
    if (c === '"') {
      if (quoted && input[i + 1] === '"') {
        current += '"'
        i += 2
        continue
      }
      quoted = !quoted
      i++
      continue
    }
    if (!quoted && input.startsWith('->>', i)) {
      parts.push(current, '->>')
      current = ''
      i += 3
      continue
    }
    if (!quoted && input.startsWith('->', i)) {
      parts.push(current, '->')
      current = ''
      i += 2
      continue
    }
    current += c
    i++
  }
  if (quoted) throw parseError(`unterminated quoted identifier in ${JSON.stringify(input)}`)
  parts.push(current)
  const base = parts[0]!
  if (base === '') throw parseError(`empty column in ${JSON.stringify(input)}`)
  const steps: ColumnPath['steps'] = []
  for (let k = 1; k < parts.length; k += 2) {
    const op = parts[k]
    const key = parts[k + 1]
    if ((op !== '->' && op !== '->>') || key === undefined || key === '') {
      throw parseError(`malformed JSON path in ${JSON.stringify(input)}`)
    }
    // The decoded key is passed through as-is; renderColumn binds it verbatim.
    steps.push({ op, key })
  }
  return { base, steps }
}

interface ParsedOperator {
  operator: FilterOperator
  modifier?: 'any' | 'all'
  config?: string
}

function parseOperatorToken(token: string): ParsedOperator {
  const m = /^([a-z]+)(?:\(([^()]*)\))?$/i.exec(token)
  if (!m) throw parseError(`unknown operator ${JSON.stringify(token)}`)
  // findOperatorStart() matches case-insensitively, so normalise here too.
  const name = m[1]!.toLowerCase() as FilterOperator
  const arg = m[2]
  if (!OPERATORS.has(name)) throw parseError(`unknown operator ${JSON.stringify(name)}`)
  if (name === 'like' || name === 'ilike') {
    if (arg === undefined) return { operator: name }
    if (arg === 'any' || arg === 'all') return { operator: name, modifier: arg }
    throw parseError(`invalid modifier for ${name}: ${JSON.stringify(arg)}`)
  }
  if (name === 'fts' || name === 'plfts' || name === 'phfts' || name === 'wfts') {
    return { operator: name, config: arg }
  }
  if (arg !== undefined) throw parseError(`operator ${name} takes no argument`)
  return { operator: name }
}

/** Parse the `op.value` portion of a filter into a condition. */
function parseOperatorAndValue(raw: string, column: ColumnPath, relation: string[]): FilterCondition {
  let negated = false
  let rest = raw
  if (/^not\./i.test(rest)) {
    negated = true
    rest = rest.slice(4)
  }
  const dot = rest.indexOf('.')
  if (dot === -1) throw parseError(`missing operator in ${JSON.stringify(raw)}`)
  const opToken = rest.slice(0, dot)
  const value = rest.slice(dot + 1)
  const parsed = parseOperatorToken(opToken)
  return {
    kind: 'condition',
    column,
    relation: relation.length ? relation : undefined,
    negated,
    operator: parsed.operator,
    modifier: parsed.modifier,
    config: parsed.config,
    value,
  }
}

/**
 * Locate where the column key ends and the operator begins in a logical
 * expression like `pf_posts.title.not.eq.hello` or `meta->>author.eq.gerald`.
 * The column may contain relation segments and JSON path operators, so the
 * LAST `.`-separated segment that names a known operator wins (to handle
 * column/relation names that match operator keywords like 'like', 'in', etc.).
 */
function findOperatorStart(token: string): number {
  let lastMatch = -1
  for (let i = 0; i < token.length; i++) {
    if (token[i] !== '.') continue
    const rest = token.slice(i + 1)
    const seg = rest.startsWith('not.') ? rest.slice(4) : rest
    const match = /^[a-z]+/i.exec(seg)
    if (match && OPERATORS.has(match[0].toLowerCase())) {
      lastMatch = i + 1
    }
  }
  return lastMatch
}

/** Parse a plain, dotted relation prefix (`posts.comments`), if it is one. */
function relationFromPrefix(prefix: string): string[] | undefined {
  if (prefix === '') return []
  if (hasJsonPathOperator(prefix)) return undefined
  const segments = splitKeySegments(prefix)
  if (segments.some((s) => !/^(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]+")$/.test(s))) return undefined
  // A trailing operator keyword means this was a filter value, not a relation.
  if (OPERATORS.has(segments[segments.length - 1]!.toLowerCase())) return undefined
  return segments
}

/** Parse a logical expression body, e.g. `a.eq.1,and(b.gt.2,c.lt.3)`. */
function parseExpression(token: string, relation: string[]): FilterNode {
  const trimmed = token.trim()
  let kind: 'and' | 'or' | undefined
  let inner = ''
  let combined = relation
  const logical = /^(and|or)\((.*)\)$/s.exec(trimmed)
  if (logical) {
    kind = logical[1] as 'and' | 'or'
    inner = logical[2]!
  } else {
    // A relation-qualified logical group (`posts.and(...)`, `posts.comments.or(...)`)
    // must hand its relation to every child, not only to the group node. Match
    // the logical call as a suffix so a '.' inside a nested expression does not
    // split the relation prefix in the wrong place.
    const qualified = /^(.*)\.(and|or)\((.*)\)$/s.exec(trimmed)
    if (qualified) {
      const prefixRelation = relationFromPrefix(qualified[1]!)
      if (prefixRelation) {
        kind = qualified[2] as 'and' | 'or'
        inner = qualified[3]!
        combined = [...relation, ...prefixRelation]
      }
    }
  }
  if (kind !== undefined) {
    const nodes = splitTopLevel(inner, ',')
      .map((t) => t.trim())
      .filter((t) => t !== '')
      .map((t) => parseExpression(t, combined))
    return { kind, nodes, relation: combined.length ? combined : undefined }
  }
  const opStart = findOperatorStart(trimmed)
  if (opStart === -1) throw parseError(`malformed expression ${JSON.stringify(token)}`)
  const key = trimmed.slice(0, opStart - 1)
  const { relation: rel, path } = parseKeyPath(key)
  const combinedFilterRelation = rel.length ? [...relation, ...rel] : relation
  return parseOperatorAndValue(trimmed.slice(opStart), path, combinedFilterRelation)
}

/** The reserved query-string keys that are not filters. */
const RESERVED = new Set([
  'select',
  'order',
  'limit',
  'offset',
  'on_conflict',
  'columns',
  'or',
  'and',
])

/**
 * Parse every non-reserved query-string parameter into filter nodes.
 * Embedded-resource filters/modifiers are returned so the planner can handle
 * them (or reject them with a clear error if embedding is unsupported).
 */
export interface EmbeddedFilter {
  /** Full query-string key, e.g. `posts.title` or `instruments.or`. */
  key: string
  value: string
}

export interface ParsedFilters {
  filters: FilterNode[]
  embedded: EmbeddedFilter[]
}

export function parseFilters(params: URLSearchParams): ParsedFilters {
  const filters: FilterNode[] = []
  const embedded: EmbeddedFilter[] = []
  for (const [key, value] of params) {
    if (key === 'or' || key === 'and') {
      filters.push({
        kind: key,
        nodes: splitTopLevel(stripParens(value), ',')
          .map((t) => t.trim())
          .filter((t) => t !== '')
          .map((t) => parseExpression(t, [])),
        relation: undefined,
      })
      continue
    }
    if (RESERVED.has(key)) {
      // Reserved keys are never filters. Deterministic rule: a filter-shaped
      // value (`.eq(...)`, including `not.` and case variants) is rejected,
      // anything else is ignored. Embedded `or`/`and` keys (e.g. `posts.or`)
      // are not reserved: they fall through to `embedded` and are routed as
      // logical params by classifyEmbeddedParam().
      if (looksLikeFilterValue(value)) {
        throw parseError(`'${key}' is a reserved parameter name and cannot be used as a filter column`)
      }
      continue
    }
    // Split with quote/escape awareness so a dot inside a quoted JSON key is
    // not mistaken for an embedded-resource path.
    if (splitKeySegments(key).length > 1) {
      embedded.push({ key, value })
      continue
    }
    const { path } = parseKeyPath(key)
    filters.push(parseOperatorAndValue(value, path, []))
  }
  return { filters, embedded }
}

/**
 * Heuristic: does a query-string value carry a PostgREST filter operator
 * (`op.value` or `not.op.value`)? Used to separate RPC arguments from filters.
 */
export function looksLikeFilterValue(value: string): boolean {
  let rest = value
  if (/^not\./i.test(rest)) rest = rest.slice(4)
  const dot = rest.indexOf('.')
  if (dot <= 0) return false
  const token = rest.slice(0, dot)
  const m = /^([a-z]+)(?:\(([^()]*)\))?$/i.exec(token)
  return m !== null && OPERATORS.has(m[1]!.toLowerCase())
}

function stripParens(value: string): string {
  if (value.startsWith('(') && value.endsWith(')')) return value.slice(1, -1)
  return value
}

/** Parse a PostgREST list literal such as `(1,2,"a b")` or `{a,b}`. */
export function parseListLiteral(raw: string): string[] {
  let inner = raw
  if ((inner.startsWith('(') && inner.endsWith(')')) || (inner.startsWith('{') && inner.endsWith('}'))) {
    inner = inner.slice(1, -1)
  }
  if (inner.trim() === '') return []
  const out: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!
    if (c === '"') {
      if (quoted && inner[i + 1] === '"') {
        current += '"'
        i++
        continue
      }
      quoted = !quoted
      continue
    }
    if (c === '\\' && i + 1 < inner.length) {
      // A backslash escapes the next character, including separators and quotes.
      current += inner[i + 1]
      i++
      continue
    }
    if (c === ',' && !quoted) {
      out.push(current)
      current = ''
      continue
    }
    current += c
  }
  out.push(current)
  return out
}
