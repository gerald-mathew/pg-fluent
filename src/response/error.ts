import {
  PgFluentError,
  databaseError,
  fromPgFluentError,
  redactSecrets,
  type ClassifiedError,
  type PgDatabaseError,
} from '../errors/index.js'

const STATUS_TEXT: Readonly<Record<number, string>> = {
  300: 'Multiple Choices',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  422: 'Unprocessable Entity',
  428: 'Precondition Required',
  499: 'Client Closed Request',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

function isClassified(err: unknown): err is ClassifiedError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { message?: unknown }).message === 'string' &&
    typeof (err as { code?: unknown }).code === 'string' &&
    typeof (err as { kind?: unknown }).kind === 'string' &&
    typeof (err as { status?: unknown }).status === 'number'
  )
}

function isPgError(err: unknown): err is PgDatabaseError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { message?: unknown }).message === 'string' &&
    typeof (err as { code?: unknown }).code === 'string' &&
    (err as { code: string }).code.length === 5 &&
    /^[0-9A-Z]{5}$/.test((err as { code: string }).code)
  )
}

function redactOptionalString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return redactSecrets(value)
  return redactSecrets(String(value))
}

function redactRequiredString(value: unknown): string {
  if (typeof value === 'string') return redactSecrets(value)
  if (value === null || value === undefined) return ''
  return redactSecrets(String(value))
}

export function classifyError(err: unknown): ClassifiedError {
  if (err instanceof PgFluentError) return fromPgFluentError(err)
  if (isClassified(err)) {
    return {
      message: redactRequiredString(err.message),
      details: redactOptionalString((err as { details?: unknown }).details),
      hint: redactOptionalString((err as { hint?: unknown }).hint),
      code: err.code,
      kind: err.kind,
      status: err.status,
    }
  }
  if (isPgError(err)) return databaseError(err)
  if (err instanceof Error) {
    return {
      message: redactSecrets(err.message),
      details: null,
      hint: null,
      code: 'PGFLUENT_INTERNAL',
      kind: 'internal',
      status: 500,
    }
  }
  return {
    message: redactSecrets(String(err)),
    details: null,
    hint: null,
    code: 'PGFLUENT_INTERNAL',
    kind: 'internal',
    status: 500,
  }
}

export function buildErrorResponse(err: unknown): Response {
  const classified = classifyError(err)
  const body = JSON.stringify({
    code: classified.code,
    details: classified.details,
    hint: classified.hint,
    message: classified.message,
  })
  return new Response(body, {
    status: classified.status,
    statusText: STATUS_TEXT[classified.status] ?? 'Error',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}
