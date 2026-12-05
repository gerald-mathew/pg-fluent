import { PgFluentError, PostgrestRequestError } from '../errors/index.js'
import { parseFilters } from '../parser/filter.js'
import { parseOrder } from '../parser/order.js'
import { itemOutputKey } from '../parser/select.js'
import type {
  EmbedItem,
  EmbeddedParam,
  FilterNode,
  ParsedRequest,
  ResolvedRelationship,
  SelectItem,
} from '../parser/types.js'
import type { ForeignKeyInfo, SchemaCache } from '../schema/cache.js'
import { formatSelectExpr, ParamBag } from '../sql/builder.js'
import { quoteIdent, quoteQualified } from '../sql/quote.js'
import { renderWhere } from './where.js'

export interface BuildContext {
  req: ParsedRequest
  bag: ParamBag
  maxRows: number
  counter: { n: number }
  /** Path of embed aliases from the base table to the current level. */
  path: string[]
  /** LATERAL joins introduced by spread embeds at this level. */
  lateralJoins?: string[]
}

function noRelationship(base: string, relation: string, hint?: string): PostgrestRequestError {
  return new PostgrestRequestError(
    'PGRST200',
    `Could not find a relationship between '${base}' and '${relation}' in the schema cache`,
    hint ? { hint: `Attempted to use hint '${hint}'` } : {}
  )
}

function ambiguousRelationship(base: string, relation: string): PostgrestRequestError {
  return new PostgrestRequestError(
    'PGRST201',
    `Could not embed because more than one relationship was found for '${base}' and '${relation}'`
  )
}

function hintPriority(fk: ForeignKeyInfo, hint: string | undefined): number {
  if (hint === undefined) return 3
  if (fk.constraint === hint) return 3
  if (fk.columns.includes(hint)) return 2
  if (fk.referencedColumns.includes(hint)) return 1
  return 0
}

/** Hints that select one side of a self-referencing relationship. */
function cardinalityHint(hint: string | undefined): 'to-one' | 'to-many' | undefined {
  switch (hint?.toLowerCase()) {
    case 'm2o':
    case 'many-to-one':
    case 'to-one':
      return 'to-one'
    case 'o2m':
    case 'one-to-many':
    case 'to-many':
      return 'to-many'
    default:
      return undefined
  }
}

async function findJunctions(
  base: { schema: string; name: string },
  target: string,
  fks: ForeignKeyInfo[],
  related: (schema: string, table: string) => Promise<ForeignKeyInfo[]>
): Promise<Array<{ link: ForeignKeyInfo; target: ForeignKeyInfo; junction: { schema: string; name: string } }>> {
  const results: Array<{
    link: ForeignKeyInfo
    target: ForeignKeyInfo
    junction: { schema: string; name: string }
  }> = []
  for (const link of fks) {
    const outgoing = link.sourceSchema === base.schema && link.sourceTable === base.name
    const incoming = link.referencedSchema === base.schema && link.referencedTable === base.name
    if (!outgoing && !incoming) continue
    const junction = outgoing
      ? { schema: link.referencedSchema, name: link.referencedTable }
      : { schema: link.sourceSchema, name: link.sourceTable }
    if (junction.name === target) continue
    const jfks = await related(junction.schema, junction.name)
    for (const targetFk of jfks) {
      if (
        targetFk.sourceSchema === junction.schema &&
        targetFk.sourceTable === junction.name &&
        targetFk.referencedTable === target
      ) {
        results.push({ link, target: targetFk, junction })
      }
    }
  }
  return results
}

