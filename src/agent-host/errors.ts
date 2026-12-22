// Errors that cross the port with a code the renderer can act on.

import type { PortError, PortErrorCode } from '@shared/port-rpc'

/** `data.reason` of the `busy` error for a message to a session being closed or removed. */
export const SESSION_CLOSING = 'closing'

export class HostError extends Error {
  constructor(
    readonly code: PortErrorCode,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'HostError'
  }

  toPortError(): PortError {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data }
  }
}

export function invalidParams(message: string, data?: unknown): HostError {
  return new HostError('invalid_params', message, data)
}

export function notFound(message: string): HostError {
  return new HostError('not_found', message)
}

export function isHostError(error: unknown): error is HostError {
  return error instanceof HostError
}

const QUOTA_OR_RATE_LIMIT_VALUE_RE =
  /quota[_-]?(?:exceeded|limit|reached|exhausted)|insufficient[_-]?quota|rate[_-]?limit/i

const QUOTA_OR_RATE_LIMIT_JSON_FIELD_RE =
  /\\?"(?:type|code)\\?"\s*:\s*\\?"[^"\\]*(?:quota[_-]?(?:exceeded|limit|reached|exhausted)|insufficient[_-]?quota|rate[_-]?limit)[^"\\]*\\?"/i

/**
 * Whether a structured API error object carries a quota or rate-limit `type` / `code`
 * (top-level or nested under `error`), rather than a sign-in failure.
 */
export function matchesQuotaOrRateLimitErrorData(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  for (const key of ['type', 'code'] as const) {
    const field = record[key]
    if (typeof field === 'string' && QUOTA_OR_RATE_LIMIT_VALUE_RE.test(field)) return true
  }
  if (typeof record.error === 'object' && record.error !== null && !Array.isArray(record.error)) {
    const nested = record.error as Record<string, unknown>
    for (const key of ['type', 'code'] as const) {
      const field = nested[key]
      if (typeof field === 'string' && QUOTA_OR_RATE_LIMIT_VALUE_RE.test(field)) return true
    }
  }
  return false
}

/**
 * Detects structured JSON error `type` / `code` values indicating quota exhaustion or rate
 * limiting (for example custom gateway HTTP 403 `{"error":{"code":"..._quota_exceeded","type":"quota_exceeded"}}`)
 * so they are not misclassified as sign-in failures.
 */
export function hasQuotaOrRateLimitJsonError(text: string): boolean {
  if (!text || !text.includes('{')) return false
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      if (depth > 0) inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}' && depth > 0) {
      depth--
      if (depth === 0 && start !== -1) {
        const candidate = text.slice(start, i + 1)
        start = -1
        try {
          const parsed: unknown = JSON.parse(candidate)
          if (matchesQuotaOrRateLimitErrorData(parsed)) return true
        } catch {
          // Ignore non-JSON brace blocks and continue scanning.
        }
      }
    }
  }
  return QUOTA_OR_RATE_LIMIT_JSON_FIELD_RE.test(text)
}
