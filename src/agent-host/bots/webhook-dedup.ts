// Deduplicates signed Kettu webhook deliveries while aligning concurrent duplicates with the first
// call's outcome: duplicates arriving while the first is still routing wait for its result instead
// of being acknowledged early and dropped if the first is turned down.

export type SignedWebhookLookup<T> =
  { kind: 'accepted' } | { kind: 'in_flight'; outcome: Promise<T> } | { kind: 'fresh' }

export class SignedWebhookDedup<T> {
  private readonly seen = new Map<string, number>()
  private readonly inFlight = new Map<string, Promise<T>>()

  constructor(private readonly ttlMs: number) {}

  lookup(signature: string, now: number): SignedWebhookLookup<T> {
    for (const [key, until] of this.seen) {
      if (until <= now) this.seen.delete(key)
    }
    if (this.seen.has(signature)) return { kind: 'accepted' }
    const pending = this.inFlight.get(signature)
    if (pending) return { kind: 'in_flight', outcome: pending }
    return { kind: 'fresh' }
  }

  track(
    signature: string,
    outcome: Promise<T>,
    isAccepted: (value: T) => boolean,
    now: () => number,
  ): Promise<T> {
    const tracked = outcome.then(
      (value) => {
        if (this.inFlight.get(signature) === tracked) {
          this.inFlight.delete(signature)
        }
        if (isAccepted(value)) {
          this.seen.set(signature, now() + this.ttlMs)
        }
        return value
      },
      (error: unknown) => {
        if (this.inFlight.get(signature) === tracked) {
          this.inFlight.delete(signature)
        }
        throw error
      },
    )
    this.inFlight.set(signature, tracked)
    return tracked
  }

  /**
   * Resolves a signed webhook delivery: returns `null` when already accepted (caller answers
   * immediately as a repeat), shares the in-flight promise for concurrent duplicates, or starts and
   * tracks a fresh routing attempt.
   */
  resolve(
    signature: string,
    now: () => number,
    start: () => Promise<T>,
    isAccepted: (value: T) => boolean,
    asRepeat: (value: T) => T,
  ): Promise<T> | null {
    const seen = this.lookup(signature, now())
    if (seen.kind === 'accepted') return null
    if (seen.kind === 'in_flight') {
      return seen.outcome.then((value) => (isAccepted(value) ? asRepeat(value) : value))
    }
    return this.track(signature, start(), isAccepted, now)
  }

  clear(): void {
    this.seen.clear()
    this.inFlight.clear()
  }
}