async function resolveEmbed(
  base: { schema: string; name: string },
  item: EmbedItem,
  cache: SchemaCache
): Promise<void> {
  const fks = await cache.getForeignKeys(base.schema, base.name)
  const target = item.relation
  const cardinality = cardinalityHint(item.hint)
  const fkHint = cardinality ? undefined : item.hint
  const selfReference = target === base.name
  const candidates: Array<{
    rel: NonNullable<EmbedItem['relationship']>
    priority: number
    fk: ForeignKeyInfo
    direction: 'to-one' | 'to-many'
  }> = []

  // A cardinality hint disambiguates self-references by join direction:
  // `m2o`/`to-one` follows an outgoing FK, `o2m`/`to-many` an incoming one.
  const allowOutgoing = cardinality !== 'to-many'
  const allowIncoming = cardinality !== 'to-one'
  for (const fk of fks) {
    const outgoing = fk.sourceSchema === base.schema && fk.sourceTable === base.name
    const incoming = fk.referencedSchema === base.schema && fk.referencedTable === base.name
    const priority = hintPriority(fk, fkHint)
    if (allowOutgoing && outgoing && fk.referencedTable === target && priority > 0) {
      candidates.push({
        rel: {
          kind: 'to-one',
          table: { schema: fk.referencedSchema, name: fk.referencedTable },
          baseColumns: fk.columns,
          relationColumns: fk.referencedColumns,
        },
        priority,
        fk,
        direction: 'to-one',
      })
    }
    if (allowIncoming && incoming && fk.sourceTable === target && priority > 0) {
      candidates.push({
        rel: {
          kind: 'to-many',
          table: { schema: fk.sourceSchema, name: fk.sourceTable },
          baseColumns: fk.referencedColumns,
          relationColumns: fk.columns,
        },
        priority,
        fk,
        direction: 'to-many',
      })
    }
  }

  // Prefer exact constraint name, then source column, then referenced column.
  if (fkHint && candidates.length > 1) {
    const best = Math.max(...candidates.map((c) => c.priority))
    const bestMatches = candidates.filter((c) => c.priority === best)
    if (bestMatches.length > 0) candidates.splice(0, candidates.length, ...bestMatches)
  }

  // A table-named self-reference has two valid directions. Without an explicit
  // cardinality hint it means "children" (to-many); a source-column hint still
  // selects the owning side (to-one), matching PostgREST's `!column` syntax.
  if (selfReference && cardinality === undefined && candidates.length > 1) {
    const sourceColumnHint =
      fkHint !== undefined && candidates.some((c) => c.fk.columns.includes(fkHint))
    const preferred = sourceColumnHint ? 'to-one' : 'to-many'
    const preferredCandidates = candidates.filter((c) => c.direction === preferred)
    if (preferredCandidates.length > 0) {
      candidates.splice(0, candidates.length, ...preferredCandidates)
    }
  }

  let chosen: NonNullable<EmbedItem['relationship']> | undefined
  if (candidates.length === 1) {
    chosen = candidates[0]!.rel
  } else if (candidates.length === 0) {
    const junctions = await findJunctions(base, target, fks, (s, t) =>
      cache.getForeignKeys(s, t)
    )
    const filtered = fkHint
      ? junctions.filter(
          (j) =>
            j.junction.name === fkHint ||
            j.link.constraint === fkHint ||
            j.target.constraint === fkHint
        )
      : junctions
    if (filtered.length === 1) {
      const { link, target: targetFk, junction } = filtered[0]!
      const outgoing = link.sourceSchema === base.schema && link.sourceTable === base.name
      chosen = {
        kind: 'to-many',
        table: { schema: targetFk.referencedSchema, name: targetFk.referencedTable },
        baseColumns: outgoing ? link.columns : link.referencedColumns,
        relationColumns: targetFk.referencedColumns,
        junction: {
          schema: junction.schema,
          name: junction.name,
          baseColumns: outgoing ? link.columns : link.referencedColumns,
          junctionBaseColumns: outgoing ? link.referencedColumns : link.columns,
          relationColumns: targetFk.referencedColumns,
          junctionRelationColumns: targetFk.columns,
        },
      }
    } else if (filtered.length > 1) {
      throw ambiguousRelationship(base.name, target)
    } else {
      throw noRelationship(base.name, target, item.hint)
    }
  } else {
    throw ambiguousRelationship(base.name, target)
  }

  item.relationship = chosen
  const table = chosen!.table
  for (const child of item.columns) {
    if (child.kind === 'embed') await resolveEmbed(table, child, cache)
  }
}

/** Resolve and attach relationship metadata for every embed in the request. */
export async function resolveRelationships(req: ParsedRequest, cache: SchemaCache): Promise<void> {
  if (req.resource.kind !== 'table') return
  const base = { schema: req.schema, name: req.resource.name }
  for (const item of req.select) {
    if (item.kind === 'embed') await resolveEmbed(base, item, cache)
  }
}

function relationPathKey(relation: string[]): string {
  return relation.join('.')
}

/**
 * Key for a relation referenced inside an embedded filter: the embed path
 * (aliases) plus the relation path relative to the embed's table.
 */
function embedRelationKey(embedPath: string[], relation: string[]): string {
  return JSON.stringify([embedPath, relation])
}

