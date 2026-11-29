const URI_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi
const KEYWORD_SECRET =
  /\b(password|passwd|pwd|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|authorization)\s*[:=]\s*([^\s;,'"]+)/gi
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const SENSITIVE_KEY =
  /^(?:password|passwd|pwd|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|authorization)$/i

/**
 * Mask credentials that may appear inside connection strings in free text.
 * Used on every error message/detail/hint and in logs so passwords never leak
 * (spec §9.4, §10.4).
 */
export function redactSecrets(text: string): string {
  return text
    .replace(URI_PASSWORD, '$1****$3')
    .replace(BEARER_TOKEN, 'Bearer ****')
    .replace(KEYWORD_SECRET, (_match, key: string) => `${key}=****`)
}

/**
 * Recursively redact secrets in an object or array, returning a new object/array
 * with credentials masked. Handles nested structures.
 */
export function redactObject<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as T
  }
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactSecrets(value.message),
    }
    if (value.stack !== undefined) out['stack'] = redactSecrets(value.stack)
    if ('cause' in value) out['cause'] = redactObject((value as { cause?: unknown }).cause)
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'message' || key === 'stack' || key === 'cause') continue
      out[key] = SENSITIVE_KEY.test(key) ? '****' : redactObject(val)
    }
    return out as T
  }
  if (Array.isArray(value)) {
    return value.map(redactObject) as T
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY.test(key) ? '****' : redactObject(val)
    }
    return result as T
  }
  return value
}

/** Redact a connection string for display, keeping the scheme/host/database. */
export function redactConnectionString(connectionString: string): string {
  try {
    const url = new URL(connectionString)
    if (url.password) url.password = '****'
    return url.toString()
  } catch {
    return connectionString.replace(URI_PASSWORD, '$1****$3')
  }
}
