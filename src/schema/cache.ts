import type { Executor } from '../exec/executor.js'

interface CacheEntry<T> {
  promise: Promise<T>
  /** Identifies this load so a stale callback cannot evict a newer entry. */
  id: symbol
  expiresAt: number
  accessedAt: number
}

export interface ColumnInfo {
  name: string
  hasDefault: boolean
  /** Raw `column_default` expression text, or `null` when the column has no default. */
  defaultExpr: string | null
  generated: boolean
  identity: boolean
  nullable: boolean
}

export interface TableInfo {
  schema: string
  name: string
  columns: ColumnInfo[]
  primaryKey: string[]
}

export interface ForeignKeyInfo {
  /** Constraint name, usable as an embedding hint (`!fk_name`). */
  constraint: string
  sourceSchema: string
  sourceTable: string
  /** Columns in `sourceTable` (the referencing side). */
  columns: string[]
  referencedSchema: string
  referencedTable: string
  /** Columns in `referencedTable`. */
  referencedColumns: string[]
}

export interface FunctionArgInfo {
  /** Argument name; `undefined` for unnamed positional arguments. */
  name?: string
  /** Formatted SQL type, e.g. `integer` or `text[]`. */
  type: string
  hasDefault: boolean
  /** Parameter mode: 'in' | 'out' | 'inout' | 'variadic' */
  mode: 'in' | 'out' | 'inout' | 'variadic'
}

export interface FunctionInfo {
  schema: string
  name: string
  /** The function returns a set of rows. */
  returnsSet: boolean
  /** `table`/`composite` rows vs a single `scalar`. */
  returnsRows: boolean
  /** Input arguments in declaration order (IN, INOUT and VARIADIC). */
  args: FunctionArgInfo[]
  volatility: 'immutable' | 'stable' | 'volatile'
}

const COLUMNS_SQL = `
SELECT a.attname AS name,
       (a.atthasdef OR a.attidentity <> '') AS has_default,
       pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
       (a.attgenerated = 's') AS generated,
       (a.attidentity IN ('a', 'd')) AS identity,
       (NOT a.attnotnull) AS nullable
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = c.oid AND ad.adnum = a.attnum
WHERE n.nspname = $1 AND c.relname = $2
  AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`

const PRIMARY_KEY_SQL = `
SELECT a.attname AS name
FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
WHERE i.indrelid = pg_catalog.format('%I.%I', $1::text, $2::text)::pg_catalog.regclass
  AND i.indisprimary
ORDER BY pg_catalog.array_position(i.indkey, a.attnum)`

const FUNCTIONS_SQL = `
SELECT p.proname AS name,
       p.proretset AS returns_set,
       p.provolatile AS volatility,
       p.pronargdefaults AS n_defaults,
       p.proargnames AS arg_names,
       p.proargmodes AS arg_modes,
       pg_catalog.string_to_array(p.proargtypes::text, ' ')::oid[] AS in_arg_types,
       p.proallargtypes AS all_arg_types,
       t.typtype AS return_typtype
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
JOIN pg_catalog.pg_type t ON t.oid = p.prorettype
WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind = 'f'
ORDER BY p.oid`

const TYPE_NAMES_SQL = `
SELECT n.nspname AS schema,
       t.oid,
       pg_catalog.format_type(t.oid, NULL) AS name
FROM pg_catalog.pg_type t
JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
WHERE t.oid = ANY ($1::oid[])`

const FOREIGN_KEYS_SQL = `
SELECT con.conname AS constraint,
       sn.nspname AS source_schema,
       sc.relname AS source_table,
       rn.nspname AS referenced_schema,
       rc.relname AS referenced_table,
       (SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
          FROM pg_catalog.unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns,
       (SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
          FROM pg_catalog.unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS referenced_columns
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class sc ON sc.oid = con.conrelid
JOIN pg_catalog.pg_namespace sn ON sn.oid = sc.relnamespace
JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid
JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
WHERE con.contype = 'f'
  AND ((sn.nspname = $1 AND sc.relname = $2) OR (rn.nspname = $1 AND rc.relname = $2))`

function volatilityOf(code: string): FunctionInfo['volatility'] {
  if (code === 'i') return 'immutable'
  if (code === 's') return 'stable'
  return 'volatile'
}

/** True when a catalog lookup failed because the relation vanished (racey DDL). */
function isMissingRelationError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === '42P01' || code === '3F000' || code === '42704') return true
  const message = String((err as { message?: unknown } | null)?.message ?? '').toLowerCase()
  return message.includes('undefined_table') || /relation .* does not exist/.test(message)
}