/** Find an embed in the select tree by its alias path. */
function findEmbedByPath(items: SelectItem[], path: string[]): EmbedItem | undefined {
  let current = items
  let found: EmbedItem | undefined
  for (const segment of path) {
    found = current.find(
      (item): item is EmbedItem => item.kind === 'embed' && item.alias === segment
    )
    if (!found) return undefined
    current = found.columns
  }
  return found
}

/** Equality conditions joining `baseColumns` of one side to `otherColumns` of another. */
function joinColumns(
  baseAlias: string,
  baseColumns: string[],
  otherAlias: string,
  otherColumns: string[]
): string[] {
  if (baseColumns.length !== otherColumns.length) {
    throw new PgFluentError(
      'PGFLUENT_INVALID_QUERY',
      `Mismatched relationship columns: ${baseColumns.length} vs ${otherColumns.length}`
    )
  }
  return baseColumns.map(
    (col, i) => `${baseAlias}.${quoteIdent(col)} = ${otherAlias}.${quoteIdent(otherColumns[i]!)}`
  )
}

/** Walk a dotted relation path and resolve each hop against the schema cache. */
async function resolveRelationshipChain(
  base: { schema: string; name: string },
  segments: string[],
  cache: SchemaCache,
  requireToOne: boolean
): Promise<ResolvedRelationship[]> {
  const chain: ResolvedRelationship[] = []
  let current = base
  for (const segment of segments) {
    const item: EmbedItem = {
      kind: 'embed',
      alias: segment,
      relation: segment,
      columns: [],
      inner: false,
      spread: false,
    }
    await resolveEmbed(current, item, cache)
    const rel = item.relationship!
    if (requireToOne && rel.kind !== 'to-one') {
      throw ambiguousRelationship(current.name, segment)
    }
    chain.push(rel)
    current = rel.table
  }
  return chain
}

/**
 * Resolve to-one relationships used by related-table ordering
 * (`order=address.city.asc`). Relationships are resolved even when the embed
 * is not part of `select`, matching PostgREST, and stored on the request keyed
 * by dotted path.
 */
export async function resolveOrderRelationships(
  req: ParsedRequest,
  cache: SchemaCache
): Promise<void> {
  if (req.resource.kind !== 'table') return
  const base = { schema: req.schema, name: req.resource.name }
  if (req.orderRelationships === undefined) req.orderRelationships = new Map()
  for (const term of req.order) {
    if (!term.relation || term.relation.length === 0) continue
    const key = relationPathKey(term.relation)
    if (req.orderRelationships.has(key)) continue
    req.orderRelationships.set(key, await resolveRelationshipChain(base, term.relation, cache, true))
  }
}

/**
 * Resolve relationships referenced by relation-prefixed filters, including
 * logical trees (`or=(posts.title.eq.x)`, `posts.comments.body=eq.y`). Both
 * to-one and to-many hops are allowed because filters compile to `EXISTS`.
 * Chains are keyed by the full dotted path; the first hop is also kept in
 * `filterRelationships` for compatibility.
 */
