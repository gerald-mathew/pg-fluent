import { describe, expect, it } from 'vitest'
import { RoutingExecutor } from '../../src/connections/router.js'
import type { Executor, QueryResult, RouteContext, TransactionOptions } from '../../src/exec/executor.js'

const RESULT: QueryResult = { rows: [{ n: 1 }], rowCount: 1 }

function recording(label: string, fail?: Error) {
  const calls: { text: string; ctx?: RouteContext }[] = []
  const executor: Executor = {
    async query(text: string, values?: unknown[], ctx?: RouteContext): Promise<QueryResult> {
      calls.push({ text, ctx })
      if (fail !== undefined) throw fail
      return RESULT
    },
    async transaction<T>(fn: (tx: Executor) => Promise<T>, _options?: TransactionOptions): Promise<T> {
      return fn(executor)
    },
  }
  return { executor, calls }
}

const CONNECTION_ERROR = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })

describe('RoutingExecutor', () => {
  it('routes reads to a replica when no special context is set', async () => {
    const primary = recording('primary')
    const replica = recording('replica')
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })

    await routing.query('SELECT 1', [], {})

    expect(replica.calls).toHaveLength(1)
    expect(primary.calls).toHaveLength(0)
  })

  it('routes to primary when no context is supplied', async () => {
    const primary = recording('primary')
    const replica = recording('replica')
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })

    await routing.query('SELECT 1')

    expect(primary.calls).toHaveLength(1)
    expect(replica.calls).toHaveLength(0)
  })

  it('routes to primary for writes, transactions and forcePrimary reads', async () => {
    const primary = recording('primary')
    const replica = recording('replica')
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })

    await routing.query('UPDATE t SET a = 1', [], { isWrite: true })
    await routing.query('SELECT 1', [], { forcePrimary: true })
    await routing.transaction(async (tx) => tx.query('SELECT 2'))

    expect(primary.calls).toHaveLength(3)
    expect(replica.calls).toHaveLength(0)
  })

  it('routes streamed reads to a replica', async () => {
    const primary = recording('primary')
    const replica = recording('replica')
    replica.executor.stream = async function* () {
      yield { n: 1 }
    }
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })

    const rows: unknown[] = []
    for await (const row of routing.stream('SELECT 1', [], {})) rows.push(row)

    expect(rows).toEqual([{ n: 1 }])
    expect(primary.calls).toHaveLength(0)
  })

  it('falls back to primary on a replica connection error and cools it down', async () => {
    const primary = recording('primary')
    const replica = recording('replica', CONNECTION_ERROR)
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })

    await routing.query('SELECT 1', [], {})

    expect(replica.calls).toHaveLength(1)
    expect(primary.calls).toHaveLength(1)

    // The replica is cooling down; the next read must skip it.
    await routing.query('SELECT 2', [], {})
    expect(primary.calls).toHaveLength(2)
    expect(replica.calls).toHaveLength(1)
  })

  it('does not fall back on query errors', async () => {
    const primary = recording('primary')
    const replica = recording('replica', new Error('undefined_column'))
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })

    await expect(routing.query('SELECT nope', [], {})).rejects.toThrow('undefined_column')
    expect(primary.calls).toHaveLength(0)
  })

  it('falls back to the primary stream when a replica fails before yielding', async () => {
    const primary = recording('primary')
    const replica = recording('replica')
    let replicaStreams = 0
    // eslint-disable-next-line require-yield -- throws before first yield to simulate pre-yield connection failure
    replica.executor.stream = async function* () {
      replicaStreams++
      throw CONNECTION_ERROR
    }
    let primaryStreams = 0
    primary.executor.stream = async function* () {
      primaryStreams++
      yield { n: 1 }
    }
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })

    const rows: unknown[] = []
    for await (const row of routing.stream('SELECT 1', [], {})) rows.push(row)
    expect(rows).toEqual([{ n: 1 }])
    expect(replicaStreams).toBe(1)
    expect(primaryStreams).toBe(1)

    // The replica is cooling down; the next stream skips it.
    const next: unknown[] = []
    for await (const row of routing.stream('SELECT 2', [], {})) next.push(row)
    expect(next).toEqual([{ n: 1 }])
    expect(replicaStreams).toBe(1)
    expect(primaryStreams).toBe(2)
  })

  it('passes the abort signal to replica and primary fallback streams', async () => {
    const primary = recording('primary')
    const replica = recording('replica')
    const signals: Array<AbortSignal | undefined> = []
    // eslint-disable-next-line require-yield -- throws before first yield to simulate pre-yield connection failure
    replica.executor.stream = async function* (_text, _values, _ctx, signal) {
      signals.push(signal)
      throw CONNECTION_ERROR
    }
    primary.executor.stream = async function* (_text, _values, _ctx, signal) {
      signals.push(signal)
      yield { n: 1 }
    }
    const routing = new RoutingExecutor({ primary: primary.executor, replicas: [replica.executor] })
    const controller = new AbortController()

    const rows: unknown[] = []
    for await (const row of routing.stream('SELECT 1', [], {}, controller.signal)) rows.push(row)

    expect(rows).toEqual([{ n: 1 }])
    expect(signals).toEqual([controller.signal, controller.signal])
  })

  it('refreshes the read-your-writes window after a transaction', async () => {
    const primary = recording('primary')
    const replica = recording('replica')
    const routing = new RoutingExecutor({
      primary: primary.executor,
      replicas: [replica.executor],
      readYourWritesMs: 10_000,
    })

    await routing.query('SELECT 0', [], {})
    expect(replica.calls).toHaveLength(1)

    const value = await routing.transaction(async () => 42)
    expect(value).toBe(42)

    await routing.query('SELECT 1', [], {})
    expect(primary.calls.map((call) => call.text)).toEqual(['SELECT 1'])
    expect(replica.calls).toHaveLength(1)
  })
})