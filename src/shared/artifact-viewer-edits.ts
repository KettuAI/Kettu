// The edits one window's artifact editors hold that are in no version yet, whether an editor is
// mounted, just left with its save on its way, or left with a save that failed. The window tells
// the artifact's host while there are some, and saves them when asked, waiting a few seconds.

import type { EditsUnsaved } from './artifact-edits'

export interface EditSource {
  artifactId: string
  /** Whether it holds edits that are in no version, a save of them under way included. */
  pending: () => boolean
  /** Saves them now; resolves true once all are in a version. */
  save: () => Promise<boolean>
}

export interface ViewerEditsOptions {
  /** Whether edits of an editor that is gone are kept in the window, not saved. */
  kept: (artifactId: string) => boolean
  /** The artifact began or stopped holding edits. */
  tell: (artifactId: string, pending: boolean) => void
  /** The longest a save is waited for. */
  waitMs: number
}

export interface ViewerEditsTracker {
  register(source: EditSource): () => void
  /** Counts a save that outlives its editor, until it settles. */
  track(artifactId: string, save: Promise<boolean>): void
  /** Looks again whether the artifact holds edits, and says so when that changed. */
  changed(artifactId: string): void
  isPending(artifactId: string): boolean
  /** The artifacts said to hold edits now. */
  told(): string[]
  /** Saves every edit of the artifact: null once all are saved, or why some are not. */
  save(artifactId: string): Promise<EditsUnsaved | null>
}

export function createViewerEdits({ kept, tell, waitMs }: ViewerEditsOptions): ViewerEditsTracker {
  const sources = new Set<EditSource>()
  const tracked = new Map<string, Set<Promise<boolean>>>()
  const told = new Set<string>()

  const pendingOf = (id: string): EditSource[] =>
    [...sources].filter((source) => source.artifactId === id && source.pending())

  const isPending = (id: string): boolean => tracked.has(id) || kept(id) || pendingOf(id).length > 0

  const changed = (id: string): void => {
    const pending = isPending(id)
    if (pending === told.has(id)) return
    if (pending) told.add(id)
    else told.delete(id)
    tell(id, pending)
  }

  const saveAll = async (id: string): Promise<EditsUnsaved | null> => {
    const saves = [
      ...pendingOf(id).map((source) => source.save().catch(() => false)),
      ...(tracked.get(id) ?? []),
    ]
    const saved = await Promise.all(saves)
    return saved.includes(false) || kept(id) ? 'failed' : null
  }

  return {
    register(source) {
      sources.add(source)
      changed(source.artifactId)
      return () => {
        sources.delete(source)
        // What the editor keeps or tracks as it goes is known once all its cleanups ran.
        queueMicrotask(() => changed(source.artifactId))
      }
    },
    track(id, save) {
      const settled = save.catch(() => false)
      let saves = tracked.get(id)
      if (!saves) {
        saves = new Set()
        tracked.set(id, saves)
      }
      const mine = saves
      mine.add(settled)
      changed(id)
      void settled.then(() => {
        mine.delete(settled)
        if (mine.size === 0 && tracked.get(id) === mine) tracked.delete(id)
        changed(id)
      })
    },
    changed,
    isPending,
    told: () => [...told],
    save(id) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve('no_answer'), waitMs)
        void saveAll(id).then((unsaved) => {
          clearTimeout(timer)
          resolve(unsaved)
          changed(id)
        })
      })
    },
  }
}

export type FrameSaveState = 'editing' | 'saving' | 'saved' | 'failed' | 'conflict' | 'refused'

/**
 * How long a frame's `saved` must stand: one that typed on while it saved reports the next save
 * right behind it.
 */
const FRAME_SETTLE_MS = 50

/** What an earlier frame left: a save on its way, one that failed, or nothing. */
export type FrameLeft = 'saving' | 'failed' | null

export interface FrameEdits extends Pick<EditSource, 'pending' | 'save'> {
  /** Sets what has the frame save now, as Retry on its save chip does. */
  retryWith(retry: () => void): void
  /** What the frame says of its save; `held` whether it still has changes to save, if it says. */
  report(state: FrameSaveState, held?: boolean): void
  /** The frame loads again, or is gone. */
  reset(): void
}

/** The edits a document's, a deck's or a sheet's frame holds, as its reports tell. */
export function createFrameEdits(left: () => FrameLeft): FrameEdits {
  let state: FrameSaveState | null = null
  let retry = (): void => {}
  let settling: ReturnType<typeof setTimeout> | undefined
  const waiting = new Set<(saved: boolean) => void>()

  const finish = (saved: boolean): void => {
    clearTimeout(settling)
    for (const resolve of [...waiting]) resolve(saved)
    waiting.clear()
  }

  return {
    retryWith(next) {
      retry = next
    },
    report(next, held) {
      clearTimeout(settling)
      if (next === 'editing' || next === 'saving') state = next
      else if (next !== 'saved') {
        // A change refused outright is gone from the frame, so it is said once and blocks nothing.
        state = held === false ? 'saved' : next
        finish(false)
      } else if (held) state = 'editing'
      else {
        state = 'saved'
        settling = setTimeout(() => finish(true), FRAME_SETTLE_MS)
      }
    },
    reset() {
      state = null
      finish(false)
    },
    pending: () => (state !== null && state !== 'saved') || left() !== null,
    save() {
      if (state === null || state === 'saved') {
        const was = left()
        // The frame saves what the one before it left once it has loaded, without being asked.
        if (was !== 'saving') return Promise.resolve(was === null)
      }
      const saved = new Promise<boolean>((resolve) => waiting.add(resolve))
      if (state !== null && state !== 'saved') retry()
      return saved
    },
  }
}
