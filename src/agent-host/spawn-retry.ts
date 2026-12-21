// Shared retry helpers for transient OS busy errors (`EBUSY`, `ETXTBSY`) when spawning
// subprocesses, e.g. Windows antivirus/Defender locks or concurrent binary updates.

/** Bounded short exponential backoff schedule (total 1.55 s across 5 retries). */
export const DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200, 400, 800]

const TRANSIENT_SPAWN_BUSY_CODES: ReadonlySet<string> = new Set(['EBUSY', 'ETXTBSY'])
const TRANSIENT_SPAWN_BUSY_MESSAGE_RE = /\bspawn\b.*\b(EBUSY|ETXTBSY)\b/i

export type TransientSpawnBusyCode = 'EBUSY' | 'ETXTBSY'

/** Thrown when a spawn retry wait or attempt is cancelled via an `AbortSignal`. */
export class SpawnRetryAbortedError extends Error {
  readonly code = 'ABORT_ERR'

  constructor(message = 'Process start aborted', options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'SpawnRetryAbortedError'
  }
}

export function isSpawnRetryAbortedError(error: unknown): error is SpawnRetryAbortedError {
  return error instanceof SpawnRetryAbortedError
}

/**
 * Extracts a retryable transient spawn busy errno code (`EBUSY` or `ETXTBSY`) from an error.
 * Errors carrying an explicit non-busy `.code` (such as `ENOENT` or `EACCES`) never fall through
 * to message matching so paths containing the text `EBUSY` are never misclassified.
 */
export function transientSpawnBusyCode(error: unknown): TransientSpawnBusyCode | null {
  let current: unknown = error
  for (let depth = 0; depth < 3 && typeof current === 'object' && current !== null; depth++) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown }
    if (typeof record.code === 'string' && record.code.length > 0) {
      if (TRANSIENT_SPAWN_BUSY_CODES.has(record.code)) {
        return record.code as TransientSpawnBusyCode
      }
      return null
    }
    if (typeof record.message === 'string') {
      const match = TRANSIENT_SPAWN_BUSY_MESSAGE_RE.exec(record.message)
      if (match?.[1]) return match[1].toUpperCase() as TransientSpawnBusyCode
    }
    current = record.cause
  }
  return null
}

/** True when `error` represents a transient `EBUSY` or `ETXTBSY` subprocess spawn failure. */
export function isTransientSpawnBusyError(error: unknown): boolean {
  return transientSpawnBusyCode(error) !== null
}

/**
 * Classifies a structured `{ errorCode, message }` pair from a failed spawn attempt where the
 * child never obtained a PID.
 */
export function transientSpawnBusyFailureCode(
  errorCode: string | undefined,
  message: string | undefined,
): TransientSpawnBusyCode | null {
  if (typeof errorCode === 'string' && errorCode.length > 0) {
    return TRANSIENT_SPAWN_BUSY_CODES.has(errorCode) ? (errorCode as TransientSpawnBusyCode) : null
  }
  if (typeof message === 'string') {
    const match = TRANSIENT_SPAWN_BUSY_MESSAGE_RE.exec(message)
    if (match?.[1]) return match[1].toUpperCase() as TransientSpawnBusyCode
  }
  return null
}

export function isTransientSpawnBusyFailure(
  errorCode: string | undefined,
  message: string | undefined,
): boolean {
  return transientSpawnBusyFailureCode(errorCode, message) !== null
}

/**
 * Waits for `ms` milliseconds, resolving `true` if the full delay elapsed or `false` if `signal`
 * was already aborted or aborted before the timer fired. Always removes timers and listeners.
 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface SpawnBusyRetryEvent {
  attempt: number
  maxAttempts: number
  delayMs: number
  code: TransientSpawnBusyCode
}

export interface RetryTransientSpawnBusyOptions {
  signal?: AbortSignal
  delaysMs?: readonly number[]
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>
  onRetry?(event: SpawnBusyRetryEvent): void
}

/**
 * Runs `operation`, retrying on transient `EBUSY`/`ETXTBSY` spawn errors with bounded backoff.
 * Respects `signal` before each attempt and during retry sleeps, propagating the original error
 * cleanly once retries are exhausted or a non-busy error occurs.
 */
export async function retryTransientSpawnBusy<T>(
  operation: (attempt: number) => T | Promise<T>,
  options: RetryTransientSpawnBusyOptions = {},
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS
  const sleep = options.sleep ?? sleepWithAbort
  const maxAttempts = delays.length + 1
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) {
      throw new SpawnRetryAbortedError(undefined, { cause: options.signal.reason })
    }
    try {
      return await operation(attempt)
    } catch (error) {
      if (isSpawnRetryAbortedError(error)) throw error
      const code = transientSpawnBusyCode(error)
      if (code && options.signal?.aborted) {
        throw new SpawnRetryAbortedError(undefined, { cause: options.signal.reason })
      }
      if (!code || attempt >= delays.length) throw error
      const delayMs = delays[attempt]!
      options.onRetry?.({ attempt: attempt + 1, maxAttempts, delayMs, code })
      const completed = await sleep(delayMs, options.signal)
      if (!completed || options.signal?.aborted) {
        throw new SpawnRetryAbortedError(undefined, { cause: options.signal?.reason })
      }
    }
  }
}