export async function resolveFilterRelationships(
  req: ParsedRequest,
  cache: SchemaCache
): Promise<void> {
  if (req.resource.kind !== 'table') return
  const base = { schema: req.schema, name: req.resource.name }
  if (req.filterRelationships === undefined) req.filterRelationships = new Map()
  if (req.filterRelationshipChains === undefined) req.filterRelationshipChains = new Map()
  const pending = new Map<string, string[]>()
  const add = (relation: string[] | undefined): void => {
    if (!relation || relation.length === 0) return
    pending.set(relationPathKey(relation), relation)
  }
  const collect = (node: FilterNode): void => {
    add(node.relation)
    if (node.kind === 'condition') return
    for (const child of node.nodes) collect(child)
  }
  for (const node of req.filters) collect(node)
  for (const e of req.embedded) {
    if (e.kind === 'filter' || e.kind === 'or' || e.kind === 'and') add(e.path)
  }
  for (const [key, relation] of pending) {
    const chain = await resolveRelationshipChain(base, relation, cache, false)
    req.filterRelationshipChains.set(key, chain)
    if (!req.filterRelationships.has(relation[0]!)) {
      req.filterRelationships.set(relation[0]!, chain[0]!)
    }
  }

  // Relations referenced inside an embedded logical body are relative to the
  // embedded table, not the base table: `posts.or=(comments.body.eq.x,...)`
  // needs `posts -> comments`. Resolve them from the embed's table so the
  // embed renderer can compile the nested condition to EXISTS.
  const embeddedPending = new Map<
    string,
    { relation: string[]; table: { schema: string; name: string } }
  >()
  for (const e of req.embedded) {
    if (e.kind !== 'or' && e.kind !== 'and') continue
    // Only the select tree knows the embed's actual table (and alias), so skip
    // params that do not target a resolved embed (e.g. mutation filters).
    const embed = findEmbedByPath(req.select, e.path)
    if (!embed?.relationship) continue
    const table = embed.relationship.table
    const parsed = parseFilters(new URLSearchParams([[e.key, e.value]]))
    const collectEmbedded = (node: FilterNode): void => {
      if (node.relation?.length) {
        const key = embedRelationKey(e.path, node.relation)
        if (!embeddedPending.has(key)) {
          embeddedPending.set(key, {
            relation: node.relation,
            table,
          })
        }
      }
      if (node.kind === 'condition') return
      for (const child of node.nodes) collectEmbedded(child)
    }
    for (const node of parsed.filters) collectEmbedded(node)
  }
  if (embeddedPending.size > 0) {
    if (req.embedFilterRelationshipChains === undefined) {
      req.embedFilterRelationshipChains = new Map()
    }
    for (const [key, { relation, table }] of embeddedPending) {
      const chain = await resolveRelationshipChain(table, relation, cache, false)
      req.embedFilterRelationshipChains.set(key, chain)
    }
  }
}

function embeddedFor(req: ParsedRequest, path: string[]): EmbeddedParam[] {
  return req.embedded.filter(
    (p) => p.path.length === path.length && p.path.every((s, i) => s === path[i])
  )
}

function renderOrderClause(entries: EmbeddedParam[], alias: string, bag: ParamBag): string {
  const order = entries.find((e) => e.kind === 'order')
  if (!order) return ''
  const terms = parseOrder(order.value)
  if (terms.length === 0) return ''
  const parts = terms.map((term) => {
    const col = formatSelectExpr(alias, term.column.base, term.column.steps, undefined, bag)
    let sql = `${col} ${term.ascending ? 'ASC' : 'DESC'}`
    if (term.nullsFirst === true) sql += ' NULLS FIRST'
    else if (term.nullsFirst === false) sql += ' NULLS LAST'
    return sql
  })
  return ` ORDER BY ${parts.join(', ')}`
}

function modifierNumber(entries: EmbeddedParam[], kind: 'limit' | 'offset'): number | undefined {
  const found = entries.find((e) => e.kind === kind)
  if (!found) return undefined
  const n = Number(found.value)
  return Number.isInteger(n) && n >= 0 ? n : undefined
}

function renderEmbedFilter(
  entries: EmbeddedParam[],
  alias: string,
  bag: ParamBag,
  ctx: BuildContext
): string {
  const params = entries
    .filter((e) => e.kind === 'filter' || e.kind === 'or' || e.kind === 'and')
    .map((e) => [e.key, e.value] as [string, string])
  if (params.length === 0) return ''
  const parsed = parseFilters(new URLSearchParams(params))
  const embedPath = ctx.path
  return renderWhere(parsed.filters, bag, alias, {
    baseAlias: alias,
    resolveRel: (relation) => {
      const chain = ctx.req.embedFilterRelationshipChains?.get(
        embedRelationKey(embedPath, [relation])
      )
      return chain?.[0]
    },
    resolveChain: (relation) =>
      ctx.req.embedFilterRelationshipChains?.get(embedRelationKey(embedPath, relation)),
  })
}

