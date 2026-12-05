import { describe, expect, it } from 'vitest'
import { parseRequest } from '../../src/parser/request.js'
import { parseFilters } from '../../src/parser/filter.js'
import { planWrite } from '../../src/planner/write.js'
import { planRpc } from '../../src/planner/rpc.js'
import { resolveFilterRelationships, resolveRelationships } from '../../src/planner/embed.js'
import { renderWhere } from '../../src/planner/where.js'
import { ParamBag } from '../../src/sql/builder.js'
import type { ForeignKeyInfo, FunctionInfo, SchemaCache, TableInfo } from '../../src/schema/cache.js'

const ctx = { schemas: ['public'], defaultSchema: 'public' }

function req(url: string, method = 'GET', body?: string, headers: Record<string, string> = {}) {
  return parseRequest({ url: `http://x/${url}`, method, headers, body }, ctx)
}

function fk(
  sourceTable: string,
  columns: string[],
  referencedTable: string,
  referencedColumns: string[],
  constraint?: string
): ForeignKeyInfo {
  return {
    constraint: constraint ?? `${sourceTable}_${referencedTable}_fkey`,
    sourceSchema: 'public',
    sourceTable,
    columns,
    referencedSchema: 'public',
    referencedTable,
    referencedColumns,
  }
}

function cacheWith(fksByTable: Record<string, ForeignKeyInfo[]> = {}, tables: TableInfo[] = []): SchemaCache {
  return {
    getForeignKeys: async (_schema: string, table: string) => fksByTable[table] ?? [],
    getTable: async (_schema: string, table: string) => tables.find((t) => t.name === table),
    getFunction: async () => [],
  } as unknown as SchemaCache
}

const todos: TableInfo = {
  schema: 'public',
  name: 'todos',
  columns: [
    { name: 'id', hasDefault: true, generated: false, identity: true, nullable: false, defaultExpr: null },
    { name: 'task', hasDefault: false, generated: false, identity: false, nullable: false, defaultExpr: null },
    { name: 'done', hasDefault: true, generated: false, identity: false, nullable: false, defaultExpr: "'false'" },
  ],
  primaryKey: ['id'],
}

describe('remainder planner fixes', () => {
  it('normal upsert keeps omitted columns on conflict and preserves one bind param', async () => {
    const request = req(
      'todos?on_conflict=id',
      'POST',
      JSON.stringify([
        { id: 1, task: 'a', done: true },
        { id: 2, task: 'b' }, // done omitted
      ]),
      { prefer: 'resolution=merge-duplicates' }
    )
    const plan = await planWrite(request, {
      allowUnfilteredMutations: false,
      schemaCache: cacheWith({}, [todos]),
    })
    expect(plan.values).toHaveLength(1)
    expect(plan.text).toContain('jsonb_array_elements($1::jsonb)')
    // omitted "done" should not overwrite existing row on conflict
    expect(plan.text).toContain('CASE WHEN EXISTS')
    expect(plan.text).toContain('i."r" ? E\'done\'')
    expect(plan.text).toContain('THEN excluded."done" ELSE "pgfl_src"."done" END')
  })

  it('mutation with only embedded relation filter is not rejected and compiles to EXISTS', async () => {
    const request = req(
      'users?select=id&posts.id=eq.1',
      'PATCH',
      JSON.stringify({ name: 'x' }),
      { prefer: 'return=representation' }
    )
    const cache = cacheWith(
      {
        users: [fk('posts', ['user_id'], 'users', ['id'])],
        posts: [],
      },
      [
        {
          schema: 'public',
          name: 'users',
          columns: [
            { name: 'id', hasDefault: true, generated: false, identity: true, nullable: false, defaultExpr: null },
            { name: 'name', hasDefault: false, generated: false, identity: false, nullable: true, defaultExpr: null },
          ],
          primaryKey: ['id'],
        },
      ]
    )
    await resolveRelationships(request, cache)
    await resolveFilterRelationships(request, cache)
    const plan = await planWrite(request, { allowUnfilteredMutations: false, schemaCache: cache })
    expect(plan.text).toContain('EXISTS')
    expect(plan.text).toContain('"posts"')
    expect(plan.text).toContain('"pgfl_f"')
  })

  it('rejects scalar RPC filters with a clear error', async () => {
    const overloads: FunctionInfo[] = [
      {
        schema: 'public',
        name: 'add_one',
        returnsSet: false,
        returnsRows: false,
        volatility: 'volatile',
        args: [{ name: 'a', type: 'integer', hasDefault: false, mode: 'in' }],
      },
    ]
    const cache = {
      getFunction: async () => overloads,
    } as unknown as SchemaCache
    const request = req('rpc/add_one?a=1&b=eq.2')
    await expect(planRpc(request, { maxRows: 1000, schemaCache: cache })).rejects.toMatchObject({
      code: 'PGRST100',
      message: expect.stringContaining('Filtering is not supported for scalar RPC results'),
    })
  })

  it('classifies GET RPC known arg names as args even when value looks like filter', async () => {
    const overloads: FunctionInfo[] = [
      {
        schema: 'public',
        name: 'search',
        returnsSet: true,
        returnsRows: true,
        volatility: 'stable',
        args: [{ name: 'status', type: 'text', hasDefault: false, mode: 'in' }],
      },
    ]
    const cache = { getFunction: async () => overloads } as unknown as SchemaCache
    // status value looks like a filter (eq.active) but status is a known arg name
    const request = req('rpc/search?status=eq.active')
    const plan = await planRpc(request, { maxRows: 1000, schemaCache: cache })
    expect(plan.text).toContain('"status" := $1')
    expect(plan.values).toContain('eq.active')
    // should not be rendered as a WHERE filter on result column
    expect(plan.text).not.toContain('WHERE "pgfl_src"."status"')
  })

  it('prefers exact constraint name over column/referenced-column hints', async () => {
    const request = req('users?select=id,posts!users_posts_fkey(id)')
    const cache = cacheWith({
      users: [
        fk('posts', ['users_posts_fkey'], 'users', ['id'], 'other_constraint'),
        fk('posts', ['user_id'], 'users', ['id'], 'users_posts_fkey'),
      ],
    })
    await resolveRelationships(request, cache)
    const embed = request.select.find((i) => i.kind === 'embed')
    const relationship = embed?.kind === 'embed' ? embed.relationship : undefined
    // `posts.user_id` references `users.id`; baseColumns are on the base table.
    expect(relationship?.baseColumns).toEqual(['id'])
    expect(relationship?.relationColumns).toEqual(['user_id'])
  })

  it('uses ANY(array) for IN filters to avoid parameter explosion', () => {
    const bag = new ParamBag()
    const { filters } = parseFilters(new URLSearchParams('id=in.(1,2,3)'))
    const sql = renderWhere(filters, bag, '"t"')
    expect(sql).toContain('= ANY($1)')
    expect(bag.values).toEqual([['1', '2', '3']])
  })
})
