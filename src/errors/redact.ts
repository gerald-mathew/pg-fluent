const URI_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi
// Handles both `password=hunter2`, `password: "hunter2"` and JSON-style
// `"password":"hunter2"` where the key and/or value are quoted.
const KEYWORD_SECRET =
  /\b(password|passwd|pwd|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|authorization)\b(["']?)(\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s;,'"]+))/gi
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
    .replace(
      KEYWORD_SECRET,
      (_match, key: string, keyQuote: string, separator: string, doubleQuoted?: string, singleQuoted?: string) => {
        const value = doubleQuoted !== undefined ? '"****"' : singleQuoted !== undefined ? "'****'" : '****'
        return `${key}${keyQuote}${separator}${value}`
      }
    )
}

/** Recursively redact a value, guarding against circular object graphs. */
function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (value instanceof Error) {
      const out: Record<string, unknown> = {
        name: value.name,
        message: redactSecrets(value.message),
      }
      if (value.stack !== undefined) out['stack'] = redactSecrets(value.stack)
      if ('cause' in value) out['cause'] = redactValue((value as { cause?: unknown }).cause, seen)
      for (const [key, val] of Object.entries(value as unknown as Record<string, unknown>)) {
        if (key === 'message' || key === 'stack' || key === 'cause') continue
        out[key] = SENSITIVE_KEY.test(key) ? '****' : redactValue(val, seen)
      }
      return out
    }
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen))
    }
    const result: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY.test(key) ? '****' : redactValue(val, seen)
    }
    return result
  } finally {
    seen.delete(value)
  }
}

/**
 * Recursively redact secrets in an object or array, returning a new object/array
 * with credentials masked. Handles nested structures and circular references
 * (which are replaced with `'[Circular]'`).
 */
export function redactObject<T>(value: T): T {
  return redactValue(value, new WeakSet()) as T
}

/** Redact a connection string for display, keeping the scheme/host/database. */
export function redactConnectionString(connectionString: string): string {
  try {
    const url = new URL(connectionString)
    if (url.password) url.password = '****'
    return url.toString()
  } catch {
    return redactSecrets(connectionString)
  }
}
