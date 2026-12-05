import { describe, expect, it } from 'vitest'
import { createClient } from '../../src/client.js'
import type { PgFluentStream } from '../../src/extensions/to-sql.js'

const CONNECTION = 'postgres://pgfluent:pgfluent@127.0.0.1:1/test'

interface StreamBuilder {
  fetch: typeof fetch
  stream(): PgFluentStream<Record<string, unknown>>
}

function streamingBuilder(body: unknown) {
  const db = createClient({ connectionString: CONNECTION })
  const builder = db.from('todos').select('id, task') as unknown as StreamBuilder
  builder.fetch = async () => ({ ok: true, body } as unknown as Response)
  return { db, builder }
}

const encoder = new TextEncoder()

describe('stream body decoding', () => {
  it('decodes a byte stream split inside a multibyte character', async () => {
    const bytes = encoder.encode('{"id":1,"task":"café"}\n{"id":2,"task":"x"}\n')
    const split = bytes.indexOf(0xc3) + 1
    expect(split).toBeGreaterThan(0)
    const chunks = [bytes.slice(0, split), bytes.slice(split)]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const { db, builder } = streamingBuilder(body)
    try {
      const rows: Array<Record<string, unknown>> = []
      for await (const row of builder.stream()) rows.push(row)
      expect(rows).toEqual([
        { id: 1, task: 'café' },
        { id: 2, task: 'x' },
      ])
    } finally {
      await db.close()
    }
  })

  it('falls back to a getReader()-only body', async () => {
    const bytes = encoder.encode('{"id":1}\n{"id":2}\n')
    let offset = 0
    const body = {
      getReader: () => ({
        async read() {
          if (offset >= bytes.length) return { done: true, value: undefined }
          const value = bytes.slice(offset, offset + 5)
          offset += 5
          return { done: false, value }
        },
        async cancel() {},
      }),
    }
    const { db, builder } = streamingBuilder(body)
    try {
      const rows: Array<Record<string, unknown>> = []
      for await (const row of builder.stream()) rows.push(row)
      expect(rows).toEqual([{ id: 1 }, { id: 2 }])
    } finally {
      await db.close()
    }
  })

  it('cancels the body when the consumer stops early', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"id":1}\n'))
        controller.enqueue(encoder.encode('{"id":2}\n'))
      },
      cancel() {
        cancelled = true
      },
    })
    const { db, builder } = streamingBuilder(body)
    try {
      const iterator = builder.stream()[Symbol.asyncIterator]()
      const first = await iterator.next()
      expect(first.value).toEqual({ id: 1 })
      await iterator.return?.()
      expect(cancelled).toBe(true)
    } finally {
      await db.close()
    }
  })
})
