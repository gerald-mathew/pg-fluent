import { afterEach, describe, expect, it } from 'vitest'
import type { Executor } from '../../src/exec/executor.js'
import { parseFilters, parseKeyPath } from '../../src/parser/filter.js'
import { parseOrder } from '../../src/parser/order.js'
import { parseRequest } from '../../src/parser/request.js'
import { parseSelect } from '../../src/parser/select.js'
import { runUnsafe, setAllowUnsafeSql } from '../../src/raw/index.js'
import { ParamBag, renderColumn } from '../../src/sql/builder.js'

const ctx = { schemas: ['public', 'billing'], defaultSchema: 'public' }

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

function req(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  parseCtx = ctx
) {
  return parseRequest(
    {
      url: `http://pg-fluent.local/${url}`,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
    },
    parseCtx
  )
}

describe('JSON path key escaping', () => {
  it('parses escaped -> and ->> keys in filters', () => {
    const { filters } = parseFilters(
      new URLSearchParams('meta->a\\->b=eq.1&data->>c\\->>d=eq.2')
    )
    expect(filters[0]).toMatchObject({
      column: { base: 'meta', steps: [{ op: '->', key: 'a->b' }] },
    })
    expect(filters[1]).toMatchObject({
      column: { base: 'data', steps: [{ op: '->>', key: 'c->>d' }] },
    })
  })

  it('parses escaped and quoted keys in select', () => {
    const items = parseSelect('meta->a\\->b, doc->>c\\->>d, cfg->"a->b"')
    expect(items[0]).toMatchObject({
      path: { base: 'meta', steps: [{ op: '->', key: 'a->b' }] },
    })
    expect(items[1]).toMatchObject({
      path: { base: 'doc', steps: [{ op: '->>', key: 'c->>d' }] },
    })
    expect(items[2]).toMatchObject({
      path: { base: 'cfg', steps: [{ op: '->', key: 'a->b' }] },
    })
  })

  it('decodes backslashes deterministically', () => {
    // `\\` = literal backslash, then an unescaped `->` operator.
    expect(parseKeyPath('meta->a\\\\->b').path).toEqual({
      base: 'meta',
      steps: [
        { op: '->', key: 'a\\' },
        { op: '->', key: 'b' },
      ],
    })
    expect(parseKeyPath('meta->\\->>').path).toEqual({
      base: 'meta',
      steps: [{ op: '->', key: '->>' }],
    })
  })

  it('passes the literal key to the SQL builder unchanged', () => {
    const bag = new ParamBag()
    const sql = renderColumn('"b"', 'meta', [{ op: '->>', key: 'a->b' }], bag)
    expect(sql).toBe('to_jsonb("b"."meta")->>($1::text)')
    expect(bag.values).toEqual(['a->b'])
  })

  it('treats double-quoted columns containing -> as plain columns', () => {
    expect(parseKeyPath('"a->b"')).toEqual({ relation: [], path: { base: 'a->b', steps: [] } })
    expect(parseKeyPath('posts."a->b"')).toEqual({
      relation: ['posts'],
      path: { base: 'a->b', steps: [] },
    })
    const { filters } = parseFilters(new URLSearchParams('"a->b"=eq.1'))
    expect(filters[0]).toMatchObject({ column: { base: 'a->b', steps: [] }, operator: 'eq' })
  })
})

describe('related-table ordering', () => {
  it('splits unquoted dotted relation tokens into segments', () => {
    expect(parseOrder('public.posts(name).desc')[0]?.relation).toEqual(['public', 'posts'])
    expect(parseOrder('public.posts.comments(name).asc')[0]?.relation).toEqual([
      'public',
      'posts',
      'comments',
    ])
  })

  it('keeps quoted identifiers intact', () => {
    expect(parseOrder('"public.posts"(name).asc')[0]?.relation).toEqual(['"public.posts"'])
    expect(parseOrder('public."Odd Name"(name).asc')[0]?.relation).toEqual([
      'public',
      '"Odd Name"',
    ])
  })
})

