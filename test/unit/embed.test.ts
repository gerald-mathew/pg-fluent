import { describe, expect, it } from 'vitest'
import { parseRequest } from '../../src/parser/request.js'
import {
  buildLevelProjection,
  resolveFilterRelationships,
  resolveRelationships,
} from '../../src/planner/embed.js'
import { planRead } from '../../src/planner/read.js'
import { planWrite } from '../../src/planner/write.js'
import type { ForeignKeyInfo, SchemaCache, TableInfo } from '../../src/schema/cache.js'
import { ParamBag } from '../../src/sql/builder.js'

const ctx = { schemas: ['public'], defaultSchema: 'public' }

function req(url: string, method = 'GET', body?: string, headers: Record<string, string> = {}) {
  return parseRequest({ url: `http://x/${url}`, method, headers, body }, ctx)
}

function fk(
  sourceTable: string,
  columns: string[],
  referencedTable: string,
  referencedColumns: string[]
): ForeignKeyInfo {
  return {
    constraint: `${sourceTable}_${referencedTable}_fkey`,
    sourceSchema: 'public',
    sourceTable,
    columns,
    referencedSchema: 'public',
    referencedTable,
    referencedColumns,
  }
}

function cacheWith(fksByTable: Record<string, ForeignKeyInfo[]>, tables?: TableInfo[]): SchemaCache {
  return {
    getForeignKeys: async (_schema: string, table: string) => fksByTable[table] ?? [],
    getTable: async () => tables?.[0],
  } as unknown as SchemaCache
}

const tableInfo: TableInfo = {
  schema: 'public',
  name: 'todos',
  columns: [
    { name: 'id', hasDefault: true, generated: false, identity: true, nullable: false, defaultExpr: null },
    { name: 'task', hasDefault: false, generated: false, identity: false, nullable: false, defaultExpr: null },
    { name: 'done', hasDefault: true, generated: false, identity: false, nullable: false, defaultExpr: 'now()' },
  ],
  primaryKey: ['id'],
}

