// Filters transient editor save status for the viewer's top-bar version slot so a no-op save that
// returns the pre-existing version number never flashes "Saved as vN".

export type BarSaveInput =
  | { state: 'pending' }
  | { state: 'saved'; version: number; edits: number }
  | { state: 'undone'; version: number }
  | { state: 'failed'; error: string; text?: string; retry?: boolean }

export interface BarSaveTrackerState {
  /** Latest artifact version observed while not saving. */
  baseVersion: number | null
  /** Baseline version captured when a save cycle entered pending/failed. */
  pendingBase: number | null
}

export function createBarSaveTracker(version: number | null): BarSaveTrackerState {
  return { baseVersion: version, pendingBase: null }
}

/**
 * Advances the save-slot tracker when an editor's save state changes.
 *
 * A `saved` or `undone` report is only surfaced when its version is strictly greater than the
 * baseline version before that edit began; otherwise the slot returns directly to the version
 * label. Capturing `pendingBase` when `pending` begins prevents a race where the host's
 * `artifacts.version` broadcast updates `currentVersion` before the editor's `saved` callback
 * arrives.
 */
export function resolveBarSave<T extends BarSaveInput>(
  prev: BarSaveTrackerState,
  save: T | null,
  currentVersion: number | null,
): { next: BarSaveTrackerState; visible: T | null } {
  if (!save) {
    return {
      next: { baseVersion: currentVersion, pendingBase: null },
      visible: null,
    }
  }
  if (save.state === 'pending') {
    const base = prev.baseVersion ?? currentVersion
    return {
      next: { baseVersion: base, pendingBase: prev.pendingBase ?? base },
      visible: save,
    }
  }
  if (save.state === 'failed') {
    const base = prev.baseVersion ?? currentVersion
    return {
      next: { baseVersion: base, pendingBase: prev.pendingBase ?? base },
      visible: save,
    }
  }
  const baseline = prev.pendingBase ?? prev.baseVersion
  if (baseline !== null && save.version <= baseline) {
    return {
      next: { baseVersion: currentVersion ?? baseline, pendingBase: null },
      visible: null,
    }
  }
  return {
    next: { baseVersion: save.version, pendingBase: null },
    visible: save,
  }
}
