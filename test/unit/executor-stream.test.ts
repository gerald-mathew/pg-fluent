import { describe, expect, it, vi } from 'vitest'
import { PgClientExecutor, PgExecutor } from '../../src/exec/executor.js'

async function collect(
  iterable: AsyncGenerator<Record<string, unknown>>
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  for await (const row of iterable) rows.push(row)
  return rows
}

describe('executor stream abort handling', () => {
  it('rejects an already-aborted signal before starting a cursor', async () => {
    const query = vi.fn()
    const executor = new PgClientExecutor({ query } as never)
    const controller = new AbortController()
    controller.abort()

    await expect(
      collect(executor.stream('select 1', [], undefined, controller.signal))
    ).rejects.toMatchObject({ code: 'PGFLUENT_ABORTED' })
    expect(query).not.toHaveBeenCalled()
  })

  it('cancels an in-flight cursor and destroys the pooled client on abort', async () => {
    const query = vi.fn()
    const release = vi.fn()
    const client = { query, release, processID: 12345, connectionParameters: {} }
    const pool = { connect: vi.fn(async () => client) }
    const executor = new PgExecutor(pool as never)
    const controller = new AbortController()
    const stream = executor.stream('select 1', [], undefined, controller.signal)
    const iterator = stream[Symbol.asyncIterator]()

    const pending = iterator.next()
    await new Promise((resolve) => setImmediate(resolve))
    expect(query).toHaveBeenCalledTimes(1)

    controller.abort()

    await expect(pending).rejects.toMatchObject({ code: 'PGFLUENT_ABORTED' })
    expect(release).toHaveBeenCalledTimes(1)
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error)
    await iterator.return?.(undefined)
  })

  it('destroys a pooled client checked out after the signal aborted', async () => {
    let resolveConnect!: (client: unknown) => void
    const query = vi.fn()
    const release = vi.fn()
    const pool = {
      connect: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveConnect = resolve
          })
      ),
    }
    const executor = new PgExecutor(pool as never)
    const controller = new AbortController()
    const stream = executor.stream('select 1', [], undefined, controller.signal)
    const iterator = stream[Symbol.asyncIterator]()

    const pending = iterator.next()
    controller.abort()
    resolveConnect({ query, release })

    await expect(pending).rejects.toMatchObject({ code: 'PGFLUENT_ABORTED' })
    expect(query).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error)
    await iterator.return?.(undefined)
  })
})
