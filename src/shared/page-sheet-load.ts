// Tracks the file PageSheet should load in its iframe: an explicit file change (contents list,
// follow, or anchor) bumps the load sequence and clears any recorded in-page navigation, while
// an in-page link that already moved the iframe updates state without triggering a reload.

export interface PageSheetLoadState {
  file: string | null
  version: number
  reloads: number
  reached: string | null | undefined
  load: { file: string | null; seq: number }
}

export function createPageSheetLoadState(
  file: string | null,
  version: number,
  reloads: number,
): PageSheetLoadState {
  return {
    file,
    version,
    reloads,
    reached: undefined,
    load: { file, seq: 0 },
  }
}

export function stepPageSheetLoad(
  prev: PageSheetLoadState,
  next: { file: string | null; version: number; reloads: number },
): PageSheetLoadState {
  if (prev.file === next.file && prev.version === next.version && prev.reloads === next.reloads) {
    return prev
  }
  const fileChanged = prev.file !== next.file
  const reloadOrVersionChanged = prev.version !== next.version || prev.reloads !== next.reloads
  if (fileChanged && next.file !== prev.reached) {
    return {
      file: next.file,
      version: next.version,
      reloads: next.reloads,
      reached: undefined,
      load: { file: next.file, seq: prev.load.seq + 1 },
    }
  }
  if (reloadOrVersionChanged) {
    return {
      file: next.file,
      version: next.version,
      reloads: next.reloads,
      reached: undefined,
      load: { file: next.file, seq: prev.load.seq },
    }
  }
  return {
    file: next.file,
    version: next.version,
    reloads: next.reloads,
    reached: undefined,
    load: prev.load,
  }
}
