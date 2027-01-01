// Where the reader is in an issue's or pull request's tab: the view, the files open and chosen,
// the threads folded by hand and the place last looked at. It is kept outside the tab's views, in
// a table of bounded size, so it outlives the tab's pane being taken down and drawn again.

/** A file of the change, or (elsewhere) the conversations on no file listed. */
export type Picked = { kind: 'file'; path: string } | { kind: 'elsewhere' }

/** A jump from the conversation to a thread of the diff, waiting to be seen there. */
export interface PendingJump {
  /** The thread's path, as the conversation names it; the views find the file it is. */
  path: string
  threadId: string | null
  /** Tells one jump from the next, even to the same place or from another tab. */
  seq: number
}

/** A line of the diff, by its number and its side as the diff draws them. */
export interface AnchorLine {
  number: string
  type: string
}

/**
 * What the reader was looking at, so another layout can show the same: a thread, else a line,
 * else the file's head, with how far below the top of what can be read it was.
 */
export interface ReadingAnchor {
  /** The reading state it belongs to; one of another pull request or account is ignored. */
  scope: string
  /** The file, or null for the conversations on no file listed. */
  path: string | null
  threadId: string | null
  line: AnchorLine | null
  /** The anchor's top below the top of what can be read, in pixels. */
  offset: number
  /** The layout it was taken in. */
  layout: 'list' | 'split'
}

export interface ReadingState {
  scope: string
  /** The view shown, by the name the tab gives it; null until the reader picks one. */
  view: string | null
  /** The file chosen last, in the split layout or by opening it in the list. */
  picked: Picked | null
  /** The split layout chose it, so the list opens it too when it shows again. */
  pickedInSplit: boolean
  openPaths: ReadonlySet<string>
  elsewhereOpen: boolean
  /** Threads unfolded or folded by hand, by id; the rest fold as their state says. */
  expanded: ReadonlyMap<string, boolean>
  jump: PendingJump | null
  /** A jump that found nothing to land on, so the view says so. */
  missed: { threadId: string; path: string } | null
  /** The one file of a change opened by itself, which happens only once. */
  singleOpened: boolean
}

export type ReadingAction =
  | { type: 'view'; view: string }
  | { type: 'toggle'; path: string }
  | { type: 'open'; paths: ReadonlySet<string> }
  | { type: 'fold'; paths: readonly string[] }
  | { type: 'pick'; picked: Picked; inSplit: boolean }
  | { type: 'elsewhere'; open: boolean }
  | { type: 'expand'; id: string; open: boolean }
  | { type: 'jump'; path: string; threadId: string | null; seq: number; view: string }
  | { type: 'show'; seq: number; to: Picked }
  | { type: 'end'; seq: number; missed: { threadId: string; path: string } | null }
  | { type: 'dismiss' }
  | { type: 'single'; path: string }
  | { type: 'listShown' }

const NONE: ReadonlySet<string> = new Set()
const NO_EXPANDED: ReadonlyMap<string, boolean> = new Map()

export function freshReading(scope: string): ReadingState {
  return {
    scope,
    view: null,
    picked: null,
    pickedInSplit: false,
    openPaths: NONE,
    elsewhereOpen: false,
    expanded: NO_EXPANDED,
    jump: null,
    missed: null,
    singleOpened: false,
  }
}

function opened(state: ReadingState, to: Picked): Partial<ReadingState> {
  if (to.kind === 'elsewhere') return { elsewhereOpen: true }
  if (state.openPaths.has(to.path)) return {}
  return { openPaths: new Set([...state.openPaths, to.path]) }
}

export function reduceReading(state: ReadingState, action: ReadingAction): ReadingState {
  switch (action.type) {
    case 'view':
      if (state.view === action.view && !state.jump) return state
      // Picking a view by hand gives up a jump still under way.
      return state.jump
        ? { ...state, view: action.view, jump: null, missed: null }
        : { ...state, view: action.view }
    case 'toggle': {
      const next = new Set(state.openPaths)
      const open = !next.delete(action.path)
      if (open) next.add(action.path)
      return {
        ...state,
        openPaths: next,
        ...(open ? { picked: { kind: 'file', path: action.path }, pickedInSplit: false } : {}),
      }
    }
    case 'open':
      return { ...state, openPaths: action.paths }
    case 'fold': {
      if (!action.paths.some((path) => state.openPaths.has(path))) return state
      const next = new Set(state.openPaths)
      for (const path of action.paths) next.delete(path)
      return { ...state, openPaths: next }
    }
    case 'pick':
      return { ...state, picked: action.picked, pickedInSplit: action.inSplit }
    case 'elsewhere':
      return { ...state, elsewhereOpen: action.open }
    case 'expand': {
      if (state.expanded.get(action.id) === action.open) return state
      const expanded = new Map(state.expanded)
      expanded.set(action.id, action.open)
      return { ...state, expanded }
    }
    case 'jump': {
      // The thread jumped to shows unfolded, whatever it was left as.
      let expanded = state.expanded
      if (action.threadId) {
        const next = new Map(state.expanded)
        next.set(action.threadId, true)
        expanded = next
      }
      return {
        ...state,
        view: action.view,
        jump: { path: action.path, threadId: action.threadId, seq: action.seq },
        expanded,
        missed: null,
      }
    }
    case 'show':
      if (state.jump?.seq !== action.seq) return state
      return { ...state, ...opened(state, action.to), picked: action.to, pickedInSplit: false }
    case 'end':
      if (state.jump?.seq !== action.seq) return state
      return { ...state, jump: null, missed: action.missed }
    case 'dismiss':
      return state.missed ? { ...state, missed: null } : state
    case 'single':
      if (state.singleOpened) return state
      return { ...state, singleOpened: true, ...opened(state, { kind: 'file', path: action.path }) }
    case 'listShown': {
      // The file the split layout chose last opens in the list, beside those open before.
      if (!state.pickedInSplit || !state.picked) return state
      return { ...state, ...opened(state, state.picked), pickedInSplit: false }
    }
  }
}

