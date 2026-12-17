// Automatic bounded retry for Antigravity's transient upstream HTTP 404 (`NOT_FOUND (code 404):
// Requested entity was not found.`). agy does not retry 404 responses on its own, even though the
// same conversation and model succeed immediately on the next request; because agy already saved
// the user's message and any completed tool steps in its trajectory before failing, retrying sends
// a short continuation prompt rather than duplicating the user's message or attachments.

const AGY_TRANSIENT_NOT_FOUND =
  /\bNOT_FOUND\s*\(\s*code\s*404\s*\)\s*:\s*Requested entity was not found\.?/i

/** Backoff delays (ms) for consecutive transient 404 retries before surfacing the error. */
export const DEFAULT_AGY_NOT_FOUND_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_500]

/** Upper bound on total transient 404 retries within a single open prompt turn (including long background waits). */
export const DEFAULT_AGY_NOT_FOUND_MAX_RETRIES_PER_TURN = 6

/** Continuation prompt sent to agy when recovering from a transient upstream 404 mid-turn. */
export const AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT =
  'The previous model request failed with a transient 404 error. Continue from where you left off without repeating completed work.'

/** Whether an agy runtime warning or prompt error matches Google's transient upstream 404. */
export function isAgyTransientNotFound(message: string): boolean {
  return AGY_TRANSIENT_NOT_FOUND.test(message)
}

/** Per-turn retry budget and cancellable backoff timer for transient agy 404 errors. */
export class AgyNotFoundRetryState {
  private readonly delaysMs: readonly number[]
  private readonly maxRetriesPerTurn: number
  private consecutive = 0
  private total = 0
  private stopReason: 'cancelled' | 'closed' | null = null
  private wakeWait: (() => void) | null = null

  constructor(
    delaysMs: readonly number[] = DEFAULT_AGY_NOT_FOUND_RETRY_DELAYS_MS,
    maxRetriesPerTurn: number = DEFAULT_AGY_NOT_FOUND_MAX_RETRIES_PER_TURN,
  ) {
    this.delaysMs = delaysMs
    this.maxRetriesPerTurn = maxRetriesPerTurn
  }

  /** Whether another transient 404 retry is currently allowed in this turn. */
  canRetry(): boolean {
    return (
      this.stopReason === null &&
      this.consecutive < this.delaysMs.length &&
      this.total < this.maxRetriesPerTurn
    )
  }

  /** Whether the user cancelled the turn while running or waiting to retry. */
  get cancelled(): boolean {
    return this.stopReason === 'cancelled'
  }

  /** Number of consecutive retry attempts consumed since the last progress. */
  get attempts(): number {
    return this.consecutive
  }

  /** Maximum consecutive retry attempts allowed before surfacing the error. */
  get maxConsecutive(): number {
    return this.delaysMs.length
  }

  /** Resets the consecutive failure streak once agy makes real progress again. */
  noteProgress(): void {
    this.consecutive = 0
  }

  /** Consumes one retry attempt and returns its backoff delay in ms, or null if none remain. */
  nextDelayMs(): number | null {
    if (!this.canRetry()) return null
    const delay = this.delaysMs[this.consecutive]!
    this.consecutive += 1
    this.total += 1
    return delay
  }

  /** Waits for `delayMs` before retrying; resolves false if cancelled or closed meanwhile. */
  wait(delayMs: number): Promise<boolean> {
    if (this.stopReason !== null) return Promise.resolve(false)
    if (delayMs <= 0) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        if (this.wakeWait === done) this.wakeWait = null
        resolve(this.stopReason === null)
      }
      const timer = setTimeout(done, delayMs)
      this.wakeWait = done
    })
  }

  /** Aborts any pending backoff because the user cancelled the turn. */
  cancel(): void {
    if (this.stopReason === null) this.stopReason = 'cancelled'
    this.wakeWait?.()
  }

  /** Aborts any pending backoff because the connection or session closed. */
  close(): void {
    if (this.stopReason === null) this.stopReason = 'closed'
    this.wakeWait?.()
  }
}
