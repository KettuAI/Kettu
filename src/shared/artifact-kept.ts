// What a document's, a deck's or a sheet's frame typed and could not save, on its way to the window
// that keeps it: how a frame sends one too long for its save reports, and what the window makes of
// both. Only a save that landed, or the user discarding it, clears what is kept.

/** The most characters a kept edit may put in: more than a version's content file may hold. */
export const KEPT_WHOLE_CHARS = 6 * 1024 * 1024
/** How often at most a frame sends a long edit again while its user types on. */
export const KEPT_EVERY_MS = 250

/** Whether `value` is a count, as of characters. */
export function isKeptLength(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

export type KeptState = 'editing' | 'saving' | 'saved' | 'failed' | 'conflict' | 'refused'

/** The part of a kept edit that is the same for every kind. */
interface Kept {
  version?: number
  autoSave?: boolean
}

export interface KeptSender<K> {
  /** Sends the edit, at once when `urgent` or none was sent lately; the last one always goes. */
  send(kept: K, urgent: boolean): void
  /** Forgets what waits: it was saved, or taken back. */
  clear(): void
  /** Whether the edits since the last `clear` go this way, so that none overtakes another. */
  active(): boolean
}

/** A frame's sender of edits too long for a save report. */
export function createKeptSender<K>(
  post: (seq: number, kept: K) => void,
  now: () => number = Date.now,
): KeptSender<K> {
  let waiting: K | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = false
  let seq = 0

  const flush = (): void => {
    clearTimeout(timer)
    timer = undefined
    if (waiting === null) return
    const kept = waiting
    waiting = null
    // By the clock, so that a frame loaded again counts on from the one before it.
    seq = Math.max(seq + 1, now())
    post(seq, kept)
    timer = setTimeout(flush, KEPT_EVERY_MS)
  }

  return {
    send(kept, urgent) {
      active = true
      waiting = kept
      if (urgent || timer === undefined) flush()
    },
    clear() {
      clearTimeout(timer)
      timer = undefined
      waiting = null
      active = false
    },
    active: () => active,
  }
}

/** Where the window keeps an artifact's edit of one kind. */
export interface KeptPlace<K> {
  /** Whether an edit that failed to save is kept. */
  holds(): boolean
  /** Keeps an edit that failed to save, in place of any before it. */
  keep(kept: K): void
  /** Keeps an edit whose frame is going while its save is on the way. */
  keepLeft(kept: K): void
  /** Forgets one kept with `keepLeft`. */
  dropLeft(): void
  /** Forgets every edit kept: it is in a version. */
  drop(): void
}

const failedState = (state: KeptState | null): boolean =>
  state === 'failed' || state === 'conflict' || state === 'refused'

/** The window's side of one frame's edits. */
export class FrameKept<K extends Kept> {
  private latest: K | null = null
  private state: KeptState | null = null
  private seq = 0
  /** The last version saved, whose edits a report still on its way may carry. */
  private saved = 0

  /** A save report; `kept` is left out for an edit too long for one, which `long` brings. */
  report(
    place: KeptPlace<K>,
    { state, version, kept }: { state: KeptState; version: number | null; kept?: K | null },
  ): void {
    this.state = state
    if (state === 'saved') {
      this.latest = null
      this.saved = Math.max(this.saved, version ?? 0)
      place.drop()
      return
    }
    // Null here is an edit an older viewer found too long to report: what it told before stays.
    if (kept) this.latest = kept
    if (failedState(state)) {
      place.dropLeft()
      if (this.latest) place.keep({ ...this.latest, autoSave: false })
    } else if (kept && place.holds()) place.keep({ ...kept, autoSave: false })
  }

  /** An edit too long for a save report, which may arrive after reports sent later. */
  long(place: KeptPlace<K>, seq: number, kept: K): void {
    if (seq <= this.seq) return
    this.seq = seq
    if (this.state === 'saved' || (kept.version ?? 0) < this.saved) return
    this.latest = kept
    if (failedState(this.state) || place.holds()) place.keep({ ...kept, autoSave: false })
  }

  /** The frame is going, or loads again: an edit it had not saved yet is kept. */
  leave(place: KeptPlace<K>): void {
    if (this.latest && (this.state === 'editing' || this.state === 'saving')) {
      place.keepLeft({ ...this.latest, autoSave: true })
    }
    this.reset()
  }

  reset(): void {
    this.latest = null
    this.state = null
  }
}
