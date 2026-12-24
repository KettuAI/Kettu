// Notices an item that two computers keep changing back, so that they do not upload it for ever.

/** How often this computer may answer another one's version of an item within the hour. */
const MAX_ANSWERS = 5
const WINDOW_MS = 60 * 60_000

export interface Exchange {
  /** When this computer uploaded the item over another computer's version. */
  answers: number[]
  /** The change that waits to be uploaded replaces another computer's version. */
  theirs?: true
  /** Since when automatic syncs leave the item out. */
  pausedAt?: number
}

/** By item key. Only items that went back and forth lately are in it. */
export type Exchanges = Record<string, Exchange>

interface Holder {
  exchanges?: Exchanges
}

/** Notes that the item was changed here after another computer's version of it. */
export function noteAnswer(state: Holder, key: string): void {
  const exchange = ((state.exchanges ??= {})[key] ??= { answers: [] })
  exchange.theirs = true
}

export function noteUploaded(state: Holder, key: string, now: number): void {
  const exchange = state.exchanges?.[key]
  if (!exchange?.theirs) return
  delete exchange.theirs
  exchange.answers = [...exchange.answers.filter((at) => now - at < WINDOW_MS), now]
}

/** Pauses the item when uploading it would be one answer too many. Returns whether it just did. */
export function pauseIfRestless(state: Holder, key: string, now: number): boolean {
  const exchange = state.exchanges?.[key]
  if (!exchange?.theirs || exchange.pausedAt !== undefined) return false
  if (exchange.answers.filter((at) => now - at < WINDOW_MS).length < MAX_ANSWERS) return false
  exchange.pausedAt = now
  return true
}

export function isPaused(state: Holder, key: string): boolean {
  return state.exchanges?.[key]?.pausedAt !== undefined
}

/** Uploads everything again, as when the user syncs by hand. */
export function resumeAll(state: Holder): void {
  delete state.exchanges
}

/** Forgets what is long ago, and the pause of an item with nothing left to upload. */
export function tidyExchanges(state: Holder, now: number, waits: (key: string) => boolean): void {
  for (const [key, exchange] of Object.entries(state.exchanges ?? {})) {
    if (exchange.pausedAt !== undefined && !waits(key)) delete exchange.pausedAt
    const recent = exchange.answers.some((at) => now - at < WINDOW_MS)
    if (!recent && !exchange.theirs && exchange.pausedAt === undefined) {
      delete state.exchanges![key]
    }
  }
}

export function pausedKeys(state: Holder): string[] {
  return Object.keys(state.exchanges ?? {}).filter((key) => isPaused(state, key))
}

interface WrittenItem {
  record: { checksum: string | null; deleted: boolean }
  pendingApply?: unknown
  pendingUpload?: boolean
  gated?: boolean
  conflictHold?: boolean
  /**
   * What this computer made of the version it was given, when that is not the same: a difference
   * that was not made by the user and is not sent back.
   */
  writtenChecksum?: string
}

/** Notes which of the items that were just applied read differently here from how they came. */
export function noteWritten(
  entries: Iterable<{ entry: WrittenItem | undefined; checksum: string | null }>,
): void {
  for (const { entry, checksum } of entries) {
    if (!entry || checksum === null || entry.record.deleted) continue
    if (entry.pendingApply || entry.pendingUpload || entry.gated || entry.conflictHold) continue
    if (checksum !== entry.record.checksum) entry.writtenChecksum = checksum
  }
}
