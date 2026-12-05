import { describe, expect, it } from 'vitest'
import { statusFromSqlState } from '../../src/errors/status-map.js'
import { buildErrorResponse } from '../../src/response/error.js'
import { buildReadResponse } from '../../src/response/build.js'

function classified(status: number) {
  return { message: 'boom', details: null, hint: null, code: 'X', kind: 'accept', status }
}

describe('statusFromSqlState', () => {
  it('maps multi-choice and range errors to their HTTP statuses', () => {
    expect(statusFromSqlState('PGRST201')).toBe(300)
    expect(statusFromSqlState('PGRST103')).toBe(416)
  })

  it('maps statement timeouts to 504', () => {
    expect(statusFromSqlState('57014')).toBe(504)
  })

  it('keeps configuration limit errors at 500', () => {
    expect(statusFromSqlState('53400')).toBe(500)
  })
})

describe('STATUS_TEXT', () => {
  it.each([
    [300, 'Multiple Choices'],
    [416, 'Range Not Satisfiable'],
    [499, 'Client Closed Request'],
    [504, 'Gateway Timeout'],
  ])('renders a status text for %i', (status, statusText) => {
    expect(buildErrorResponse(classified(status)).statusText).toBe(statusText)
  })
})

describe('PGRST116 response shape', () => {
  it('uses an empty hint for read responses', async () => {
    const res = buildReadResponse({
      plan: { effectiveOffset: 0 } as never,
      req: { single: true, mediaType: 'json', method: 'GET' } as never,
      result: { rows: [{ __pgfl_returned: 0, __pgfl_body: '[]' }], rowCount: 1 },
    })
    expect(res.status).toBe(406)
    await expect(res.json()).resolves.toMatchObject({ code: 'PGRST116', hint: null })
  })
})