function buildEmbedSource(
  item: EmbedItem,
  parentAlias: string,
  alias: string,
  ctx: BuildContext
): { fromExpr: string; condition: string } {
  const rel = item.relationship!
  const conditions: string[] = []
  let fromExpr: string
  if (rel.junction) {
    const junctionAlias = quoteIdent(`pgfl_j${++ctx.counter.n}`)
    // A junction FK may be composite: match every column pair, not just the first.
    const targetJoin = joinColumns(
      alias,
      rel.junction.relationColumns,
      junctionAlias,
      rel.junction.junctionRelationColumns
    )
    fromExpr =
      `${quoteQualified(rel.junction.schema, rel.junction.name)} AS ${junctionAlias} ` +
      `JOIN ${quoteQualified(rel.table.schema, rel.table.name)} AS ${alias} ON ` +
      targetJoin.join(' AND ')
    conditions.push(
      ...joinColumns(parentAlias, rel.baseColumns, junctionAlias, rel.junction.junctionBaseColumns)
    )
  } else {
    fromExpr = `${quoteQualified(rel.table.schema, rel.table.name)} AS ${alias}`
    conditions.push(...joinColumns(parentAlias, rel.baseColumns, alias, rel.relationColumns))
  }
  const filter = renderEmbedFilter(embeddedFor(ctx.req, ctx.path), alias, ctx.bag, ctx)
  if (filter !== '' && filter !== 'TRUE') conditions.push(filter)
  return { fromExpr, condition: conditions.join(' AND ') }
}

function buildEmbedExpr(item: EmbedItem, parentAlias: string, ctx: BuildContext): string {
  if (!item.relationship) {
    throw new PgFluentError('PGFLUENT_INTERNAL', `Unresolved embed: ${item.alias}`)
  }
  const alias = quoteIdent(`pgfl_e${++ctx.counter.n}`)
  const childCtx: BuildContext = { ...ctx, path: [...ctx.path, item.alias] }
  const { fromExpr, condition } = buildEmbedSource(item, parentAlias, alias, childCtx)
  const nested = collectInnerConditions(item.columns, alias, childCtx)
  const spreadJoins: string[] = []
  const parts = buildLevelProjection(item.columns, alias, { ...childCtx, lateralJoins: spreadJoins })
  const fromWithJoins = fromExpr + (spreadJoins.length ? `\n      ${spreadJoins.join('\n      ')}` : '')
  const entries = embeddedFor(childCtx.req, childCtx.path)
  const order = renderOrderClause(entries, alias, childCtx.bag)
  const limit = modifierNumber(entries, 'limit')
  const offset = modifierNumber(entries, 'offset')

  const where = [condition, ...nested].filter((c) => c !== '' && c !== 'TRUE').join(' AND ')
  const subAlias = quoteIdent('pgfl_x')

  if (item.relationship.kind === 'to-one') {
    let sub = `SELECT ${parts.join(', ')}\n      FROM ${fromWithJoins}`
    if (where) sub += `\n      WHERE ${where}`
    sub += limit !== undefined ? `\n      LIMIT ${limit}` : '\n      LIMIT 1'
    if (offset !== undefined) sub += `\n      OFFSET ${offset}`
    return `(SELECT to_json(${subAlias}) FROM (\n      ${sub}\n    ) AS ${subAlias}) AS ${quoteIdent(item.alias)}`
  }

  let sub = `SELECT ${parts.join(', ')}\n      FROM ${fromWithJoins}`
  if (where) sub += `\n      WHERE ${where}`
  sub += order
  const effectiveLimit = limit === undefined ? ctx.maxRows : Math.min(limit, ctx.maxRows)
  if (Number.isFinite(effectiveLimit)) sub += `\n      LIMIT ${effectiveLimit}`
  if (offset !== undefined) sub += `\n      OFFSET ${offset}`
  return (
    `(SELECT COALESCE(json_agg(row_to_json(${subAlias})), '[]'::json) FROM (\n      ${sub}\n    ) AS ${subAlias}) ` +
    `AS ${quoteIdent(item.alias)}`
  )
}

/**
 * Render a spread embed (`...rel(cols)`) as a single `LEFT JOIN LATERAL` that
 * produces all spread columns in one scan, merged into the parent object at
 * the top level. Only to-one relationships can be spread; nested embeds inside
 * a spread are not yet supported.
 */
