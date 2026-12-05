import { describe, expect, it } from 'vitest'
import { databaseError, fromPgFluentError, PgFluentError, redactObject } from '../../src/errors/index.js'
import { redactConnectionString, redactSecrets } from '../../src/errors/redact.js'

describe('redactSecrets', () => {
  it('masks passwords in connection URIs', () => {
    const out = redactSecrets('failed to connect to postgres://user:s3cret@host:5432/db')
    expect(out).not.toContain('s3cret')
    expect(out).toContain('postgres://user:****@host:5432/db')
  })

  it('masks keyword passwords', () => {
    const out = redactSecrets('password=hunter2 host=localhost')
    expect(out).not.toContain('hunter2')
  })

  it('masks API keys, tokens and bearer credentials', () => {
    const out = redactSecrets('api_key=abc123 Authorization: Bearer token456 secret: s3cret')
    expect(out).not.toContain('abc123')
    expect(out).not.toContain('token456')
    expect(out).not.toContain('s3cret')
  })

  it('masks quoted JSON-style secret values', () => {
    const json = '{"user":"bob","password":"hunter2"}'
    const out = redactSecrets(json)
    expect(out).not.toContain('hunter2')
    expect(out).toContain('"password":"****"')

    const spaced = 'password: "hunter2"'
    expect(redactSecrets(spaced)).not.toContain('hunter2')

    const single = "{'api_key': 'abc123'}"
    expect(redactSecrets(single)).not.toContain('abc123')
  })

  it('leaves ordinary messages untouched', () => {
    expect(redactSecrets('duplicate key value violates unique constraint')).toBe(
      'duplicate key value violates unique constraint'
    )
  })
})

describe('databaseError', () => {
  it('classifies a bare PostgreSQL error object', () => {
    const err = databaseError({ code: '42P01' })
    expect(err).toEqual({
      message: '',
      details: null,
      hint: null,
      code: '42P01',
      kind: 'database',
      status: 404,
    })
  })

  it('redacts the message and maps timeout SQLSTATEs', () => {
    const err = databaseError({
      code: '57014',
      message: 'canceling statement due to user request password=hunter2',
    })
    expect(err).toMatchObject({ kind: 'timeout', status: 504, message: 'canceling statement due to user request password=****' })
  })

  it('redacts nested raw error objects without changing the classified shape', () => {
    const err = databaseError({
      code: '42P01',
      message: { text: 'failed password=hunter2', nested: { note: 'api_key=abc123' } } as never,
      detail: [{ note: 'Bearer token456' }] as never,
    })
    expect(err.message).not.toContain('hunter2')
    expect(err.message).not.toContain('abc123')
    expect(err.details).not.toContain('bearer456')
    expect(Object.keys(err).sort()).toEqual(['code', 'details', 'hint', 'kind', 'message', 'status'])
  })

  it('redacts nested causes on pg-fluent errors', () => {
    const err = new PgFluentError('PGFLUENT_INTERNAL', 'boom', {
      cause: { nested: { text: 'password=hunter2' } },
    })
    expect(fromPgFluentError(err).details).toBeNull()
    expect(JSON.stringify(err)).not.toContain('hunter2')
    expect(redactObject({ nested: { text: 'password=hunter2' } })).toEqual({
      nested: { text: 'password=****' },
    })
  })

  it('handles circular structures without recursing forever', () => {
    const circular: Record<string, unknown> = { password: 'hunter2' }
    circular['self'] = circular
    const out = redactObject(circular)
    expect(out['password']).toBe('****')
    expect(out['self']).toBe('[Circular]')

    const array: unknown[] = []
    array.push(array)
    expect(redactObject(array)).toEqual(['[Circular]'])
  })

  it('treats configuration limit errors as database errors, not timeouts', () => {
    const err = databaseError({ code: '53400', message: 'configuration limit exceeded' })
    expect(err).toMatchObject({ kind: 'database', status: 500 })
  })
})

describe('redactConnectionString', () => {
  it('keeps the host while masking the password', () => {
    const out = redactConnectionString('postgres://u:p@h:5432/d')
    expect(out).toContain('h:5432')
    expect(out).not.toContain(':p@')
  })

  it('falls back to regex redaction for non-URL strings', () => {
    expect(redactConnectionString('postgres://u:p@h/d')).not.toContain(':p@')
  })
})
