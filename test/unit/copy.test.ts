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
    expect(quotedTableName('"my""table"')).toBe('"my""table"')
  })

  it('rejects quoted COPY table names that attempt SQL injection', () => {
    expect(() => quotedTableName('"a"; DROP TABLE t; --""')).toThrow(/Invalid COPY table name/)
    expect(() =>
      quotedTableName('"public"."t" FROM STDIN WITH (FORMAT csv); DROP TABLE victims; --""')
    ).toThrow(/Invalid COPY table name/)
    expect(() => quotedTableName('"a\u0000b"')).toThrow()
    expect(() => quotedTableName('""')).toThrow()
  })

  it('escapes COPY string literals including backslashes', () => {
    expect(sqlStringLiteral("a\\b'c")).toBe("'a\\\\b''c'")
  })

  it('strips CSV control characters without corrupting imported values', () => {
    expect(escapeCsvField('=SUM(A1)')).toBe('=SUM(A1)')
    expect(escapeCsvField('a\u0001b')).toBe('ab')
    expect(escapeCsvField('a,b')).toBe('"a,b"')
    expect(escapeTextField('a\\b\0\tc\nd')).toBe('a' + '\\\\' + 'b' + '\\0' + '\\t' + 'c' + '\\n' + 'd')
  })

  it('escapes COPY text control characters', () => {
    expect(escapeTextField('a\b\f\vz')).toBe('a' + '\\b' + '\\f' + '\\v' + 'z')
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
