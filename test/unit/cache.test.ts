import { describe, expect, it, vi } from 'vitest'
import type { Executor, QueryResult } from '../../src/exec/executor.js'
import { SchemaCache } from '../../src/schema/cache.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('SchemaCache.refresh', () => {
  it('waits for in-flight loads and prevents them from repopulating the cache', async () => {
    const firstLoad = deferred<QueryResult>()
    const rows = [
      {
        constraint: 'todos_user_fkey',
        source_schema: 'public',
        source_table: 'todos',
        columns: ['user_id'],
        referenced_schema: 'public',
        referenced_table: 'users',
        referenced_columns: ['id'],
      },
    ]
    let calls = 0
    const executor = {
      query: () => {
        calls++
        return calls === 1
          ? firstLoad.promise
          : Promise.resolve({ rows: [], rowCount: 0 } satisfies QueryResult)
      },
    } as unknown as Executor
    const cache = new SchemaCache(executor)

    const pending = cache.getForeignKeys('public', 'todos')
    let refreshed = false
    const refreshing = cache.refresh().then(() => {
      refreshed = true
    })

    await Promise.resolve()
    expect(refreshed).toBe(false)

    firstLoad.resolve({ rows, rowCount: rows.length })
    await expect(pending).resolves.toMatchObject([
      { constraint: 'todos_user_fkey', columns: ['user_id'] },
    ])
    await refreshing
    expect(refreshed).toBe(true)

    await expect(cache.getForeignKeys('public', 'todos')).resolves.toEqual([])
    expect(calls).toBe(2)
  })

  it('qualifies catalog relations with pg_catalog', async () => {
    const query = vi.fn(async (_text: string) => ({ rows: [], rowCount: 0 }) as QueryResult)
    const cache = new SchemaCache({ query } as unknown as Executor)
    await cache.getTable('public', 'todos')
    await cache.getFunction('public', 'f')
    await cache.getForeignKeys('public', 'todos')
    for (const [text] of query.mock.calls) {
      expect(text).toContain('pg_catalog.')
    }
  })

  it('deduplicates concurrent loads for the same key', async () => {
    const firstLoad = deferred<QueryResult>()
    const query = vi.fn(() => firstLoad.promise)
    const cache = new SchemaCache({ query } as unknown as Executor)
    const a = cache.getForeignKeys('public', 'todos')
    const b = cache.getForeignKeys('public', 'todos')
    expect(query).toHaveBeenCalledTimes(1)
    firstLoad.resolve({ rows: [], rowCount: 0 })
    await Promise.all([a, b])
    await cache.getForeignKeys('public', 'todos')
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('expires entries after the configured TTL', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }) as QueryResult)
    const cache = new SchemaCache({ query } as unknown as Executor, { ttlMs: 0 })
    await cache.getForeignKeys('public', 'todos')
    await cache.getForeignKeys('public', 'todos')
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('evicts the least recently used entry at the size limit', async () => {
    const query = vi.fn(async (_text: string, values?: unknown[]) => {
      const table = values?.[1]
      return {
        rows: [{ constraint: `fk_${String(table)}`, columns: [], referenced_columns: [] }],
        rowCount: 1,
      } satisfies QueryResult
    })
    const cache = new SchemaCache({ query } as unknown as Executor, { maxSize: 1 })
    await cache.getForeignKeys('public', 'a')
    await cache.getForeignKeys('public', 'b')
    await cache.getForeignKeys('public', 'a')
    expect(query).toHaveBeenCalledTimes(3)
  })

  it('skips the primary-key lookup when the table does not exist', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }) as QueryResult)
    const cache = new SchemaCache({ query } as unknown as Executor)
    await expect(cache.getTable('public', 'missing')).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('returns undefined when the table disappears before the primary-key lookup', async () => {
    let call = 0
    const query = vi.fn(async (_text: string) => {
      call++
      if (call === 1) {
        return {
          rows: [
            {
              name: 'id',
              has_default: true,
              default_expr: null,
              generated: false,
              identity: true,
              nullable: false,
            },
          ],
          rowCount: 1,
        } satisfies QueryResult
      }
      throw Object.assign(new Error('relation "public.todos" does not exist'), { code: '42P01' })
    })
    const cache = new SchemaCache({ query } as unknown as Executor)
    await expect(cache.getTable('public', 'todos')).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('rethrows non-relation errors from the primary-key lookup', async () => {
    let call = 0
    const query = vi.fn(async (_text: string) => {
      call++
      if (call === 1) {
        return {
          rows: [
            {
              name: 'id',
              has_default: true,
              default_expr: null,
              generated: false,
              identity: true,
              nullable: false,
            },
          ],
          rowCount: 1,
        } satisfies QueryResult
      }
      throw Object.assign(new Error('syntax error'), { code: '42601' })
    })
    const cache = new SchemaCache({ query } as unknown as Executor)
    await expect(cache.getTable('public', 'todos')).rejects.toThrow('syntax error')
  })

  it('excludes OUT parameters from callable function arguments', async () => {
    const query = vi.fn(async (text: string) => {
      if (/FROM\s+pg_catalog\.pg_proc\b/.test(text)) {
        return {
          rows: [
            {
              name: 'f',
              returns_set: false,
              volatility: 'i',
              n_defaults: 0,
              arg_names: ['a', 'result'],
              arg_modes: ['i', 'o'],
              in_arg_types: [23],
              all_arg_types: [23, 23],
              return_typtype: 'b',
            },
          ],
          rowCount: 1,
        } satisfies QueryResult
      }
      return {
        rows: [{ schema: 'pg_catalog', oid: 23, name: 'integer' }],
        rowCount: 1,
      } satisfies QueryResult
    })
    const cache = new SchemaCache({ query } as unknown as Executor)
    const [fn] = await cache.getFunction('public', 'f')
    expect(fn?.args).toHaveLength(1)
    expect(fn?.args[0]).toMatchObject({ name: 'a', mode: 'in', type: 'pg_catalog.integer' })
  })
})
