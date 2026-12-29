// Circuit breaker for terminal/canvas WebGL2 rendering (#13187): falls back cleanly to DOM
// rendering after consecutive WebGL context losses, a GPU process crash, or disabled hardware
// acceleration so broken GPU drivers cannot crash the GPU process repeatedly and exit the app.

export const WEBGL_LOSS_WINDOW_MS = 5 * 60_000
export const WEBGL_RETRY_COOLDOWN_MS = 30_000
export const WEBGL_MAX_CONTEXT_LOSSES = 2
export const WEBGL_BURST_COALESCE_MS = 1_500

export interface WebglFallbackPolicyOptions {
  lossWindowMs?: number
  retryCooldownMs?: number
  maxContextLosses?: number
  burstCoalesceMs?: number
  now?: () => number
}

export class WebglFallbackPolicy {
  private readonly lossWindowMs: number
  private readonly retryCooldownMs: number
  private readonly maxContextLosses: number
  private readonly burstCoalesceMs: number
  private readonly now: () => number
  private disabled = false
  private disabledReason: string | null = null
  private cooldownUntil = 0
  private losses: number[] = []
  private lastLossGeneration = -1
  private generation = 0
  private readonly listeners = new Set<(reason: string) => void>()

  constructor(options: WebglFallbackPolicyOptions = {}) {
    this.lossWindowMs = Math.max(0, options.lossWindowMs ?? WEBGL_LOSS_WINDOW_MS)
    this.retryCooldownMs = Math.max(0, options.retryCooldownMs ?? WEBGL_RETRY_COOLDOWN_MS)
    this.maxContextLosses = Math.max(1, options.maxContextLosses ?? WEBGL_MAX_CONTEXT_LOSSES)
    this.burstCoalesceMs = Math.max(0, options.burstCoalesceMs ?? WEBGL_BURST_COALESCE_MS)
    this.now = options.now ?? (() => performance.now())
  }

  /** Whether creating a new WebGL2 context is currently permitted. */
  isAllowed(now = this.now()): boolean {
    if (this.disabled) return false
    return now >= this.cooldownUntil
  }

  /** True once WebGL has been permanently disabled for this renderer session. */
  isDisabledForSession(): boolean {
    return this.disabled
  }

  get reason(): string | null {
    return this.disabledReason
  }

  /** Monotonic generation tag captured when attaching a WebGL context. */
  currentGeneration(): number {
    return this.generation
  }

  /** Permanently disables WebGL for the rest of this renderer session and notifies subscribers. */
  disableForSession(reason: string): void {
    if (this.disabled) return
    this.disabled = true
    this.disabledReason = reason
    this.generation += 1
    for (const listener of [...this.listeners]) listener(reason)
  }

  /**
   * Records a WebGL context loss from `contextGeneration`.
   * Simultaneous losses from multiple open terminals during the same GPU hiccup coalesce within
   * `burstCoalesceMs`; a subsequent loss on a newly attached context (or after the burst window)
   * within `lossWindowMs` permanently latches DOM fallback for the session.
   *
   * Returns `true` when WebGL is now disabled for the rest of the session.
   */
  recordContextLoss(contextGeneration: number, now = this.now()): boolean {
    if (this.disabled) return true
    this.losses = this.losses.filter((at) => now - at < this.lossWindowMs)
    const last = this.losses.at(-1)
    const isSameBurst =
      last !== undefined &&
      contextGeneration === this.lastLossGeneration &&
      now - last <= this.burstCoalesceMs

    if (!isSameBurst) {
      this.losses.push(now)
      this.lastLossGeneration = contextGeneration
      this.generation += 1
    }

    this.cooldownUntil = Math.max(this.cooldownUntil, now + this.retryCooldownMs)
    if (this.losses.length >= this.maxContextLosses) {
      this.disableForSession('consecutive-context-loss')
      return true
    }
    return false
  }

  /** Subscribes to session-wide WebGL disable transitions so active contexts can release immediately. */
  onDisabled(listener: (reason: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Resets policy state (for deterministic tests). */
  reset(): void {
    this.disabled = false
    this.disabledReason = null
    this.cooldownUntil = 0
    this.losses = []
    this.lastLossGeneration = -1
    this.generation = 0
  }
}

export const sharedWebglPolicy = new WebglFallbackPolicy()
