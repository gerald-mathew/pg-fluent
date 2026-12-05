import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { beforeAll, describe, expect, it } from 'vitest'
import { generateTypes, runGenTypes } from '../../src/cli/gen-types.js'
import { TEST_SCHEMA, TEST_URL, canConnect, resetFixture } from '../helpers/db.js'

const available = await canConnect()
const S = TEST_SCHEMA

const extraFixtureSql = `
DROP FUNCTION IF EXISTS pf_overloaded(int);
DROP FUNCTION IF EXISTS pf_overloaded(text);
DROP FUNCTION IF EXISTS pf_out_args(int, text);
DROP TABLE IF EXISTS pf_partial, pf_partial_ref, pf_included, pf_included_ref CASCADE;

CREATE FUNCTION pf_overloaded(value int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT value + 1 $$;
CREATE FUNCTION pf_overloaded(value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT value || '!' $$;
CREATE FUNCTION pf_out_args(IN a int, OUT b int, IN c text) LANGUAGE sql AS $$ SELECT a + length(c) $$;

CREATE TABLE pf_partial_ref (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE pf_partial (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref_id bigint NOT NULL REFERENCES pf_partial_ref (id),
  active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX pf_partial_ref_active_key ON pf_partial (ref_id) WHERE active;

CREATE TABLE pf_included_ref (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE pf_included (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref_id bigint NOT NULL REFERENCES pf_included_ref (id),
  extra text
);
CREATE UNIQUE INDEX pf_included_ref_key ON pf_included (ref_id) INCLUDE (extra);
`

async function resetExtraFixture(): Promise<void> {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 1, options: `-c search_path=${S}` })
  try {
    await pool.query(extraFixtureSql)
  } finally {
    await pool.end()
  }
}

describe.skipIf(!available)('gen-types', () => {
  let src: string

  beforeAll(async () => {
    await resetFixture()
    await resetExtraFixture()
    src = await generateTypes({ connection: TEST_URL, schemas: [S], comments: false })
  })

  it('emits the Json helper and Database type', () => {
    expect(src).toContain('export type Json =')
    expect(src).toContain('export type Database = {')
    expect(src).toContain(`> = Database['${S}']['Tables'][T]['Row']`)
  })

  it('renders enums', () => {
    expect(src).toContain('pf_mood: "low" | "medium" | "high"')
  })

  it('renders views with resolvable columns', () => {
    const viewStart = src.indexOf('    Views: {')
    expect(viewStart).toBeGreaterThan(-1)
    const view = src.slice(viewStart)
    expect(view).toContain('      pf_event_summary: {')
    expect(view).toContain(`mood: Database["${S}"]["Enums"]["pf_mood"] | null`)
  })

  it('resolves domains, arrays and composites in columns', () => {
    expect(src).toContain('contact: string | null')
    expect(src).toContain('scores: (number)[] | null')
    expect(src).toContain(`pos: Database["${S}"]["CompositeTypes"]["pf_point"] | null`)
  })

  it('renders user-defined composite types only', () => {
    const start = src.indexOf('    CompositeTypes: {')
    const body = src.slice(start)
    expect(body).toContain('      pf_point: {')
    expect(body).toContain('        x: number | null')
    expect(body).not.toContain('      pf_events: {')
    expect(body).not.toContain('      pf_todos: {')
  })

  it('marks identity/default columns optional and omits generated columns from writes', () => {
    const tableStart = src.indexOf('      pf_events: {')
    const insertStart = src.indexOf('        Insert: {', tableStart)
    const insertEnd = src.indexOf('        }', insertStart)
    const row = src.slice(tableStart, insertStart)
    const insert = src.slice(insertStart, insertEnd)
    expect(row).toContain('note_len: number | null')
    expect(insert).not.toContain('note_len')
    expect(insert).toContain('id?: number')
    expect(insert).toContain('note?: string | null')
    expect(insert).toContain(`mood: Database["${S}"]["Enums"]["pf_mood"]`)
  })

  it('renders foreign key relationships with cardinality', () => {
    const tableStart = src.indexOf('      pf_audit: {')
    const block = src.slice(tableStart)
    expect(block).toContain('foreignKeyName: "pf_audit_event_id_fkey"')
    expect(block).toContain('isOneToOne: true')
    expect(block).toContain('referencedRelation: "pf_events"')
  })

  it('renders functions with args and resolvable return types', () => {
    expect(src).toContain('pf_events_of: {')
    expect(src).toContain(`Args: { m: Database["${S}"]["Enums"]["pf_mood"] }`)
    expect(src).toContain(`Returns: (Database["${S}"]["Tables"]["pf_events"]["Row"])[]`)
    expect(src).toContain('Args: Record<PropertyKey, never>')
    expect(src).toContain('Returns: (number)[]')
  })

  it('renders overloaded functions as a union of complete signatures', () => {
    expect(src).toContain('      // pf_overloaded is overloaded; each union member is a complete signature.')
    expect(src).toContain('      pf_overloaded:')
    expect(src).toContain('        | { Args: { value: number }; Returns: number }')
    expect(src).toContain('        | { Args: { value: string }; Returns: string }')
  })

  it('keeps only callable args aligned when OUT parameters are present', () => {
    expect(src).toContain('      pf_out_args: {')
    expect(src).toContain('        Args: { a: number; c: string }')
  })

  it('does not treat a partial unique index as one-to-one', () => {
    expect(src).toContain(
      '            foreignKeyName: "pf_partial_ref_id_fkey"\n' +
        '            columns: ["ref_id"]\n' +
        '            isOneToOne: false'
    )
  })

  it('matches unique indexes by key columns, ignoring INCLUDE columns', () => {
    expect(src).toContain(
      '            foreignKeyName: "pf_included_ref_id_fkey"\n' +
        '            columns: ["ref_id"]\n' +
        '            isOneToOne: true'
    )
  })

  it('adds a header by default and omits it when comments are disabled', async () => {
    const withComments = await generateTypes({ connection: TEST_URL, schemas: [S] })
    expect(withComments).toContain('// Auto-generated by pg-fluent gen-types.')
    expect(src).not.toContain('// Auto-generated by pg-fluent gen-types.')
  })

  it('writes to --out and errors without a connection string', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pgfluent-gen-'))
    const out = join(dir, 'types.ts')
    try {
      const previous = process.env['DATABASE_URL']
      delete process.env['DATABASE_URL']
      await expect(runGenTypes([])).rejects.toThrow(/connection string is required/i)
      if (previous !== undefined) process.env['DATABASE_URL'] = previous
      await runGenTypes(['--connection', TEST_URL, '--schema', S, '--no-comments', '--out', out])
      const written = await readFile(out, 'utf8')
      expect(written).toContain('export type Database = {')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