/** Whether a thread shows unfolded: as the reader left it, else unless it is resolved. */
export function threadExpanded(
  expanded: ReadonlyMap<string, boolean>,
  thread: { id: string; resolved: boolean },
): boolean {
  return expanded.get(thread.id) ?? !thread.resolved
}

/** One tab's reading, with what changes as the reader scrolls and so is never a new state. */
export interface ReadingEntry {
  /** Whose reading it is: the host read through, and the account, null while it is unknown. */
  hostId: string | null
  account: string | null
  state: ReadingState
  /** What the reader looked at last in the files; written as they scroll, read on return. */
  anchor: { current: ReadingAnchor | null }
  /** How far down each view other than the files was scrolled, by view. */
  scroll: Map<string, number>
}

/**
 * The readings of the tabs, at most `limit` of them: the one used longest ago goes first, unless
 * a tab shows it now. A reading of another account than the one asking starts over.
 */
export class ReadingMemory {
  private readonly entries = new Map<string, ReadingEntry>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private epoch = 0

  constructor(private readonly limit: number) {}

  get size(): number {
    return this.entries.size
  }

  /**
   * The reading kept under `key` for `account` on `hostId`. An unknown account takes whatever
   * is kept; a reading taken while the account was unknown becomes the first one known.
   */
  read(key: string, hostId: string | null, account: string | null): ReadingEntry {
    const kept = this.entries.get(key)
    if (kept && kept.hostId === hostId) {
      if (account === null || kept.account === account) return kept
      if (kept.account === null) {
        kept.account = account
        return kept
      }
    }
    const made: ReadingEntry = {
      hostId,
      account,
      state: freshReading(`${key}\u0000${++this.epoch}`),
      anchor: { current: null },
      scroll: new Map(),
    }
    this.entries.set(key, made)
    this.evict(key)
    return made
  }

  peek(key: string): ReadingEntry | undefined {
    return this.entries.get(key)
  }

  /** Applies `action` to the reading under `key`, and tells those who show it. */
  dispatch(key: string, action: ReadingAction): void {
    const kept = this.entries.get(key)
    if (!kept) return
    const state = reduceReading(kept.state, action)
    if (state === kept.state) return
    const next = { ...kept, state }
    this.entries.delete(key)
    this.entries.set(key, next)
    this.notify(key)
  }

  /** Listens for changes to the reading under `key`; a reading listened to is never evicted. */
  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key)
    if (!set) {
      set = new Set()
      this.listeners.set(key, set)
    }
    set.add(listener)
    const kept = this.entries.get(key)
    if (kept) {
      this.entries.delete(key)
      this.entries.set(key, kept)
    }
    return () => {
      set.delete(listener)
      if (set.size === 0 && this.listeners.get(key) === set) this.listeners.delete(key)
    }
  }

  /** Drops the reading under `key`, as when its tab closes, shown still or not. */
  drop(key: string): void {
    this.entries.delete(key)
  }

  /** Drops every reading `test` picks that no tab shows now. */
  forget(test: (key: string, entry: ReadingEntry) => boolean): void {
    for (const [key, entry] of [...this.entries]) {
      if (!this.listeners.has(key) && test(key, entry)) this.entries.delete(key)
    }
  }

  private notify(key: string): void {
    for (const listener of [...(this.listeners.get(key) ?? [])]) listener()
  }

  private evict(keep: string): void {
    if (this.entries.size <= this.limit) return
    for (const key of [...this.entries.keys()]) {
      if (this.entries.size <= this.limit) return
      if (key !== keep && !this.listeners.has(key)) this.entries.delete(key)
    }
  }
}
