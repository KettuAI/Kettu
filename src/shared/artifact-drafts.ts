// The edits of artifacts that did not save, kept on this computer past the window that made them.
// Each window writes only its own; what a window that is gone left goes to the next one that opens
// the artifact.

/** The most kept for all artifacts together, by the characters of their JSON. */
export const DRAFTS_CHARS = 64 * 1024 * 1024
/** The most edits kept. */
export const DRAFTS_MAX = 200
/** How long an edit nobody came back for is kept. */
export const DRAFT_MS = 30 * 24 * 60 * 60 * 1000
/**
 * How long one must have been found too old before it goes. A wrong clock, now or when it was kept,
 * makes an edit of today look old, and this is the time to come back for it.
 */
export const DRAFT_STALE_MS = 7 * 24 * 60 * 60 * 1000

export interface DraftRow {
  key: string
  /** The window that keeps it. */
  client: string
  /** The artifact, and which of its edits it is. */
  id: string
  slot: string
  at: number
  size: number
  /** When it was first found too old, by the clock then. */
  staleAt?: number
}

/** Where drafts lie. Each call is one step: no other window's comes in between. */
export interface DraftStorage {
  rows(): Promise<DraftRow[]>
  put(row: DraftRow, draft: unknown): Promise<void>
  remove(keys: readonly string[]): Promise<void>
  /** Gives the draft at `key` to `row`, in one step; null when another window took it. */
  move(key: string, row: DraftRow): Promise<unknown>
  /** Sets, or with null clears, `staleAt` of the rows still at `keys`. */
  mark(keys: readonly string[], staleAt: number | null): Promise<void>
}

export interface Drafts {
  keep(id: string, slot: string, draft: unknown): Promise<void>
  drop(id: string, slot: string): Promise<void>
  /** Takes the artifact's edits of windows that are gone, the newest of each slot not in `held`. */
  claim(id: string, held: readonly string[]): Promise<{ slot: string; draft: unknown }[]>
  /**
   * Removes what is too old, and the oldest of what is too much, save what a window open now keeps.
   */
  prune(): Promise<void>
}

export interface DraftsOptions {
  client: string
  storage: DraftStorage
  /** The windows open now. */
  live: () => Promise<ReadonlySet<string>>
  now?: () => number
}

export function createDrafts({ client, storage, live, now = Date.now }: DraftsOptions): Drafts {
  const keyOf = (id: string, slot: string): string => `${client}\0${id}\0${slot}`

  const prune = async (): Promise<void> => {
    // The rows first: a window that kept one of them was open by then, so `live` tells of it.
    const rows = (await storage.rows()).sort((a, b) => b.at - a.at)
    const open = await live()
    // Without this window among them, the windows open are not known, and nothing goes.
    if (!open.has(client)) return
    const time = now()
    let chars = 0
    const gone: string[] = []
    const stale: string[] = []
    const fresh: string[] = []
    rows.forEach((row, i) => {
      chars += row.size
      const { key, staleAt } = row
      const kept = open.has(row.client)
      const old = !kept && time - row.at > DRAFT_MS
      // The newest stays however large it is, though not however old.
      const over = !kept && i > 0 && (i >= DRAFTS_MAX || chars > DRAFTS_CHARS)
      if (over || (old && staleAt !== undefined && time - staleAt >= DRAFT_STALE_MS)) gone.push(key)
      else if (old && (staleAt === undefined || staleAt > time)) stale.push(key)
      else if (!old && staleAt !== undefined) fresh.push(key)
    })
    if (stale.length > 0) await storage.mark(stale, time)
    if (fresh.length > 0) await storage.mark(fresh, null)
    if (gone.length > 0) await storage.remove(gone)
  }

  return {
    async keep(id, slot, draft) {
      const size = JSON.stringify(draft).length
      await storage.put({ key: keyOf(id, slot), client, id, slot, at: now(), size }, draft)
      await prune()
    },
    drop: (id, slot) => storage.remove([keyOf(id, slot)]),
    async claim(id, held) {
      const rows = (await storage.rows()).filter((row) => row.id === id && row.client !== client)
      if (rows.length === 0) return []
      const open = await live()
      const left = rows.filter((row) => !open.has(row.client)).sort((a, b) => b.at - a.at)
      const taken = new Map<string, unknown>()
      for (const row of left) {
        if (held.includes(row.slot) || taken.has(row.slot)) continue
        const mine = { ...row, key: keyOf(id, row.slot), client }
        delete mine.staleAt
        const draft = await storage.move(row.key, mine)
        if (draft != null) taken.set(row.slot, draft)
      }
      return [...taken].map(([slot, draft]) => ({ slot, draft }))
    },
    prune,
  }
}