function buildSpreadExpr(item: EmbedItem, parentAlias: string, ctx: BuildContext): string[] {
  if (!item.relationship) {
    throw new PgFluentError('PGFLUENT_INTERNAL', `Unresolved spread embed: ${item.alias}`)
  }
  if (item.inner) {
    throw new PgFluentError('PGFLUENT_INVALID_QUERY', '`!inner` cannot be combined with a spread embed')
  }
  if (item.relationship.kind !== 'to-one') {
    throw new PgFluentError(
      'PGFLUENT_INVALID_QUERY',
      `Spread embeds ('...${item.relation}') are only supported for to-one relationships`
    )
  }
  const alias = quoteIdent(`pgfl_s${++ctx.counter.n}`)
  const childCtx: BuildContext = { ...ctx, path: [...ctx.path, item.alias] }
  // `buildEmbedSource` already applies the embedded filters for this path.
  const { fromExpr, condition } = buildEmbedSource(item, parentAlias, alias, childCtx)

  const keys: string[] = []
  const projected: string[] = []
  for (const col of item.columns) {
    if (col.kind === 'embed') {
      throw new PgFluentError(
        'PGFLUENT_NOT_IMPLEMENTED',
        `Nested embeds inside a spread ('...${item.relation}') are not supported yet`
      )
    }
    if (col.kind === 'aggregate') {
      throw new PgFluentError(
        'PGFLUENT_INVALID_QUERY',
        `Aggregates cannot be used inside a spread ('...${item.relation}')`
      )
    }
    if (col.kind === 'star') {
      throw new PgFluentError(
        'PGFLUENT_INVALID_QUERY',
        `'...${item.relation}(*)' is not supported; list the columns to spread explicitly`
      )
    }
    const key = quoteIdent(itemOutputKey(col)!)
    keys.push(key)
    projected.push(`${formatSelectExpr(alias, col.path.base, col.path.steps, col.cast, childCtx.bag)} AS ${key}`)
  }
  if (keys.length === 0) return []

  // One lateral subquery per spread (instead of one correlated subquery per
  // column) avoids re-scanning the related table for every spread column.
  const join =
    `LEFT JOIN LATERAL (SELECT ${projected.join(', ')}\n` +
    `      FROM ${fromExpr}\n      WHERE ${condition}\n      LIMIT 1) AS ${alias} ON TRUE`
  if (ctx.lateralJoins) ctx.lateralJoins.push(join)
  else {
    // Preserve stand-alone behaviour when no join accumulator is supplied.
    return keys.map(
      (key) => `(SELECT ${alias}.${key}\n      FROM ${fromExpr}\n      WHERE ${condition}\n      LIMIT 1) AS ${key}`
    )
  }
  return keys.map((key) => `${alias}.${key} AS ${key}`)
}

/** Build select-list expressions for a level, including correlated embed subqueries. */
export function buildLevelProjection(
  items: SelectItem[],
  parentAlias: string,
  ctx: BuildContext
): string[] {
  const parts: string[] = []
  for (const item of items) {
    switch (item.kind) {
      case 'star':
        parts.push(`${parentAlias}.*`)
        break
      case 'column':
        parts.push(
          `${formatSelectExpr(parentAlias, item.path.base, item.path.steps, item.cast, ctx.bag)} AS ${quoteIdent(itemOutputKey(item)!)}`
        )
        break
      case 'aggregate': {
        const key = quoteIdent(itemOutputKey(item)!)
        if (!item.arg || 'star' in item.arg) {
          if (item.fn !== 'count') {
            throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Aggregate ${item.fn}(*) requires a column`)
          }
          parts.push(`count(*) AS ${key}`)
        } else {
          const col = formatSelectExpr(parentAlias, item.arg.base, item.arg.steps, undefined, ctx.bag)
          parts.push(`${item.fn}(${col}) AS ${key}`)
        }
        break
      }
      case 'embed':
        if (item.spread) parts.push(...buildSpreadExpr(item, parentAlias, ctx))
        else parts.push(buildEmbedExpr(item, parentAlias, ctx))
        break
    }
  }
  return parts.length ? parts : [`${parentAlias}.*`]
}

/** `EXISTS` conditions for direct `!inner` embeds at a level (parent alias `parentAlias`). */
export function collectInnerConditions(
  items: SelectItem[],
  parentAlias: string,
  ctx: BuildContext
): string[] {
  const conds: string[] = []
  for (const item of items) {
    if (item.kind !== 'embed' || !item.inner || !item.relationship) continue
    const alias = quoteIdent(`pgfl_i${++ctx.counter.n}`)
    const childCtx: BuildContext = { ...ctx, path: [...ctx.path, item.alias] }
    const { fromExpr, condition } = buildEmbedSource(item, parentAlias, alias, childCtx)
    const nested = collectInnerConditions(item.columns, alias, childCtx)
    const where = [condition, ...nested].filter((c) => c !== '' && c !== 'TRUE').join(' AND ')
    conds.push(`EXISTS (SELECT 1 FROM ${fromExpr}${where ? `\n      WHERE ${where}` : ''})`)
  }
  return conds
}
