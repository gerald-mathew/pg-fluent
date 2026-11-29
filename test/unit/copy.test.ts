import { describe, expect, it } from 'vitest'
import {
  encodeRows,
  escapeCsvField,
  escapeTextField,
  quotedTableName,
  renderValue,
  runCopy,
  sqlStringLiteral,
} from '../../src/copy/copy.js'

describe('COPY hardening', () => {
  it('rejects unsupported formats before loading the peer dependency', async () => {
    const result = await runCopy({} as never, 'todos', [{ id: 1 }], {
      format: 'json' as never,
    })
    expect(result.data).toBeNull()
    expect(result.error).toMatchObject({ code: 'PGFLUENT_INVALID_QUERY' })
  })

  it('preserves quoted identifiers containing dots', () => {
    expect(quotedTableName('"my.schema"."my table"')).toBe('"my.schema"."my table"')
    expect(quotedTableName('public."odd.table"')).toBe('"public"."odd.table"')
  })

  it('escapes COPY string literals including backslashes', () => {
    expect(sqlStringLiteral("a\\b'c")).toBe("'a\\\\b''c'")
  })

  it('neutralises CSV control characters and formula prefixes', () => {
    expect(escapeCsvField('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(escapeCsvField('a\u0001b')).toBe('ab')
    expect(escapeCsvField('a,b')).toBe('"a,b"')
    expect(escapeTextField('a\\b\0\tc\nd')).toBe('a\\\\b\\0\\tc\\nd')
  })

  it('rejects rows missing a required COPY column', () => {
    expect(() => encodeRows([{ id: 1 }], ['id', 'name'], 'csv', ',')).toThrow(/missing column/)
  })

  it('rejects values that cannot be safely encoded', () => {
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    expect(() => renderValue(circular)).toThrow(/circular/i)
    expect(() => renderValue(Symbol('x'))).toThrow(/symbol/i)
    expect(() => renderValue(() => 1)).toThrow(/function/i)
  })
})