/** Lazily-loaded, cached catalog lookups for the exposed schemas. */
export class SchemaCache {
  private readonly tables = new Map<string, CacheEntry<TableInfo | undefined>>()
  private readonly functions = new Map<string, CacheEntry<FunctionInfo[]>>()
  private readonly foreignKeys = new Map<string, CacheEntry<ForeignKeyInfo[]>>()
  private readonly inFlight = new Set<Promise<unknown>>()
  private generation = 0

  /**
   * @param executor Query executor
   * @param options.maxSize Maximum number of entries per cache (default: 1000)
   * @param options.ttlMs Time-to-live in milliseconds (default: 5 minutes)
   */
  constructor(
    private readonly executor: Executor,
    options?: { maxSize?: number; ttlMs?: number }
  ) {
    this.maxSize = options?.maxSize ?? 1000
    this.ttlMs = options?.ttlMs ?? 5 * 60 * 1000
  }

  private readonly maxSize: number
  private readonly ttlMs: number

  private prune(store: Map<string, CacheEntry<unknown>>): void {
    if (store.size <= this.maxSize) return
    const now = Date.now()
    // First, remove expired entries
    for (const [key, entry] of store.entries()) {
      if (entry.expiresAt < now) store.delete(key)
    }
    // If still over limit, remove oldest by access time
    if (store.size > this.maxSize) {
      const entries = [...store.entries()].sort((a, b) => a[1].accessedAt - b[1].accessedAt)
      const toRemove = entries.slice(0, store.size - this.maxSize)
      for (const [key] of toRemove) store.delete(key)
    }
  }

  getTable(schema: string, table: string): Promise<TableInfo | undefined> {
    this.prune(this.tables as Map<string, CacheEntry<unknown>>)
    const key = `${schema}.${table}`
    return this.getOrLoad(this.tables, key, () => this.loadTable(schema, table))
  }

  /** All overloads of `schema.name` (empty when the function does not exist). */
  getFunction(schema: string, name: string): Promise<FunctionInfo[]> {
    this.prune(this.functions as Map<string, CacheEntry<unknown>>)
    const key = `${schema}.${name}`
    return this.getOrLoad(this.functions, key, () => this.loadFunctions(schema, name))
  }

  /** All foreign keys where `schema.table` is either side. */
  getForeignKeys(schema: string, table: string): Promise<ForeignKeyInfo[]> {
    this.prune(this.foreignKeys as Map<string, CacheEntry<unknown>>)
    const key = `${schema}.${table}`
    return this.getOrLoad(this.foreignKeys, key, () => this.loadForeignKeys(schema, table))
  }

  /**
   * Get or load with cache stampede prevention. Only one load occurs per key.
   * Failed loads are evicted so retries are possible.
   */
  private getOrLoad<T>(
    store: Map<string, CacheEntry<T>>,
    key: string,
    load: () => Promise<T>
  ): Promise<T> {
    let entry = store.get(key)
    if (entry && entry.expiresAt > Date.now()) {
      entry.accessedAt = Date.now()
      return entry.promise
    }
    const generation = this.generation
    const id = Symbol(key)
    const promise = load().then(
      (value) => {
        const current = store.get(key)
        if (this.generation === generation && current?.id === id) {
          current.expiresAt = Date.now() + this.ttlMs
        }
        return value
      },
      (err: unknown) => {
        if (this.generation === generation && store.get(key)?.id === id) {
          store.delete(key)
        }
        throw err
      }
    )
    const tracked = promise.finally(() => this.inFlight.delete(tracked))
    this.inFlight.add(tracked)
    const expiresAt = Date.now() + this.ttlMs
    entry = { promise: tracked, id, expiresAt, accessedAt: Date.now() }
    store.set(key, entry)
    return tracked
  }

  clear(): void {
    // Invalidate results from loads started before the clear so they cannot
    // repopulate the cache with stale catalog data after it has been cleared.
    this.generation++
    this.tables.clear()
    this.functions.clear()
    this.foreignKeys.clear()
  }

  /** Clear cache and wait for in-flight catalog queries to settle. */
  async refresh(): Promise<void> {
    this.clear()
    await Promise.allSettled([...this.inFlight])
  }

  private async loadForeignKeys(schema: string, table: string): Promise<ForeignKeyInfo[]> {
    const result = await this.executor.query(FOREIGN_KEYS_SQL, [schema, table])
    return result.rows.map((row) => ({
      constraint: String(row['constraint']),
      sourceSchema: String(row['source_schema']),
      sourceTable: String(row['source_table']),
      columns: (row['columns'] as string[] | null) ?? [],
      referencedSchema: String(row['referenced_schema']),
      referencedTable: String(row['referenced_table']),
      referencedColumns: (row['referenced_columns'] as string[] | null) ?? [],
    }))
  }

