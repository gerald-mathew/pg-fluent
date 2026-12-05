import { PgFluentError } from '../errors/index.js'
import { ParamBag, renderColumn } from '../sql/builder.js'
import { parseListLiteral } from '../parser/filter.js'
import type { FilterCondition, FilterNode, LogicalFilter, ResolvedRelationship } from '../parser/types.js'
import { quoteIdent, quoteQualified } from '../sql/quote.js'

const FTS_FN: Readonly<Record<string, string>> = {
  fts: 'to_tsquery',
  plfts: 'plainto_tsquery',
  phfts: 'phraseto_tsquery',
  wfts: 'websearch_to_tsquery',
}

const IS_KEYWORDS: Readonly<Record<string, string>> = {
  null: 'NULL',
  true: 'TRUE',
  false: 'FALSE',
  unknown: 'UNKNOWN',
  not_null: 'NOT NULL',
}

// IS DISTINCT FROM accepts the same boolean/null keywords as IS, but NOT NULL
// is not a valid RHS for IS DISTINCT FROM.
const IS_DISTINCT_KEYWORDS: Readonly<Record<string, string>> = {
  null: 'NULL',
  true: 'TRUE',
  false: 'FALSE',
  unknown: 'UNKNOWN',
}

function invalid(message: string): PgFluentError {
  return new PgFluentError('PGFLUENT_INVALID_QUERY', message)
}

function renderCondition(cond: FilterCondition, bag: ParamBag, alias: string): string {
  const col = renderColumn(alias, cond.column.base, cond.column.steps, bag)
  let expr: string
  switch (cond.operator) {
    case 'eq':
      expr = `${col} = ${bag.add(cond.value)}`
      break
    case 'neq':
      expr = `${col} <> ${bag.add(cond.value)}`
      break
    case 'gt':
      expr = `${col} > ${bag.add(cond.value)}`
      break
    case 'gte':
      expr = `${col} >= ${bag.add(cond.value)}`
      break
    case 'lt':
      expr = `${col} < ${bag.add(cond.value)}`
      break
    case 'lte':
      expr = `${col} <= ${bag.add(cond.value)}`
      break
    case 'like':
      expr = renderLike('LIKE', col, cond, bag)
      break
    case 'ilike':
      expr = renderLike('ILIKE', col, cond, bag)
      break
    case 'match':
      expr = `${col} ~ ${bag.add(cond.value)}`
      break
    case 'imatch':
      expr = `${col} ~* ${bag.add(cond.value)}`
      break
    case 'is': {
      const keyword = IS_KEYWORDS[cond.value.toLowerCase()]
      if (!keyword) throw invalid(`Invalid value for "is": ${cond.value}`)
      expr = `${col} IS ${keyword}`
      break
    }
    case 'isdistinct': {
      const keyword = IS_DISTINCT_KEYWORDS[cond.value.toLowerCase()]
      expr = keyword
        ? `${col} IS DISTINCT FROM ${keyword}`
        : `${col} IS DISTINCT FROM ${bag.add(cond.value)}`
      break
    }
    case 'in': {
      const list = parseListLiteral(cond.value)
      if (list.length === 0) expr = 'FALSE'
      else expr = `${col} = ANY(${bag.add(list)})`
      break
    }
    case 'cs':
      expr = `${col} @> ${bag.add(cond.value)}`
      break
    case 'cd':
      expr = `${col} <@ ${bag.add(cond.value)}`
      break
    case 'ov':
      expr = `${col} && ${bag.add(cond.value)}`
      break
    case 'sl':
      expr = `${col} << ${bag.add(cond.value)}`
      break
    case 'sr':
      expr = `${col} >> ${bag.add(cond.value)}`
      break
    case 'nxl':
      expr = `${col} &> ${bag.add(cond.value)}`
      break
    case 'nxr':
      expr = `${col} &< ${bag.add(cond.value)}`
      break
    case 'adj':
      expr = `${col} -|- ${bag.add(cond.value)}`
      break
    case 'fts':
    case 'plfts':
    case 'phfts':
    case 'wfts': {
      const fn = FTS_FN[cond.operator]!
      if (cond.config !== undefined) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(cond.config)) {
          throw invalid(`Invalid text search configuration: ${cond.config}`)
        }
        expr = `${col} @@ ${fn}(${bag.add(cond.config)}::regconfig, ${bag.add(cond.value)})`
      } else {
        expr = `${col} @@ ${fn}(${bag.add(cond.value)})`
      }
      break
    }
    default:
      throw invalid(`Unsupported operator: ${String(cond.operator)}`)
  }
  return cond.negated ? `NOT (${expr})` : expr
}

