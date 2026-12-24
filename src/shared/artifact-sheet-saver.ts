// Debounced, serialized persistence and flush controller for workbook sheet viewers.
// Flushes scheduled cell edits on mode leave, version switch, pagehide, and unmount so changes
// made inside the 900ms autosave window are never dropped, while isolating saves per version
// generation so late writes never clobber a newly loaded version or another artifact.

import { KEPT_WHOLE_CHARS } from './artifact-kept'
import {
  BOOK_KEPT_CHARS,
  type BookKept,
  type BookSaveState,
} from './artifact-runtime/workbook-sheet'

/** How long workbook edits rest before they are saved as a version. */
export const SHEET_SAVE_AFTER_MS = 900

export interface SheetLoaded {
  version: number
  text: string
}

export interface SheetSnapshot {
  text: string
  /** True when the grid's current workbook matches the baseline text semantically. */
  unchanged: boolean
}

export type SheetWriteResult =
  { ok: true; version: number } | { ok: false; code: 'conflict' | 'invalid' | 'failed' }

export type SheetKeptResolution =
  { kind: 'already-saved' } | { kind: 'patched'; text: string } | { kind: 'conflict' }

export interface SheetSaveHandlers {
  /** Reads the grid's current workbook against `baselineText`; null when the grid is unavailable. */
  readSnapshot: (baselineText: string) => SheetSnapshot | null
  /** Writes canonical workbook text as the version after `baseVersion`. */
  write: (baseVersion: number, text: string) => Promise<SheetWriteResult>
  /** Reads the artifact's latest version from the host to resolve unmount/reopen races. */
  readLatest?: () => Promise<SheetLoaded | null>
  /** Reads one version's text, null when it cannot be had now. */
  readVersion?: (version: number) => Promise<string | null>
  /** Reports save state transitions and optional kept diff spans to the host window. */
  onSaveState: (
    state: BookSaveState,
    version: number | null,
    undo: boolean,
    kept?: BookKept | null,
  ) => void
  /** Called when Undo, or Retry of an edit the grid no longer shows, puts another text in it. */
  onRestored?: (loaded: SheetLoaded) => void
}

export interface SheetSaveControllerOptions extends SheetSaveHandlers {
  /** Debounce delay in milliseconds; defaults to `SHEET_SAVE_AFTER_MS`. */
  delayMs?: number
  /** Optional semantic equality check for two canonical workbook texts. */
  sameText?: (a: string, b: string) => boolean
}

export interface SheetSaveController {
  /** Updates the live host/grid callbacks without resetting controller state. */
  setHandlers(next: Partial<SheetSaveHandlers>): void
  /** Returns the currently shown loaded/saved version and text, or null before first load. */
  shown(): SheetLoaded | null
  /**
   * Reconciles a newly loaded version from the source. Flushes any scheduled pending edits on the
   * previous version before advancing to the new version so edits are never clobbered or cross-written.
   */
  syncLoaded(loaded: SheetLoaded): 'same-version' | 'same-text' | 'load'
  /** Records a user edit in edit mode and resets the debounce timer. */
  markEdited(editable: boolean): void
  /**
   * Whether the user is typing in a cell that is still open, which no snapshot holds yet: it is
   * told as editing until the cell closes.
   */
  markTyping(open: boolean): void
  /** Flushes scheduled debounced edits immediately (idempotent, ignores resting failed drafts). */
  flushIfScheduled(): Promise<void>
  /** Flushes urgently on pagehide / unmount before the grid is disposed (idempotent). */
  flushUrgent(): Promise<void>
  /** Forces a save now (used by explicit Retry). */
  retry(): Promise<void>
  /** Cancels pending debounced edits and restores the workbook to its pre-run baseline. */
  undo(): Promise<void>
  /**
   * Reconciles a kept edit span from an earlier mount against the currently loaded version.
   * Returns `'applied'` when `applyWorkbook` loaded the patched workbook (and triggers an immediate
   * save when `kept.autoSave` is true), `'already-saved'` when the flush already landed, or
   * `'conflict'` when the host diverged.
   */
  restoreKept(
    kept: BookKept,
    options: {
      canEdit: boolean
      isHead: boolean
      applyWorkbook: (text: string) => boolean
    },
  ): 'already-saved' | 'applied' | 'conflict' | 'deferred'
  /** Marks this controller attached (safe across React StrictMode effect re-runs). */
  attach(): void
  /** Flushes any scheduled edit before marking disposed and cancelling timers. */
  dispose(): void
}