  private async loadTable(schema: string, table: string): Promise<TableInfo | undefined> {
    const columnsResult = await this.executor.query(COLUMNS_SQL, [schema, table])
    if (columnsResult.rows.length === 0) return undefined
    // Only resolve the regclass once the table is known to exist; otherwise a
    // transient/race condition would surface as a raw cast error.
    const pkResult = await this.executor.query(PRIMARY_KEY_SQL, [schema, table]).catch((err) => {
      // The table can be dropped between the column and primary-key queries.
      if (isMissingRelationError(err)) return undefined
      throw err
    })
    if (pkResult === undefined) return undefined
    const columns: ColumnInfo[] = columnsResult.rows.map((row) => ({
      name: String(row['name']),
      hasDefault: Boolean(row['has_default']),
      defaultExpr: row['default_expr'] === null ? null : String(row['default_expr']),
      generated: Boolean(row['generated']),
      identity: Boolean(row['identity']),
      nullable: Boolean(row['nullable']),
    }))
    const primaryKey = pkResult.rows.map((row) => String(row['name']))
    return { schema, name: table, columns, primaryKey }
  }

  private async loadFunctions(schema: string, name: string): Promise<FunctionInfo[]> {
    const result = await this.executor.query(FUNCTIONS_SQL, [schema, name])
    if (result.rows.length === 0) return []

    const oidSet = new Set<number>()
    const parsed: Array<
      Omit<FunctionInfo, 'args'> & { args: Array<{ name?: string; oid: number; mode: FunctionArgInfo['mode'] }>; nDefaults: number }
    > = []

    const asStringArray = (value: unknown): string[] | null => {
      if (Array.isArray(value)) return value as string[]
      if (typeof value === 'string') {
        const s = value.trim()
        if (s.startsWith('{') && s.endsWith('}')) {
          const inner = s.slice(1, -1)
          if (inner === '') return []
          return inner.split(',').map((x) => x.replace(/^"|"$/g, ''))
        }
      }
      return null
    }
    const asNumberArray = (value: unknown): number[] | null => {
      if (Array.isArray(value)) return value as number[]
      if (typeof value === 'string') {
        const s = value.trim()
        if (s.startsWith('{') && s.endsWith('}')) {
          const inner = s.slice(1, -1)
          if (inner === '') return []
          return inner.split(',').map((x) => Number(x))
        }
      }
      return null
    }
    const asNameArray = (value: unknown): (string | null)[] | null => {
      if (Array.isArray(value)) return value as (string | null)[]
      return asStringArray(value)
    }
    for (const row of result.rows) {
      const names = asNameArray(row['arg_names']) ?? []
      const modes = asStringArray(row['arg_modes'])
      const allTypes = asNumberArray(row['all_arg_types'])
      const inTypes = asNumberArray(row['in_arg_types']) ?? []
      const nDefaults = Number(row['n_defaults'] ?? 0)
      const args: Array<{ name?: string; oid: number; mode: FunctionArgInfo['mode'] }> = []
      if (modes && allTypes) {
        for (let i = 0; i < modes.length; i++) {
          const mode = modes[i]!
          if (mode === 'i' || mode === 'b' || mode === 'v') {
            const argMode = mode === 'v' ? 'variadic' : mode === 'b' ? 'inout' : 'in'
            args.push({ name: names[i] || undefined, oid: allTypes[i]!, mode: argMode })
          }
          // OUT and TABLE parameters are outputs, not call arguments; including
          // them would break overload arity and default-argument positions.
        }
      } else {
        for (let i = 0; i < inTypes.length; i++) {
          args.push({ name: names[i] || undefined, oid: inTypes[i]!, mode: 'in' })
        }
      }
      for (const arg of args) oidSet.add(arg.oid)
      const returnTyptype = String(row['return_typtype'] ?? '')
      const hasOutputCols = modes ? modes.some((m) => m === 'o' || m === 't') : false
      parsed.push({
        schema,
        name,
        returnsSet: Boolean(row['returns_set']),
        returnsRows: returnTyptype === 'c' || hasOutputCols,
        volatility: volatilityOf(String(row['volatility'] ?? 'v')),
        args,
        nDefaults,
      })
    }

    const typeNames = new Map<number, string>()
    if (oidSet.size > 0) {
      const typeResult = await this.executor.query(TYPE_NAMES_SQL, [[...oidSet]])
      for (const row of typeResult.rows) {
        const schema = String(row['schema'])
        const name = String(row['name'])
        typeNames.set(Number(row['oid']), `${schema}.${name}`)
      }
    }
    return parsed.map((entry) => ({
      schema: entry.schema,
      name: entry.name,
      returnsSet: entry.returnsSet,
      returnsRows: entry.returnsRows,
      volatility: entry.volatility,
      args: entry.args.map((arg, index) => ({
        name: arg.name,
        type: typeNames.get(arg.oid) ?? `oid:${arg.oid}`,
        hasDefault: index >= entry.args.length - entry.nDefaults,
        mode: arg.mode,
      })),
    }))
  }
}
