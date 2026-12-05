import { describe, expect, it, vi } from 'vitest'
import { createFetchAdapter } from '../../src/adapter/fetch.js'
import type { Executor, QueryResult, RouteContext, TransactionOptions } from '../../src/exec/executor.js'

const ctx = { schemas: ['public'], defaultSchema: 'public' }

function adapter(fail: (text: string) => Error | undefined) {
  const calls: string[] = []
  const executor: Executor = {
    async query(text: string, _values?: unknown[], _ctx?: RouteContext): Promise<QueryResult> {
      calls.push(text)
      const error = fail(text)
      if (error) throw error
      return { rows: [{ __pgfl_body: '[]', __pgfl_returned: 0 }], rowCount: 1 }
    },
    async transaction<T>(
      fn: (tx: Executor) => Promise<T>,
      _options?: TransactionOptions
    ): Promise<T> {
      return fn(executor)
    },
  }
  return {
    fetch: createFetchAdapter({
      executor,
      schemas: ctx.schemas,
      defaultSchema: ctx.defaultSchema,
      maxRows: 1000,
      allowUnfilteredMutations: false,
    }),
    calls,
  }
}

function timeoutError(): Error {
  return Object.assign(new Error('canceling statement due to statement timeout'), {
    code: '57014',
  })
}

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>
}

describe('count failures', () => {
  it('returns an error when the planner estimate statement fails', async () => {
    const { fetch, calls } = adapter((text) =>
      text.startsWith('EXPLAIN') ? timeoutError() : undefined
    )

    const res = await fetch('http://pg-fluent.local/todos?select=id', {
      method: 'GET',
      headers: { Prefer: 'count=planned' },
    })

    expect(calls.some((text) => text.startsWith('EXPLAIN'))).toBe(true)
    expect(res.status).toBe(504)
    expect(await body(res)).toMatchObject({
      code: '57014',
      message: 'canceling statement due to statement timeout',
    })
  })

  it('returns an error when the exact count statement fails', async () => {
    const { fetch, calls } = adapter((text) =>
      text.includes('count(*)') ? timeoutError() : undefined
    )

    const res = await fetch('http://pg-fluent.local/todos?select=id', {
      method: 'GET',
      headers: { Prefer: 'count=estimated' },
    })

    expect(calls.some((text) => text.includes('count(*)'))).toBe(true)
    expect(res.status).toBe(504)
    expect(await body(res)).toMatchObject({
      code: '57014',
      message: 'canceling statement due to statement timeout',
    })
  })
})

function catalogAwareAdapter(
  run: (text: string, values: unknown[]) => QueryResult
): {
  fetch: typeof fetch
  calls: Array<{ text: string; values: unknown[] }>
  signals: Array<AbortSignal | undefined>
} {
  const calls: Array<{ text: string; values: unknown[] }> = []
  const signals: Array<AbortSignal | undefined> = []
  const runQuery = async (text: string, values: unknown[] = []): Promise<QueryResult> => {
    // Planning may consult the schema cache; return an empty catalog so the
    // planner does not need a real database.
    if (text.includes('pg_catalog')) return { rows: [], rowCount: 0 }
    calls.push({ text, values: [...values] })
    return run(text, [...values])
  }
  const executor: Executor = {
    query: runQuery,
    async queryWithSignal(text, values, signal) {
      signals.push(signal)
      return runQuery(text, values ?? [])
    },
    async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
      return fn(executor)
    },
  }
  return {
    fetch: createFetchAdapter({
      executor,
      schemas: ctx.schemas,
      defaultSchema: ctx.defaultSchema,
      maxRows: 1000,
      allowUnfilteredMutations: false,
    }),
    calls,
    signals,
  }
}

describe('streaming timeout and abort handling', () => {
  function streamingAdapter(
    rows: (signal: AbortSignal | undefined) => AsyncGenerator<Record<string, unknown>>
  ): { fetch: typeof fetch; signals: Array<AbortSignal | undefined> } {
    const signals: Array<AbortSignal | undefined> = []
    const executor: Executor = {
      async query(text) {
        if (text.includes('pg_catalog')) return { rows: [], rowCount: 0 }
        return { rows: [], rowCount: 0 }
      },
      async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
        return fn(executor)
      },
      async *stream(_text, _values, _ctx, signal) {
        signals.push(signal)
        yield* rows(signal)
      },
    }
    return {
      fetch: createFetchAdapter({
        executor,
        schemas: ctx.schemas,
        defaultSchema: ctx.defaultSchema,
        maxRows: 1000,
        allowUnfilteredMutations: false,
      }),
      signals,
    }
  }

  it('passes the request signal through unchanged without a timeout', async () => {
    const { fetch, signals } = streamingAdapter(async function* () {
      yield { __pgfl_row: '{"id":1}' }
    })
    const controller = new AbortController()

    const res = await fetch('http://pg-fluent.local/todos?select=id', {
      headers: { 'x-pgfluent-stream': '1' },
      signal: controller.signal,
    })

    expect(await res.text()).toBe('{"id":1}\n')
    expect(signals[0]).toBe(controller.signal)
  })

  it('aborts a stream when the request timeout elapses', async () => {
    let started!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve
    })
    const { fetch, signals } = streamingAdapter(async function* (signal) {
      started()
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) return reject(new Error('aborted'))
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      yield { __pgfl_row: '{"id":1}' }
    })

    const res = await fetch('http://pg-fluent.local/todos?select=id', {
      headers: { 'x-pgfluent-stream': '1', 'x-pgfluent-timeout-ms': '20' },
    })
    await startedPromise

    const err = (await res.text().catch((error: unknown) => error)) as { code?: string }
    expect(err.code).toBe('PGFLUENT_TIMEOUT')
    expect(signals[0]?.aborted).toBe(true)
  })

  it('forwards the request abort through the timeout controller', async () => {
    const { fetch, signals } = streamingAdapter(async function* (signal) {
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) return reject(new Error('aborted'))
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      yield { __pgfl_row: '{"id":1}' }
    })
    const controller = new AbortController()

    const res = await fetch('http://pg-fluent.local/todos?select=id', {
      headers: { 'x-pgfluent-stream': '1', 'x-pgfluent-timeout-ms': '60000' },
      signal: controller.signal,
    })
    controller.abort()

    await expect(res.text()).rejects.toThrow('aborted')
    expect(signals[0]).not.toBe(controller.signal)
    expect(signals[0]?.aborted).toBe(true)
  })
})

