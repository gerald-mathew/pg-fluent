import pg from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient } from '../../src/client.js'
import { PgClientExecutor, PgExecutor } from '../../src/exec/executor.js'
import { runUnsafe } from '../../src/raw/index.js'

function stubPool(): pg.Pool {
  const pool = new pg.Pool()
  vi.spyOn(pool as any, 'query').mockImplementation(async (...args: any[]) => {
    const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: unknown })?.text ?? '')
    if (sql.includes('pg_catalog')) return { rows: [], rowCount: 0 }
    return { rows: [{ id: 1 }], rowCount: 1 }
  })
  vi.spyOn(pool as any, 'end').mockResolvedValue(undefined)
  return pool
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('client use-after-close', () => {
  it('returns PGFLUENT_CLOSED from PostgREST queries after close', async () => {
    const db = createClient({ pool: stubPool() })
    await db.close()
    await expect(db.from('pf_todos').select('id')).resolves.toMatchObject({
      data: null,
      error: { code: 'PGFLUENT_CLOSED' },
    })
  })

  it('keeps parameterless unsafe SQL working through the client opt-in', async () => {
    const db = createClient({ pool: stubPool() })
    await expect(db.unsafe('select 1')).resolves.toMatchObject({
      error: null,
      data: [{ id: 1 }],
    })
    await db.close()
  })

  it('does not enable parameterless raw SQL globally after db.unsafe()', async () => {
    const db = createClient({ pool: stubPool() })
    await db.unsafe('select 1')
    expect(() => runUnsafe(new PgExecutor(stubPool()), 'select 1')).toThrow(
      /no bound parameters/
    )
    await db.close()
  })

  it('returns classified errors from sql/unsafe after close', async () => {
    const db = createClient({ pool: stubPool() })
    await db.close()
    const sqlResult = await db.sql<{ id: number }>`select 1`
    const unsafeResult = await db.unsafe<{ id: number }>('select 1')
    expect(sqlResult.error?.code).toBe('PGFLUENT_CLOSED')
    expect(unsafeResult.error?.code).toBe('PGFLUENT_CLOSED')
    expect(sqlResult.data).toBeNull()
    expect(unsafeResult.data).toBeNull()
  })

  it('rejects transaction, notify, listen, copy and schema refresh after close', async () => {
    const db = createClient({ pool: stubPool() })
    await db.close()
    await expect(async () => {
      await db.transaction(async () => 1)
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect(async () => {
      await db.savepoint(async () => 1)
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect(async () => {
      await db.notify('chan', 'payload')
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect(async () => {
      await db.listen('chan', () => {})
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect(async () => {
      await db.unlisten('chan')
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect(async () => {
      await db.unlistenAll()
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect(async () => {
      await db.copyFrom('pf_todos', [{ id: 1 }])
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect(async () => {
      await db.refreshSchema()
    }).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
  })

  it('invalidates derived primary clients when the parent closes, while view close is a no-op', async () => {
    const db = createClient({ pool: stubPool() })
    const primary = db.primary()
    await primary.close()
    await expect(db.from('pf_todos').select('id')).resolves.toMatchObject({ error: null })
    await db.close()
    await expect(primary.from('pf_todos').select('id')).resolves.toMatchObject({
      data: null,
      error: { code: 'PGFLUENT_CLOSED' },
    })
    await expect(primary.unsafe('select 1')).resolves.toMatchObject({
      error: { code: 'PGFLUENT_CLOSED' },
    })
  })
})

describe('executor rollback safety', () => {
  it('destroys the pooled client when rollback fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const release = vi.fn()
    const client = {
      query: vi.fn(async (text: string) => {
        if (text === 'ROLLBACK') throw new Error('connection lost')
        return { rows: [], rowCount: 0 }
      }),
      release,
    } as unknown as pg.PoolClient
    const executor = new PgClientExecutor(client)
    await expect(
      executor.transaction(async () => {
        throw new Error('original failure')
      })
    ).rejects.toMatchObject({
      code: 'PGFLUENT_INTERNAL',
      details: expect.stringContaining('connection lost'),
    })
    expect(release).toHaveBeenCalledTimes(1)
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error)
  })

  it('does not double-release a client when a pooled transaction rollback fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const release = vi.fn()
    const client = {
      query: vi.fn(async (text: string) => {
        if (text === 'ROLLBACK') throw new Error('connection lost')
        return { rows: [], rowCount: 0 }
      }),
      release,
    } as unknown as pg.PoolClient
    const pool = {
      connect: vi.fn(async () => client),
    } as unknown as pg.Pool
    await expect(
      new PgExecutor(pool).transaction(async () => {
        throw new Error('original failure')
      })
    ).rejects.toMatchObject({ code: 'PGFLUENT_INTERNAL' })
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('does not retry a rollback after a nested savepoint rollback destroyed the connection', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const queries: string[] = []
    const release = vi.fn()
    const query = vi.fn(async (text: string) => {
      queries.push(text)
      if (text.startsWith('ROLLBACK TO SAVEPOINT')) throw new Error('connection lost')
      return { rows: [], rowCount: 0 }
    })
    const client = { query, release } as unknown as pg.PoolClient
    const executor = new PgClientExecutor(client)

    await expect(
      executor.transaction(async (tx) => {
        await tx.transaction(async () => {
          throw new Error('inner failure')
        })
      })
    ).rejects.toMatchObject({ code: 'PGFLUENT_INTERNAL' })

    expect(queries.filter((text) => text === 'ROLLBACK')).toHaveLength(0)
    expect(release).toHaveBeenCalledTimes(1)
  })
})

describe('executor abort handling', () => {
  it('releases the connection when aborted while waiting for one', async () => {
    let resolveConnect!: (client: pg.PoolClient) => void
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const release = vi.fn()
    const client = { query, release } as unknown as pg.PoolClient
    const pool = {
      connect: vi.fn(
        () =>
          new Promise<pg.PoolClient>((resolve) => {
            resolveConnect = resolve
          })
      ),
    } as unknown as pg.Pool
    const executor = new PgExecutor(pool)
    const controller = new AbortController()

    const pending = executor.queryWithSignal!('select 1', [], controller.signal)
    controller.abort()
    resolveConnect(client)

    await expect(pending).rejects.toMatchObject({ code: 'PGFLUENT_ABORTED' })
    expect(query).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error)
  })
})