/**
 * PostgREST-compatible LIKE/ILIKE pattern handling: `*` is translated to the
 * SQL wildcard `%` as a convenience, while user-supplied `%` and `_` are passed
 * through unchanged and keep their wildcard meaning. This is intentional (it
 * matches PostgREST); do not escape them here without treating it as a breaking
 * behavior change.
 */
function toLikePattern(value: string): string {
  return value.replace(/\*/g, '%')
}

function renderLike(op: string, col: string, cond: FilterCondition, bag: ParamBag): string {
  if (cond.modifier === 'any' || cond.modifier === 'all') {
    const list = parseListLiteral(cond.value).map(toLikePattern)
    return `${col} ${op} ${cond.modifier.toUpperCase()}(${bag.add(list)}::text[])`
  }
  return `${col} ${op} ${bag.add(toLikePattern(cond.value))}`
}

function renderNode(node: FilterNode, bag: ParamBag, alias: string): string {
  if (node.kind === 'condition') return renderCondition(node, bag, alias)
  if (node.nodes.length === 0) return node.kind === 'and' ? 'TRUE' : 'FALSE'
  const joiner = node.kind === 'and' ? ' AND ' : ' OR '
  return `(${node.nodes.map((n) => renderNode(n, bag, alias)).join(joiner)})`
}

/** Render a node ignoring any embedded-relation prefix (used inside EXISTS). */
function renderRelationStripped(node: FilterNode, bag: ParamBag, alias: string): string {
  if (node.kind === 'condition') return renderCondition(node, bag, alias)
  if (node.nodes.length === 0) return node.kind === 'and' ? 'TRUE' : 'FALSE'
  const joiner = node.kind === 'and' ? ' AND ' : ' OR '
  return `(${node.nodes.map((n) => renderRelationStripped(n, bag, alias)).join(joiner)})`
}

export interface WhereContext {
  /** The alias of the base row being filtered (defaults to `alias`). */
  baseAlias?: string
  /** Resolve an embedded relation by its first path segment. */
  resolveRel?: (relation: string) => ResolvedRelationship | undefined
  /** Resolve a full dotted relation path to one relationship per hop. */
  resolveChain?: (relation: string[]) => ResolvedRelationship[] | undefined
  /** Shared counter for unique EXISTS aliases across a statement. */
  aliasCounter?: { n: number }
}

function relationKey(relation: string[]): string {
  return relation.join('.')
}

function joinCondition(
  rel: ResolvedRelationship,
  baseAlias: string,
  subAlias: string,
  _bag: ParamBag
): string {
  const conditions: string[] = []
  for (let i = 0; i < rel.baseColumns.length; i++) {
    conditions.push(
      `${baseAlias}.${quoteIdent(rel.baseColumns[i]!)} = ${subAlias}.${quoteIdent(rel.relationColumns[i]!)}`
    )
  }
  return conditions.join(' AND ')
}

function resolveChain(relation: string[], ctx: WhereContext): ResolvedRelationship[] | undefined {
  const chain = ctx.resolveChain?.(relation)
  if (chain && chain.length === relation.length) return chain
  if (relation.length === 1) {
    const rel = ctx.resolveRel?.(relation[0]!)
    if (rel) return [rel]
  }
  return undefined
}