describe('embed relationship resolution', () => {
  it('joins every column of a composite junction foreign key', async () => {
    const request = req('actors?select=id,films(title)')
    const cache = cacheWith({
      actors: [fk('actors', ['tenant', 'actor_id'], 'roles', ['r_tenant', 'r_actor'])],
      roles: [fk('roles', ['f_tenant', 'film_id'], 'films', ['f_tenant_ref', 'id'])],
    })
    await resolveRelationships(request, cache)
    const parts = buildLevelProjection(request.select, '"pgfl_base"', {
      req: request,
      bag: new ParamBag(),
      maxRows: 1000,
      counter: { n: 0 },
      path: [],
    })
    const sql = parts.join(' ')
    expect(sql).toContain('"pgfl_e1"."f_tenant_ref" = "pgfl_j2"."f_tenant"')
    expect(sql).toContain('"pgfl_e1"."id" = "pgfl_j2"."film_id"')
    expect(sql).toContain('"pgfl_base"."tenant" = "pgfl_j2"."r_tenant"')
    expect(sql).toContain('"pgfl_base"."actor_id" = "pgfl_j2"."r_actor"')
  })

  it('resolves self-referential embeds by cardinality hint', async () => {
    const cache = cacheWith({
      employees: [fk('employees', ['supervisor_id'], 'employees', ['id'])],
    })
    const children = req('employees?select=id,children:employees(name)')
    await resolveRelationships(children, cache)
    const childrenEmbed = children.select.find((i) => i.kind === 'embed')
    expect(childrenEmbed?.kind === 'embed' && childrenEmbed.relationship?.kind).toBe('to-many')

    const o2m = req('employees?select=id,children:employees!o2m(name)')
    await resolveRelationships(o2m, cache)
    const o2mEmbed = o2m.select.find((i) => i.kind === 'embed')
    expect(o2mEmbed?.kind === 'embed' && o2mEmbed.relationship?.kind).toBe('to-many')

    const parent = req('employees?select=id,parent:employees!m2o(name)')
    await resolveRelationships(parent, cache)
    const parentEmbed = parent.select.find((i) => i.kind === 'embed')
    expect(parentEmbed?.kind === 'embed' && parentEmbed.relationship?.kind).toBe('to-one')
  })

  it('uses one LATERAL join for a spread with multiple columns', () => {
    const request = req('posts?select=id,...users(name,email)')
    const embed = request.select.find((i) => i.kind === 'embed')
    if (!embed || embed.kind !== 'embed') throw new Error('expected an embed')
    embed.relationship = {
      kind: 'to-one',
      table: { schema: 'public', name: 'users' },
      baseColumns: ['user_id'],
      relationColumns: ['id'],
    }
    const plan = planRead(request, { maxRows: 1000 })
    expect(plan.text.match(/LEFT JOIN LATERAL/g)).toHaveLength(1)
    expect(plan.text).toContain('"pgfl_s1"."name" AS "name"')
    expect(plan.text).toContain('"pgfl_s1"."email" AS "email"')
    expect(plan.text).toContain('LIMIT 1) AS "pgfl_s1" ON TRUE')
  })

  it('propagates nested !inner conditions into parent EXISTS clauses', async () => {
    const request = req('users?select=id,posts!inner(title,comments!inner(body))')
    const cache = cacheWith({
      users: [fk('posts', ['user_id'], 'users', ['id'])],
      posts: [fk('comments', ['post_id'], 'posts', ['id'])],
    })
    await resolveRelationships(request, cache)
    const plan = planRead(request, { maxRows: 1000 })
    expect(plan.text).toMatch(/EXISTS \(SELECT 1 FROM "public"\."posts" AS "[^"]+"[\s\S]*EXISTS \(SELECT 1 FROM "public"\."comments"/)
  })

  it('renders filters reaching through multiple embedded relations', async () => {
    const request = req('users?select=name,posts(title,comments(body))&or=(posts.comments.body.eq.hello)')
    const cache = cacheWith({
      users: [fk('posts', ['user_id'], 'users', ['id'])],
      posts: [fk('comments', ['post_id'], 'posts', ['id'])],
    })
    await resolveRelationships(request, cache)
    await resolveFilterRelationships(request, cache)
    const plan = planRead(request, { maxRows: 1000 })
    expect(plan.text).toContain('FROM "public"."comments" AS "pgfl_f2"')
    expect(plan.text).toContain('"pgfl_f1"."id" = "pgfl_f2"."post_id"')
    expect(plan.text).toContain('"pgfl_f2"."body" = $1')
    expect(plan.values).toEqual(['hello'])
  })

  it('resolves nested relations inside an embed-level logical filter', async () => {
    const request = req(
      'users?select=id,posts(title,comments(body))&posts.or=(comments.body.eq.hello,title.eq.x)'
    )
    const cache = cacheWith({
      users: [fk('posts', ['user_id'], 'users', ['id'])],
      posts: [fk('comments', ['post_id'], 'posts', ['id'])],
    })
    await resolveRelationships(request, cache)
    await resolveFilterRelationships(request, cache)
    const plan = planRead(request, { maxRows: 1000 })

    // `comments` is relative to the embedded `posts` table, so the EXISTS must
    // join back to the posts embed alias, not the base table.
    expect(plan.text).toContain('FROM "public"."comments" AS "pgfl_f"')
    expect(plan.text).toContain('"pgfl_e1"."id" = "pgfl_f"."post_id"')
    expect(plan.text).toContain('"pgfl_f"."body" = $1')
    expect(plan.text).toContain('"pgfl_e1"."title" = $2')
    expect(plan.values).toEqual(['hello', 'x'])
  })

  it('rejects non-count star aggregates inside embeds', () => {
    const request = req('users?select=id,posts(sum(*))')
    const embed = request.select.find((i) => i.kind === 'embed')
    if (!embed || embed.kind !== 'embed') throw new Error('expected an embed')
    embed.relationship = {
      kind: 'to-many',
      table: { schema: 'public', name: 'posts' },
      baseColumns: ['id'],
      relationColumns: ['user_id'],
    }
    expect(() => planRead(request, { maxRows: 1000 })).toThrowError(/Aggregate sum\(\*\) requires a column/)
  })
})

describe('write planner edge cases', () => {
  it('rejects PATCH bodies with extra array elements', async () => {
    const request = req('todos?id=eq.1', 'PATCH', JSON.stringify([{ task: 'a' }, { task: 'b' }]))
    await expect(
      planWrite(request, { allowUnfilteredMutations: false, schemaCache: cacheWith({}, [tableInfo]) })
    ).rejects.toMatchObject({ code: 'PGRST102' })
  })

  it('binds a large insert with missing=default as one parameter', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      task: `t${i}`,
      ...(i === 0 ? { done: true } : {}),
    }))
    const request = req('todos', 'POST', JSON.stringify(rows), { prefer: 'missing=default' })
    const plan = await planWrite(request, {
      allowUnfilteredMutations: false,
      schemaCache: cacheWith({}, [tableInfo]),
    })
    expect(plan.values).toHaveLength(1)
    expect(JSON.parse(String(plan.values[0]))).toHaveLength(100)
    expect(plan.text).toContain('jsonb_array_elements($1::jsonb)')
    expect(plan.text).toContain('(now())')
  })
})

describe('GROUP BY with star and aggregates', () => {
  it('groups by every table column', () => {
    const request = req('todos?select=*,count()')
    const plan = planRead(request, { maxRows: 1000, tableColumns: ['id', 'task', 'done'] })
    expect(plan.text).toContain(
      'GROUP BY "pgfl_base"."id", "pgfl_base"."task", "pgfl_base"."done"'
    )
  })
})
