// Deduplicates signed webhook deliveries (Kettu, GitHub, Gitee) while aligning concurrent
// duplicates with the first call's outcome: duplicates arriving while the first is still routing
// wait for its result instead of being acknowledged early and dropped if the first is turned down.

import { createHash } from 'node:crypto'
import { GITHUB_WEBHOOK_SEEN_MS, WEBHOOK_SEEN_MS } from './manager-timings'
import type { WebhookAuthMatch, WebhookCall } from './webhooks'

export const MAX_SIGNED_WEBHOOK_SEEN = 4096

const SIGNED_KEY_RE = /^(?:kettu|github|gitee):([^:\s]{1,64}):[a-f0-9]{64}$/

export type SignedWebhookLookup<T> =
  { kind: 'accepted' } | { kind: 'in_flight'; outcome: Promise<T> } | { kind: 'fresh' }

export interface SignedWebhookDedupSpec {
  key: string
  ttlMs: number
}

function sha256Hex(...parts: readonly (string | Buffer)[]): string {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest('hex')
}

function hookIdOfKey(key: string): string | null {
  const match = SIGNED_KEY_RE.exec(key)
  return match ? match[1]! : null
}

/**
 * Derives a cryptographic replay-dedup key and retention window from a verified signed webhook
 * call. Keys depend only on the verified hook, normalized signature, and raw body so changing or
 * omitting unsigned headers (such as `X-GitHub-Delivery` or `X-Kettu-Key`) cannot bypass dedup.
 */
export function signedWebhookDedupFor(
  hookId: string,
  auth: WebhookAuthMatch,
  call: Pick<WebhookCall, 'headers' | 'body'>,
): SignedWebhookDedupSpec | null {
  if (auth.kind === 'kettu') {
    const sig = call.headers['x-kettu-signature']?.trim().toLowerCase()
    if (!sig) return null
    return {
      key: `kettu:${hookId}:${sha256Hex(sig)}`,
      ttlMs: WEBHOOK_SEEN_MS,
    }
  }
  if (auth.kind === 'github') {
    const sig = call.headers['x-hub-signature-256']?.trim().toLowerCase()
    if (!sig) return null
    return {
      key: `github:${hookId}:${sha256Hex(`${sig}\0`, call.body)}`,
      ttlMs: GITHUB_WEBHOOK_SEEN_MS,
    }
  }
  if (auth.kind === 'gitee') {
    const stamp = call.headers['x-gitee-timestamp']?.trim()
    const token = call.headers['x-gitee-token']?.trim()
    if (!stamp || !token) return null
    return {
      key: `gitee:${hookId}:${sha256Hex(`${stamp}\n${token}\0`, call.body)}`,
      ttlMs: WEBHOOK_SEEN_MS,
    }
  }
  return null
}

/** Validates persisted signed-webhook replay markers read from runtime state. */
export function parseSignedWebhookSeen(raw: unknown): Record<string, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const entries: [string, number][] = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SIGNED_KEY_RE.test(key)) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
    entries.push([key, Math.floor(value)])
  }
  if (entries.length > MAX_SIGNED_WEBHOOK_SEEN) {
    entries.sort((a, b) => a[1] - b[1])
    entries.splice(0, entries.length - MAX_SIGNED_WEBHOOK_SEEN)
  }
  return Object.fromEntries(entries)
}

export class SignedWebhookDedup<T> {
  private readonly seen = new Map<string, number>()
  private readonly inFlight = new Map<string, Promise<T>>()
  private readonly maxEntries: number
  private readonly onChanged?: () => void

  constructor(
    private readonly ttlMs: number,
    options?: { maxEntries?: number; onChanged?: () => void },
  ) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? MAX_SIGNED_WEBHOOK_SEEN)
    this.onChanged = options?.onChanged
  }

  private prune(now: number): boolean {
    let changed = false
    for (const [key, until] of this.seen) {
      if (until <= now) {
        this.seen.delete(key)
        changed = true
      }
    }
    return changed
  }

  private trim(): void {
    if (this.seen.size <= this.maxEntries) return
    const byExpiry = [...this.seen.entries()].sort((a, b) => a[1] - b[1])
    const drop = this.seen.size - this.maxEntries
    for (let i = 0; i < drop; i++) {
      this.seen.delete(byExpiry[i]![0])
    }
  }

  lookup(signature: string, now: number): SignedWebhookLookup<T> {
    this.prune(now)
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
    ttlMs = this.ttlMs,
  ): Promise<T> {
    const tracked = outcome.then(
      (value) => {
        if (this.inFlight.get(signature) === tracked) {
          this.inFlight.delete(signature)
        }
        if (isAccepted(value)) {
          const ts = now()
          this.prune(ts)
          this.seen.set(signature, ts + ttlMs)
          this.trim()
          this.onChanged?.()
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
    ttlMs = this.ttlMs,
  ): Promise<T> | null {
    const seen = this.lookup(signature, now())
    if (seen.kind === 'accepted') return null
    if (seen.kind === 'in_flight') {
      return seen.outcome.then((value) => (isAccepted(value) ? asRepeat(value) : value))
    }
    return this.track(signature, start(), isAccepted, now, ttlMs)
  }

  /**
   * Resolves a verified webhook call using its cryptographic signature/payload dedup spec when
   * applicable, or runs `start()` directly for unsigned/static-token calls.
   */
  resolveCall(
    hookId: string,
    auth: WebhookAuthMatch,
    call: Pick<WebhookCall, 'headers' | 'body'>,
    now: () => number,
    start: () => Promise<T>,
    isAccepted: (value: T) => boolean,
    asRepeat: (value: T) => T,
  ): Promise<T> | null {
    const spec = signedWebhookDedupFor(hookId, auth, call)
    if (!spec) return start()
    return this.resolve(spec.key, now, start, isAccepted, asRepeat, spec.ttlMs)
  }

  /** Restores unexpired replay markers for still-existing webhooks on startup. */
  restore(
    saved: Readonly<Record<string, number>> | undefined,
    now: number,
    keepHook?: (hookId: string) => boolean,
  ): void {
    this.seen.clear()
    if (!saved) return
    for (const [key, until] of Object.entries(saved)) {
      if (until <= now) continue
      const hookId = hookIdOfKey(key)
      if (!hookId || (keepHook && !keepHook(hookId))) continue
      this.seen.set(key, until)
    }
    this.trim()
  }

  /** Serializes unexpired replay markers for runtime persistence. */
  snapshot(now: number): Record<string, number> {
    this.prune(now)
    return Object.fromEntries(this.seen.entries())
  }

  /** Drops stored replay markers for a removed or secret-rotated webhook entry. */
  removeHook(hookId: string): boolean {
    let removed = false
    for (const key of [...this.seen.keys()]) {
      if (hookIdOfKey(key) === hookId) {
        this.seen.delete(key)
        removed = true
      }
    }
    if (removed) this.onChanged?.()
    return removed
  }

  clear(): void {
    this.seen.clear()
    this.inFlight.clear()
  }
}