/**
 * Deterministic 64-bit (16-hex-char) non-cryptographic fingerprint of canonical workbook JSON,
 * split into two independent 32-bit FNV-1a lanes so identical target texts match cleanly across
 * unmount/reopen even for empty insertions or deletions.
 */
export function hashWorkbookText(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 ^= code & 0xff
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (code >>> 8) ^ (code & 0xff)
    h2 = Math.imul(h2, 0x01000193) ^ (i & 0xff)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

/**
 * Computes the minimal single changed span between `was` and `now` on `version`, or null when
 * unchanged or larger than `BOOK_KEPT_CHARS`; with `long`, one of any length a workbook may have.
 */
export function bookKeptOf(
  was: string,
  now: string,
  version: number,
  autoSave?: boolean,
  long = false,
): BookKept | null {
  if (was === now || !Number.isSafeInteger(version) || version < 1) return null
  let start = 0
  while (start < was.length && start < now.length && was[start] === now[start]) start++
  let end = 0
  while (
    end < was.length - start &&
    end < now.length - start &&
    was[was.length - 1 - end] === now[now.length - 1 - end]
  ) {
    end++
  }
  const before = was.slice(start, was.length - end)
  const after = now.slice(start, now.length - end)
  const cut = before.length > BOOK_KEPT_CHARS || after.length > BOOK_KEPT_CHARS
  if (cut && (!long || after.length > KEPT_WHOLE_CHARS)) return null
  return {
    version,
    at: start,
    was: cut ? '' : before,
    now: after,
    ...(cut && { cut: before.length }),
    hash: hashWorkbookText(now),
    ...(autoSave !== undefined && { autoSave }),
  }
}

/**
 * Applies a kept edit span against `loaded` (`version` + canonical `text`):
 * - `'already-saved'` when `loaded.text` already matches `kept.hash` (unmount flush landed)
 * - `'patched'` when `loaded.version === kept.version` and the span matches cleanly
 * - `'conflict'` when the host diverged to different content
 */
export function applyBookKept(loaded: SheetLoaded, kept: BookKept): SheetKeptResolution {
  if (hashWorkbookText(loaded.text) === kept.hash) {
    return { kind: 'already-saved' }
  }
  if (
    loaded.version === kept.version &&
    kept.at <= loaded.text.length &&
    loaded.text.startsWith(kept.was, kept.at)
  ) {
    const end = kept.at + (kept.cut ?? kept.was.length)
    const text = loaded.text.slice(0, kept.at) + kept.now + loaded.text.slice(end)
    if (hashWorkbookText(text) === kept.hash) {
      return { kind: 'patched', text }
    }
  }
  return { kind: 'conflict' }
}

/** How many versions after the one an edit was made on are searched for it. */
const LANDED_VERSIONS = 10

const isUnsaved = (state: BookSaveState | null): boolean =>
  state === 'failed' || state === 'conflict' || state === 'refused'

export function createSheetSaveController(
  options: SheetSaveControllerOptions,
): SheetSaveController {
  const delayMs = options.delayMs ?? SHEET_SAVE_AFTER_MS
  const sameText = options.sameText ?? ((a: string, b: string) => a === b)
  let handlers: SheetSaveHandlers = {
    readSnapshot: options.readSnapshot,
    write: options.write,
    readLatest: options.readLatest,
    readVersion: options.readVersion,
    onSaveState: options.onSaveState,
    onRestored: options.onRestored,
  }

  let shownState: SheetLoaded | null = null
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduled = false
  let busy = false
  let again = false
  let inFlight: Promise<void> | null = null
  let inFlightText: string | null = null
  let inFlightGeneration: number | null = null
  // Cached text captured from edits or urgent flushes so unmount / version switch can still save
  // even after the grid is disposed or reloaded with another version.
  let pendingText: string | null = null
  let pendingKept: BookKept | null = null
  // An edit that did not save and that the grid does not show, since it was made on a version
  // before the one shown. It is told as unsaved until Retry writes it.
  let stranded: BookKept | null = null
  // Drafts waiting for the write in flight, oldest first: at most one per generation, each with the
  // version it was made on.
  let queued: Array<{ base: SheetLoaded; text: string; generation: number }> = []
  let before: SheetLoaded | null = null
  let saveState: BookSaveState | null = null
  let savedVersion: number | null = null
  let typing = false
  let disposed = false

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function reportSave(
    next: BookSaveState,
    version: number | null,
    undo: boolean,
    kept?: BookKept | null,
  ): void {
    if (stranded) {
      kept = stranded
      if (next === 'saved') {
        next = 'conflict'
        version = null
        undo = false
      }
    }
    saveState = next
    if (!disposed) handlers.onSaveState(next, version, undo, kept)
    if (typing && next === 'saved') reportSave('editing', null, false)
  }

  function markTyping(open: boolean): void {
    if (disposed || !shownState || typing === open) return
    typing = open
    if (open) {
      if (saveState !== 'editing') reportSave('editing', null, false)
    } else if (!scheduled && !busy && saveState === 'editing') {
      reportSave('saved', savedVersion ?? shownState.version, !!before)
    }
  }

  function readDirtySnapshot(baseline: SheetLoaded): { text: string; unchanged: boolean } | null {
    const live = handlers.readSnapshot(baseline.text)
    if (live) return live
    if (pendingText !== null) {
      return { text: pendingText, unchanged: sameText(baseline.text, pendingText) }
    }
    return null
  }

  function unqueue(writeGen: number): void {
    queued = queued.filter((draft) => draft.generation !== writeGen)
  }

  /** Writes what waited for the write that just ended: queued drafts first, then newer edits. */
  function drain(): Promise<void> {
    for (let next = queued.shift(); next; next = queued.shift()) {
      const current = next.generation === generation
      const base = current && shownState ? shownState : next.base
      if (sameText(base.text, next.text)) continue
      return startWrite(base, next.text, next.generation, { silent: !current || disposed })
    }
    if (!again) return Promise.resolve()
    again = false
    return disposed ? Promise.resolve() : flushInternal({ force: true })
  }

  function startWrite(
    base: SheetLoaded,
    text: string,
    writeGen: number,
    optionsArg: { silent?: boolean } = {},
  ): Promise<void> {
    busy = true
    inFlightText = text
    inFlightGeneration = writeGen
    if (writeGen === generation) before ??= base
    if (!optionsArg.silent && writeGen === generation) {
      reportSave('saving', null, false)
    }

    const promise = (async () => {
      let result: SheetWriteResult
      try {
        result = await handlers.write(base.version, text)
      } catch {
        result = { ok: false, code: 'failed' }
      }

      if (!result.ok && result.code === 'conflict' && handlers.readLatest) {
        // When an unmount flush and an immediate reopen race, the host may already hold our exact
        // workbook text under the newer version; treat that as saved instead of a false conflict.
        const latest = await handlers.readLatest().catch(() => null)
        if (latest && (latest.text === text || sameText(latest.text, text))) {
          result = { ok: true, version: latest.version }
        }
      }

      busy = false
      inFlight = null
      inFlightText = null
      inFlightGeneration = null

      if (result.ok) {
        const nextLoaded: SheetLoaded = { version: result.version, text }
        if (writeGen === generation) {
          shownState = nextLoaded
          savedVersion = result.version
          if (pendingText !== null && sameText(pendingText, text)) {
            pendingText = null
            pendingKept = null
          }
          if (stranded && hashWorkbookText(text) === stranded.hash) stranded = null
          reportSave('saved', result.version, true, null)
          if (pendingText !== null && (scheduled || again || queued.length > 0)) {
            // Typed on while it saved: what is newer than the version is kept as well.
            pendingKept = bookKeptOf(text, pendingText, result.version, true, true)
            reportSave('editing', null, false, pendingKept ?? undefined)
          }
        }
        for (const draft of queued) {
          if (draft.generation === writeGen) draft.base = nextLoaded
        }
        await drain()
        return
      }

      unqueue(writeGen)
      if (writeGen === generation) {
        again = false
        const code: BookSaveState =
          result.code === 'conflict' ? 'conflict' : result.code === 'invalid' ? 'refused' : 'failed'
        // Edits made while the write was in flight are newer than what it carried.
        pendingText ??= text
        pendingKept = bookKeptOf(base.text, pendingText, base.version, false, true)
        reportSave(code, null, false, pendingKept ?? undefined)
      }
      await drain()
    })()

    inFlight = promise
    return promise
  }

  function flushInternal(opts: {
    force: boolean
    urgent?: boolean
    silent?: boolean
    explicitText?: string
  }): Promise<void> {
    clearTimer()
    const base = shownState
    if (!base) {
      scheduled = false
      if (opts.force) {
        reportSave(
          saveState === 'conflict' || saveState === 'refused' ? saveState : 'failed',
          null,
          false,
          pendingKept,
        )
      }
      return inFlight ?? Promise.resolve()
    }
    if (!scheduled && !opts.force && opts.explicitText === undefined) {
      return inFlight ?? Promise.resolve()
    }

    if (busy) {
      again = true
      if (opts.urgent || opts.explicitText !== undefined) {
        const snap =
          opts.explicitText !== undefined
            ? { text: opts.explicitText, unchanged: sameText(base.text, opts.explicitText) }
            : readDirtySnapshot(base)
        if (snap) {
          pendingText = snap.text
          unqueue(generation)
          // What is in flight only stands for the grid when it was written from the same version.
          const landing = inFlightGeneration === generation ? inFlightText : null
          if (landing === null ? !snap.unchanged : !sameText(landing, snap.text)) {
            queued.push({ base, text: snap.text, generation })
            again = false
          }
        }
        scheduled = false
      }
      return inFlight ?? Promise.resolve()
    }

    const snap =
      opts.explicitText !== undefined
        ? { text: opts.explicitText, unchanged: sameText(base.text, opts.explicitText) }
        : readDirtySnapshot(base)
    scheduled = false
    if (!snap) {
      if (opts.force) {
        reportSave(
          saveState === 'conflict' || saveState === 'refused' ? saveState : 'failed',
          null,
          false,
          pendingKept,
        )
      }
      return Promise.resolve()
    }
    if (snap.unchanged) {
      pendingText = null
      pendingKept = null
      if (saveState === 'editing') {
        reportSave('saved', savedVersion ?? base.version, !!before, null)
      } else if (
        opts.force &&
        (saveState === 'failed' || saveState === 'conflict' || saveState === 'refused')
      ) {
        reportSave('saved', savedVersion ?? base.version, !!before, null)
      }
      return Promise.resolve()
    }

    pendingText = snap.text
    return startWrite(base, snap.text, generation, { silent: opts.silent })
  }

  function syncLoaded(loaded: SheetLoaded): 'same-version' | 'same-text' | 'load' {
    if (shownState && shownState.version === loaded.version) return 'same-version'
    if (shownState && shownState.text === loaded.text) {
      shownState = loaded
      return 'same-text'
    }
    if (shownState && scheduled) {
      // Flush pending edits on the previous version synchronously before the grid loads another
      // version so edits are persisted on their own base version and never clobbered.
      void flushInternal({ force: false, urgent: true, silent: true })
    }
    // The grid loads the new version over an edit that rests unsaved, which stays kept.
    if (pendingKept && !scheduled && !busy && isUnsaved(saveState)) stranded ??= pendingKept
    clearTimer()
    scheduled = false
    again = false
    pendingText = null
    pendingKept = null
    // Undo goes back to the version loaded here, never to one from before the switch.
    before = null
    generation++
    shownState = loaded
    return 'load'
  }

  function markEdited(editable: boolean): void {
    if (!editable || disposed || !shownState) return
    clearTimer()
    const snap = handlers.readSnapshot(shownState.text)
    if (!busy && snap?.unchanged) {
      scheduled = false
      pendingText = null
      pendingKept = null
      if (saveState === 'editing') {
        reportSave('saved', savedVersion ?? shownState.version, !!before, null)
      }
      return
    }
    scheduled = true
    if (snap) {
      pendingText = snap.text
      pendingKept = bookKeptOf(shownState.text, snap.text, shownState.version, true, true)
    }
    if (saveState !== 'editing' || pendingKept) {
      reportSave('editing', null, false, pendingKept ?? undefined)
    }
    timer = setTimeout(() => {
      timer = undefined
      void flushInternal({ force: false })
    }, delayMs)
  }

  function flushIfScheduled(): Promise<void> {
    return flushInternal({ force: false })
  }

  function flushUrgent(): Promise<void> {
    return flushInternal({ force: false, urgent: true, silent: true })
  }

  /** Reads the versions around the one a stranded edit was made on: its text, or that it landed. */
  async function readStranded(kept: BookKept): Promise<string | 'landed' | null> {
    const read = handlers.readVersion
    const head = shownState?.version
    if (!read || head === undefined) return null
    const last = Math.min(head, kept.version + LANDED_VERSIONS)
    for (let version = kept.version + 1; version <= last; version++) {
      const text = await read(version)
      if (text !== null && hashWorkbookText(text) === kept.hash) return 'landed'
    }
    const text = await read(kept.version)
    const resolved = text === null ? null : applyBookKept({ version: kept.version, text }, kept)
    return resolved?.kind === 'patched' ? resolved.text : null
  }

  function unstrand(): void {
    stranded = null
    if (isUnsaved(saveState) && shownState) reportSave('saved', shownState.version, !!before, null)
  }

  async function retry(): Promise<void> {
    const kept = stranded
    // An edit made since goes first.
    if (!kept || pendingText !== null || scheduled || busy) return flushInternal({ force: true })
    const text = await readStranded(kept).catch(() => null)
    if (stranded !== kept || !shownState || scheduled || busy) return
    if (text === 'landed') return unstrand()
    if (text === null) return reportSave('conflict', null, false)
    // The user asked for their own text over the newer version, which stays in the history.
    handlers.onRestored?.({ version: shownState.version, text })
    pendingText = text
    return startWrite(shownState, text, generation)
  }

  async function undo(): Promise<void> {
    // An undo that cannot run leaves the edits waiting to be saved alone.
    if (!before || !shownState || busy) return
    clearTimer()
    scheduled = false
    again = false
    pendingText = null
    pendingKept = null
    const target = before
    const baseVersion = shownState.version
    const writeGen = generation
    busy = true
    let result: SheetWriteResult
    try {
      result = await handlers.write(baseVersion, target.text)
    } catch {
      result = { ok: false, code: 'failed' }
    }
    busy = false
    if (result.ok) unqueue(writeGen)
    if (writeGen !== generation) return drain()
    if (!result.ok) {
      reportSave('failed', null, false)
      return drain()
    }
    again = false
    before = null
    savedVersion = result.version
    shownState = { version: result.version, text: target.text }
    if (!disposed) {
      handlers.onRestored?.(shownState)
      reportSave('saved', result.version, false, null)
    }
  }

  function restoreKept(
    kept: BookKept,
    restoreOptions: {
      canEdit: boolean
      isHead: boolean
      applyWorkbook: (text: string) => boolean
    },
  ): 'already-saved' | 'applied' | 'conflict' | 'deferred' {
    if (!shownState || disposed) return 'deferred'
    if (scheduled || busy) return 'deferred'
    const resolved = applyBookKept(shownState, kept)
    if (resolved.kind === 'already-saved') {
      pendingText = null
      pendingKept = null
      reportSave('saved', shownState.version, !!before, null)
      return 'already-saved'
    }
    if (!restoreOptions.isHead) return 'deferred'
    if (!kept.autoSave && !restoreOptions.canEdit) return 'deferred'
    if (resolved.kind === 'conflict') {
      const mine = { ...kept, autoSave: false }
      stranded = mine
      reportSave('conflict', null, false)
      // The last save of a window that closed may have landed unseen, with others after it.
      void readStranded(mine).then(
        (text) => {
          if (text === 'landed' && stranded === mine) unstrand()
        },
        () => {},
      )
      return 'conflict'
    }
    if (!restoreOptions.applyWorkbook(resolved.text)) {
      pendingKept = { ...kept, autoSave: false }
      reportSave('conflict', null, false, pendingKept)
      return 'conflict'
    }
    pendingText = resolved.text
    pendingKept = { ...kept, autoSave: false }
    if (kept.autoSave) {
      void flushInternal({ force: true, explicitText: resolved.text })
    } else {
      reportSave('failed', null, false, pendingKept)
    }
    return 'applied'
  }

  function attach(): void {
    disposed = false
  }

  function dispose(): void {
    if (disposed) return
    void flushUrgent()
    clearTimer()
    disposed = true
  }

  function setHandlers(next: Partial<SheetSaveHandlers>): void {
    handlers = { ...handlers, ...next }
  }

  return {
    setHandlers,
    shown: () => shownState,
    syncLoaded,
    markEdited,
    markTyping,
    flushIfScheduled,
    flushUrgent,
    retry,
    undo,
    restoreKept,
    attach,
    dispose,
  }
}