function missingRelation(relation: string[]): PgFluentError {
  return new PgFluentError(
    'PGFLUENT_INVALID_QUERY',
    `Could not resolve embedded relation '${relationKey(relation)}' for filtering`
  )
}

/** Allocate aliases for an EXISTS chain; keep `pgfl_f` for single-hop filters. */
function relationAliases(length: number, ctx: WhereContext): string[] {
  return Array.from({ length }, () =>
    length === 1 ? quoteIdent('pgfl_f') : quoteIdent(`pgfl_f${++ctx.aliasCounter!.n}`)
  )
}

/** Nest one EXISTS per hop so filters can reach through multiple embeds. */
function relationExistsChain(
  chain: ResolvedRelationship[],
  aliases: string[],
  predicate: string,
  baseAlias: string,
  bag: ParamBag
): string {
  let sql = predicate
  for (let i = chain.length - 1; i >= 0; i--) {
    const from = quoteQualified(chain[i]!.table.schema, chain[i]!.table.name)
    const parent = i === 0 ? baseAlias : aliases[i - 1]!
    const parts = [joinCondition(chain[i]!, parent, aliases[i]!, bag), sql].filter((s) => s !== '')
    sql = `EXISTS (SELECT 1 FROM ${from} AS ${aliases[i]} WHERE ${parts.join(' AND ')})`
  }
  return sql
}

/** Render a single relation-prefixed leaf condition as nested EXISTS subqueries. */
function renderRelationCondition(
  cond: FilterCondition,
  bag: ParamBag,
  alias: string,
  ctx: WhereContext
): string {
  const relation = cond.relation!
  const chain = resolveChain(relation, ctx)
  if (!chain) throw missingRelation(relation)
  const aliases = relationAliases(relation.length, ctx)
  const predicate = renderCondition(cond, bag, aliases[aliases.length - 1]!)
  return relationExistsChain(chain, aliases, predicate, ctx.baseAlias ?? alias, bag)
}

/**
 * Render a logical subtree that carries an explicit relation prefix as one
 * EXISTS chain over that path. Nodes without a prefix are rendered branch by
 * branch: each relation-prefixed leaf becomes its own EXISTS, which is how
 * PostgREST treats `or=(posts.a.eq.x,posts.a.eq.y)` (either post may match).
 */
function renderRelationTree(
  node: LogicalFilter,
  bag: ParamBag,
  alias: string,
  ctx: WhereContext
): string {
  const relation = node.relation!
  const chain = resolveChain(relation, ctx)
  if (!chain) throw missingRelation(relation)
  const aliases = relationAliases(relation.length, ctx)
  const predicate = renderRelationStripped(node, bag, aliases[aliases.length - 1]!)
  return relationExistsChain(chain, aliases, predicate, ctx.baseAlias ?? alias, bag)
}

function renderTopNode(node: FilterNode, bag: ParamBag, alias: string, ctx: WhereContext): string {
  if (node.kind === 'condition') {
    if (node.relation?.length) return renderRelationCondition(node, bag, alias, ctx)
    return renderNode(node, bag, alias)
  }
  if (node.relation?.length) return renderRelationTree(node, bag, alias, ctx)
  if (node.nodes.length === 0) return node.kind === 'and' ? 'TRUE' : 'FALSE'
  const joiner = node.kind === 'and' ? ' AND ' : ' OR '
  return `(${node.nodes.map((n) => renderTopNode(n, bag, alias, ctx)).join(joiner)})`
}

/** Compile a list of top-level filter nodes into a `WHERE` clause body. */
export function renderWhere(
  nodes: FilterNode[],
  bag: ParamBag,
  alias: string,
  ctx?: WhereContext
): string {
  const context: WhereContext = { aliasCounter: { n: 0 }, ...ctx }
  const parts: string[] = []
  for (const node of nodes) {
    parts.push(renderTopNode(node, bag, alias, context))
  }
  return parts.length ? parts.join(' AND ') : 'TRUE'
}
