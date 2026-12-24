// What a utility process sends main, held back while main takes nothing. A full queue to a process
// that does not read makes Chromium try again without a pause on macOS, which keeps a core busy,
// and elsewhere the messages pile up in memory. So main confirms what it took, only so much is on
// its way at once, and the rest waits here: of states only the latest.

/** Messages on their way that main has not confirmed; its queue on macOS holds 1024. */
export const PACE_WINDOW = 256
/** After how many messages main is asked to confirm; the window is a multiple of it. */
const MARK_EVERY = 64
/** Messages of one lane that wait before those it can do without are dropped. */
export const LANE_HELD = 1024

const MARK = 'flow:mark'
const ACK = 'flow:ack'

/** Main's answer to a mark, or null for any other message. */
export function flowAnswer(message: unknown): { type: string; count: number } | null {
  const count = countOf(message, MARK)
  return count === null ? null : { type: ACK, count }
}

function countOf(message: unknown, wanted: string): number | null {
  const { type, count } = (message ?? {}) as { type?: unknown; count?: unknown }
  return type === wanted && typeof count === 'number' && Number.isSafeInteger(count) ? count : null
}

export interface LaneRules {
  /** The state a message tells, whose latest is all that counts; null when each one counts. */
  key?(message: unknown): string | null
  /** Whether the message can go when too many wait; `notice` then stands for what went. */
  droppable?(message: unknown): boolean
  notice?: unknown
  /** The message the process ends with, before which everything goes out. */
  last?(message: unknown): boolean
}

export interface Lane {
  send(message: unknown): void
  /** The port closed: what waits for it goes. */
  close(): void
}

interface Waiting {
  lane: Held
  message: unknown
  key: string | null
}

interface Held {
  post(message: unknown): void
  rules: LaneRules
  states: Map<string, Waiting>
  count: number
  trimAt: number
  notice: Waiting | null
}

/** One per process: every way to main shares one queue there. */
export class PacedPort {
  private sent = 0
  private confirmed = 0
  /** What waits, oldest first, across the lanes. */
  private readonly waiting = new Set<Waiting>()

  /** `control` posts on the port main confirms on. */
  constructor(private readonly control: (message: unknown) => void) {}

  /** A port whose other end main holds. */
  lane(post: (message: unknown) => void, rules: LaneRules = {}): Lane {
    const lane: Held = { post, rules, states: new Map(), count: 0, trimAt: LANE_HELD, notice: null }
    return {
      send: (message) => this.send(lane, message),
      close: () => {
        for (const entry of this.waiting) if (entry.lane === lane) this.forget(entry)
      },
    }
  }

  /** Takes main's confirmation; false for any other message. */
  take(message: unknown): boolean {
    const count = countOf(message, ACK)
    if (count === null) return false
    if (count > this.confirmed && count <= this.sent) this.confirmed = count
    for (const entry of this.waiting) {
      if (!this.room()) break
      this.forget(entry)
      this.post(entry.lane, entry.message)
    }
    return true
  }

  private send(lane: Held, message: unknown): void {
    if (lane.rules.last?.(message)) {
      for (const entry of this.waiting) {
        this.forget(entry)
        this.post(entry.lane, entry.message)
      }
      this.post(lane, message)
    } else if (this.waiting.size === 0 && this.room()) this.post(lane, message)
    // Copied as posting does, so what the sender changes later does not show.
    else this.hold(lane, structuredClone(message))
  }

  private room(): boolean {
    return this.sent - this.confirmed < PACE_WINDOW
  }

  private post(lane: Held, message: unknown): void {
    lane.post(message)
    this.sent++
    if (this.sent % MARK_EVERY === 0) this.control({ type: MARK, count: this.sent })
  }

  private hold(lane: Held, message: unknown): Waiting {
    const key = lane.rules.key?.(message) ?? null
    const before = key === null ? undefined : lane.states.get(key)
    // The latest goes last, after what led to it.
    if (before) this.forget(before)
    const entry: Waiting = { lane, message, key }
    this.waiting.add(entry)
    lane.count++
    if (key !== null) lane.states.set(key, entry)
    if (lane.count >= lane.trimAt) this.trim(lane)
    return entry
  }

  private forget(entry: Waiting): void {
    const { lane, key } = entry
    if (!this.waiting.delete(entry)) return
    lane.count--
    if (key !== null) lane.states.delete(key)
    if (lane.notice === entry) lane.notice = null
    if (lane.count === 0) lane.trimAt = LANE_HELD
  }

  /** Drops what the lane can do without; the rest stays until main takes it. */
  private trim(lane: Held): void {
    const { droppable, notice } = lane.rules
    let dropped = false
    for (const entry of this.waiting) {
      if (entry.lane !== lane || !droppable?.(entry.message)) continue
      this.forget(entry)
      dropped = true
    }
    lane.trimAt = lane.count + LANE_HELD
    if (!dropped || notice === undefined) return
    if (lane.notice) this.forget(lane.notice)
    lane.notice = this.hold(lane, notice)
  }
}