describe('logical filter context', () => {
  it('retains the relation on nested logical groups and their children', () => {
    const { filters } = parseFilters(new URLSearchParams('or=(posts.and(a.eq.1,b.eq.2),id.gt.3)'))
    expect(filters[0]).toMatchObject({ kind: 'or' })
    const or = filters[0] as { nodes: Array<{ kind?: string; relation?: string[]; nodes?: unknown[] }> }
    expect(or.nodes[0]).toMatchObject({ kind: 'and', relation: ['posts'] })
    const group = or.nodes[0] as { nodes: Array<{ relation?: string[] }> }
    expect(group.nodes.map((n) => n.relation)).toEqual([['posts'], ['posts']])
    expect(or.nodes[1]).toMatchObject({ kind: 'condition', relation: undefined })
  })

  it('routes embedded or/and params as logical params', () => {
    const url =
      'todos?select=id,posts(id)&posts.or=(title.eq.x,title.eq.y)&posts.and=(id.gt.1,id.lt.9)'
    const parsed = req(url)
    expect(parsed.filters).toEqual([])
    expect(parsed.embedded).toMatchObject([
      { path: ['posts'], kind: 'or', key: 'or' },
      { path: ['posts'], kind: 'and', key: 'and' },
    ])
  })

  it('handles reserved keys deterministically', () => {
    expect(parseFilters(new URLSearchParams('select=id,name&limit=5')).filters).toEqual([])
    expect(errorCode(() => parseFilters(new URLSearchParams('select=EQ.1')))).toBe(
      'PGFLUENT_INVALID_QUERY'
    )
    expect(errorCode(() => parseFilters(new URLSearchParams('on_conflict=not.eq.1')))).toBe(
      'PGFLUENT_INVALID_QUERY'
    )
    expect(parseFilters(new URLSearchParams('id=EQ.1')).filters[0]).toMatchObject({
      operator: 'eq',
      value: '1',
    })
  })
})

describe('request hardening', () => {
  it('honours every order param', () => {
    const parsed = req('todos?order=id.desc&order=name.asc')
    expect(parsed.order).toHaveLength(2)
    expect(parsed.order[0]).toMatchObject({ column: { base: 'id' }, ascending: false })
    expect(parsed.order[1]).toMatchObject({ column: { base: 'name' }, ascending: true })
  })

  it('rejects invalid resource names', () => {
    expect(errorCode(() => req('bad-name'))).toBe('PGRST100')
    expect(errorCode(() => req('rpc/bad.name'))).toBe('PGRST100')
    expect(errorCode(() => req('1bad'))).toBe('PGRST100')
    expect(req('valid_name').resource).toEqual({ kind: 'table', name: 'valid_name' })
  })

  it('matches exposed schemas case-insensitively', () => {
    const mixed = { schemas: ['Public', 'Billing'], defaultSchema: 'Billing' }
    const parsed = parseRequest(
      { url: 'http://pg-fluent.local/todos', method: 'GET', headers: { 'accept-profile': 'PUBLIC' } },
      mixed
    )
    expect(parsed.schema).toBe('PUBLIC')
    expect(
      errorCode(() =>
        parseRequest(
          { url: 'http://pg-fluent.local/todos', method: 'GET', headers: { 'accept-profile': 'nope' } },
          mixed
        )
      )
    ).toBe('PGRST106')
  })

  it('caps the timeout header at one hour', () => {
    expect(req('todos', { headers: { 'x-pgfluent-timeout-ms': '5000' } }).timeoutMs).toBe(5000)
    expect(req('todos', { headers: { 'x-pgfluent-timeout-ms': '999999999' } }).timeoutMs).toBe(
      3600000
    )
    expect(errorCode(() => req('todos', { headers: { 'x-pgfluent-timeout-ms': '0' } }))).toBe(
      'PGRST100'
    )
  })

  it('parses quoted CSV on_conflict column names', () => {
    expect(req('todos?on_conflict="id,name",done').onConflict).toEqual(['id,name', 'done'])
  })

  it('rejects explicitly unsupported body content types but keeps the JSON default', () => {
    expect(
      errorCode(() =>
        req('todos', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
      )
    ).toBe('PGRST100')
    expect(req('todos', { method: 'POST', body: '{"task":"x"}' }).body).toEqual({ task: 'x' })
  })
})

describe('parameter and raw-SQL guards', () => {
  it('caps ParamBag at 65535 bind parameters', () => {
    const bag = new ParamBag()
    for (let i = 0; i < 65535; i++) bag.add(i)
    expect(bag.values).toHaveLength(65535)
    expect(() => bag.add('too many')).toThrow(/parameter limit exceeded/i)
    expect(bag.values).toHaveLength(65535)
  })

  const calls: Array<{ text: string; values: unknown[] }> = []
  const executor = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values })
      return { rows: [{ n: 7 }], rowCount: 1 }
    },
    transaction: async <T>(fn: (tx: Executor) => Promise<T>) => fn(executor),
  } as unknown as Executor

  afterEach(() => {
    setAllowUnsafeSql(false)
    calls.length = 0
  })

  it('requires opt-in for parameterless raw SQL text', async () => {
    expect(() => runUnsafe(executor, 'select 1')).toThrow(/setAllowUnsafeSql\(true\)/)
    expect(calls).toHaveLength(0)
    setAllowUnsafeSql(true)
    const result = await runUnsafe(executor, 'select 1')
    expect(result.error).toBeNull()
    expect(calls[0]).toEqual({ text: 'select 1', values: [] })
  })

  it('allows programmatic bound-parameter use without opt-in', async () => {
    const result = await runUnsafe(executor, 'select $1::int as n', [7])
    expect(result.data).toEqual([{ n: 7 }])
    expect(calls[0]).toEqual({ text: 'select $1::int as n', values: [7] })
  })
})