describe('plan-only related ordering', () => {
  it('resolves related order relationships before planning', async () => {
    const executor: Executor = {
      async query(text, values = []) {
        if (text.includes('pg_catalog.pg_constraint') && values[1] === 'pf_posts') {
          return {
            rows: [
              {
                constraint: 'pf_posts_user_id_fkey',
                source_schema: 'public',
                source_table: 'pf_posts',
                referenced_schema: 'public',
                referenced_table: 'pf_users',
                columns: ['user_id'],
                referenced_columns: ['id'],
              },
            ],
            rowCount: 1,
          }
        }
        if (text.includes('pg_catalog')) return { rows: [], rowCount: 0 }
        return { rows: [{ __pgfl_body: '[]', __pgfl_returned: 0 }], rowCount: 1 }
      },
      async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
        return fn(executor)
      },
    }
    const fetch = createFetchAdapter({
      executor,
      schemas: ctx.schemas,
      defaultSchema: ctx.defaultSchema,
      maxRows: 1000,
      allowUnfilteredMutations: false,
    })

    const res = await fetch(
      'http://pg-fluent.local/pf_posts?select=id,title&order=pf_users(name)',
      { method: 'GET', headers: { 'x-pgfluent-plan': 'sql' } }
    )

    expect(res.status).toBe(200)
    const payload = await body(res)
    expect(String(payload.text)).toContain('LEFT JOIN "public"."pf_users"')
    expect(String(payload.text)).toContain('ORDER BY')
  })
})

describe('mutation timeout and abort handling', () => {
  it.each(['tx=rollback', 'max-affected=10'])(
    'applies timeout and signal on the %s path',
    async (prefer) => {
      const controller = new AbortController()
      const { fetch, calls, signals } = catalogAwareAdapter(() => ({
        rows: [{ __pgfl_body: '[]', __pgfl_returned: 1 }],
        rowCount: 1,
      }))

      const res = await fetch('http://pg-fluent.local/todos?id=eq.1', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Prefer: prefer,
          'x-pgfluent-timeout-ms': '1500',
        },
        body: JSON.stringify({ task: 'x' }),
        signal: controller.signal,
      })

      expect(res.status).toBe(204)
      expect(signals[0]).toBe(controller.signal)
      expect(calls.some((call) => call.text === 'SET LOCAL statement_timeout = 1500')).toBe(true)
      expect(calls.some((call) => call.text.includes('UPDATE'))).toBe(true)
    }
  )
})

describe('EXPLAIN timeout and abort handling', () => {
  it('applies timeout and signal to a non-analyze plan', async () => {
    const controller = new AbortController()
    const { fetch, calls, signals } = catalogAwareAdapter(() => ({
      rows: [{ 'QUERY PLAN': 'Seq Scan on pf_todos' }],
      rowCount: 1,
    }))

    const res = await fetch('http://pg-fluent.local/todos?select=id', {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.pgrst.plan+text',
        'x-pgfluent-timeout-ms': '900',
      },
      signal: controller.signal,
    })

    expect(res.status).toBe(200)
    expect(signals[0]).toBe(controller.signal)
    expect(calls.some((call) => call.text === 'SET LOCAL statement_timeout = 900')).toBe(true)
    expect(calls.some((call) => call.text.startsWith('EXPLAIN'))).toBe(true)
  })

  it('applies timeout and signal to EXPLAIN ANALYZE of a mutation', async () => {
    const controller = new AbortController()
    const { fetch, calls, signals } = catalogAwareAdapter(() => ({
      rows: [{ 'QUERY PLAN': [{ Plan: { 'Node Type': 'Delete' } }] }],
      rowCount: 1,
    }))

    const res = await fetch('http://pg-fluent.local/todos?id=eq.1', {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.pgrst.plan+json; options=analyze',
        'x-pgfluent-timeout-ms': '1200',
      },
      signal: controller.signal,
    })

    expect(res.status).toBe(200)
    expect(signals[0]).toBe(controller.signal)
    expect(calls.some((call) => call.text === 'SET LOCAL statement_timeout = 1200')).toBe(true)
    expect(calls.some((call) => call.text.startsWith('EXPLAIN'))).toBe(true)
  })
})

describe('debug logging', () => {
  it('does not dump bound values', async () => {
    const previous = process.env['PGFLUENT_DEBUG']
    process.env['PGFLUENT_DEBUG'] = '1'
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { fetch } = catalogAwareAdapter(() => ({ rows: [], rowCount: 1 }))
      await fetch('http://pg-fluent.local/todos?id=eq.secret', { method: 'DELETE' })

      const output = write.mock.calls.map((call) => String(call[0])).join('')
      expect(output).toContain('[pg-fluent]')
      expect(output).not.toContain('values=')
      expect(output).not.toContain('secret')
    } finally {
      write.mockRestore()
      if (previous === undefined) delete process.env['PGFLUENT_DEBUG']
      else process.env['PGFLUENT_DEBUG'] = previous
    }
  })
})
