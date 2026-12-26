// Keeping a connection's channel alive, from protocol version 3: a side that has heard nothing for
// a while asks with `ping`, the other answers `pong`, and silence after a ping ends the connection,
// which then drops as any other does. Both belong to the connection, not to the device session, so
// neither is counted, kept for resuming or acknowledged.

/** The first version whose sides answer `ping` with `pong`. */
export const KEEPALIVE_VERSION = 3

/** Asks the other side to answer, after a quiet spell. */
export interface Ping {
  type: 'ping'
}

/** The answer to a ping. */
export interface Pong {
  type: 'pong'
}

export interface KeepaliveTimings {
  /** How long a side hears nothing before it pings while idle. */
  quietMs: number
  /** How long it then waits for anything before it gives the connection up while idle. */
  answerMs: number
  /** How long a side waiting on a request answer hears nothing before it pings. */
  waitingQuietMs?: number
  /** How long it then waits after that ping before giving the connection up. */
  waitingAnswerMs?: number
  /**
   * Optional delay after a waiting-request ping before triggering an early non-destructive path
   * comparison so a healthy standby or alternate relay can take over seamlessly.
   */
  waitingEarlyCompareMs?: number
}

/** Direct / SSH waiting-for-request-answer keepalive: 2s quiet -> ping -> 3s answer (5s drop). */
export const DIRECT_WAITING_QUIET_MS = 2_000
export const DIRECT_WAITING_ANSWER_MS = 3_000

/** Relay waiting-for-request-answer keepalive: 3s quiet -> ping -> +2s compare (5s) -> 6s answer (9s drop). */
export const RELAY_WAITING_QUIET_MS = 3_000
export const RELAY_WAITING_EARLY_COMPARE_MS = 2_000
export const RELAY_WAITING_ANSWER_MS = 6_000

/**
 * A device pings first, so on an idle connection one ping about every 10 s, and its answer, are all
 * that moves; the host pings only when its device has gone quiet longer.
 */
export const DEVICE_KEEPALIVE: KeepaliveTimings = {
  quietMs: 10_000,
  answerMs: 5_000,
  waitingQuietMs: DIRECT_WAITING_QUIET_MS,
  waitingAnswerMs: DIRECT_WAITING_ANSWER_MS,
}

export const DEVICE_RELAY_KEEPALIVE: KeepaliveTimings = {
  quietMs: 10_000,
  answerMs: 5_000,
  waitingQuietMs: RELAY_WAITING_QUIET_MS,
  waitingAnswerMs: RELAY_WAITING_ANSWER_MS,
  waitingEarlyCompareMs: RELAY_WAITING_EARLY_COMPARE_MS,
}

export const HOST_KEEPALIVE: KeepaliveTimings = { quietMs: 15_000, answerMs: 5_000 }

/** Whether `value` is a ping or a pong, which only the connection reads. */
export function keepaliveMessage(value: unknown): 'ping' | 'pong' | null {
  const type = (value as { type?: unknown } | null)?.type
  return type === 'ping' || type === 'pong' ? type : null
}

export interface KeepaliveOptions extends KeepaliveTimings {
  ping(): void
  /** Nothing came within `answerMs` of a ping: the connection is to be ended. */
  silent(): void
  /**
   * Called once per waiting-request ping if nothing arrived within `waitingEarlyCompareMs` of the
   * ping, allowing a non-destructive background path compare before `waitingAnswerMs` expires.
   */
  earlyCompare?(): void
  now?: () => number
}

/**
 * Watches one connection. Hearing something only notes the time, so a busy connection costs no
 * timer; the one timer checks what was heard since the ping, so a timer that fires late, as in a
 * background tab, can only notice a silence later, never end a connection that answered.
 */
export class Keepalive {
  private heardAt: number
  private pingedAt: number | null = null
  private pingAnswerMs = 0
  private pingEarlyCompareMs: number | null = null
  private earlyCompared = false
  private waiting = false
  private waitingSince: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(private readonly options: KeepaliveOptions) {
    this.heardAt = this.now()
    this.schedule(options.quietMs)
  }

  /** True while a ping is outstanding and nothing has been heard since it was sent. */
  get pingPending(): boolean {
    return this.pingedAt !== null
  }

  /** Something came from the other side. */
  heard(): void {
    this.heardAt = this.now()
    if (this.pingedAt !== null) {
      this.pingedAt = null
      this.pingEarlyCompareMs = null
      this.earlyCompared = false
    }
  }

  /** Switches between idle keepalive and shorter waiting-for-request-answer keepalive timings. */
  setWaiting(waiting: boolean): void {
    if (this.waiting === waiting) return
    this.waiting = waiting
    if (!waiting) {
      this.waitingSince = null
      return
    }
    const now = this.now()
    this.waitingSince = now
    if (this.stopped || this.pingPending) return
    const nextAt = this.nextPingAt()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.schedule(nextAt - now)
  }

  /**
   * Pings now unless a ping is out, as after the network changed under the connection; silence
   * then ends it as after any ping.
   */
  pingNow(): void {
    if (this.stopped || this.pingPending) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.sendPing(this.now())
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private nextPingAt(): number {
    const idleAt = this.heardAt + this.options.quietMs
    if (!this.waiting || this.options.waitingQuietMs === undefined) return idleAt
    const base = Math.max(this.heardAt, this.waitingSince ?? this.heardAt)
    return Math.min(idleAt, base + this.options.waitingQuietMs)
  }

  private sendPing(now: number): void {
    const answerMs =
      this.waiting && this.options.waitingAnswerMs !== undefined
        ? this.options.waitingAnswerMs
        : this.options.answerMs
    const earlyMs =
      this.waiting &&
      this.options.earlyCompare !== undefined &&
      this.options.waitingEarlyCompareMs !== undefined &&
      this.options.waitingEarlyCompareMs > 0 &&
      this.options.waitingEarlyCompareMs < answerMs
        ? this.options.waitingEarlyCompareMs
        : null
    this.pingedAt = now
    this.pingAnswerMs = answerMs
    this.pingEarlyCompareMs = earlyMs
    this.earlyCompared = false
    this.options.ping()
    if (this.stopped) return
    this.schedule(this.pingedAt === null ? this.nextPingAt() - this.now() : (earlyMs ?? answerMs))
  }

  private schedule(ms: number): void {
    if (this.stopped) return
    this.timer = setTimeout(() => this.check(), Math.max(0, ms))
  }

  private check(): void {
    this.timer = null
    if (this.stopped) return
    const now = this.now()
    if (this.pingedAt !== null) {
      const elapsed = now - this.pingedAt
      if (elapsed >= this.pingAnswerMs) return this.options.silent()
      if (
        this.pingEarlyCompareMs !== null &&
        !this.earlyCompared &&
        elapsed >= this.pingEarlyCompareMs
      ) {
        this.earlyCompared = true
        this.options.earlyCompare?.()
        if (this.stopped) return
      }
      if (this.pingedAt !== null) {
        const nextDue =
          this.pingEarlyCompareMs !== null && !this.earlyCompared
            ? this.pingedAt + this.pingEarlyCompareMs
            : this.pingedAt + this.pingAnswerMs
        return this.schedule(nextDue - now)
      }
    }
    const nextAt = this.nextPingAt()
    if (now < nextAt) return this.schedule(nextAt - now)
    this.sendPing(now)
  }
}
