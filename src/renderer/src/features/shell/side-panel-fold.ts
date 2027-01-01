/** Where a drag of the side panel's divider puts the content beside it. */
export interface EdgePlace {
  contentPx: number
  opacity: number
}

/** How long the content takes to fold away, or to come back, once the drag passes the threshold. */
const FOLD_MS = 200

/** What is left of the content's opacity where one more pixel folds it. */
const FOLD_EDGE_OPACITY = 0.4

/**
 * The content's place for a pointer at `rawPx`. Its width stops at `minWidth` and it fades from
 * there on, so the fold at half of that is seen coming.
 */
export function edgePlace(rawPx: number, contentPx: number, minWidth: number): EdgePlace {
  if (contentPx === 0) return { contentPx, opacity: 0 }
  const past = Math.min(1, Math.max(0, (minWidth - rawPx) / (minWidth / 2)))
  return { contentPx, opacity: 1 - past * (1 - FOLD_EDGE_OPACITY) }
}

export interface EdgeMotion {
  /** Follows the pointer at once; a fold, and coming back from one, glides there. */
  to(place: EdgePlace): void
  /** Calls `done` now, or as the glide under way ends. */
  whenAtRest(done: () => void): void
  stop(): void
}

/**
 * Moves the divider for a drag. The fold changes the widths in every frame, as the drag itself
 * does, so what the panel shows follows it; the content holds its width meanwhile.
 */
export function createEdgeMotion(
  start: EdgePlace,
  reducedMotion: boolean,
  apply: (place: EdgePlace) => void,
): EdgeMotion {
  let shown = start
  let from = start
  let target = start
  let startedAt = 0
  let frame = 0
  let atRest: (() => void) | null = null

  const step = (now: number): void => {
    const t = Math.min(1, Math.max(0, (now - startedAt) / FOLD_MS))
    const eased = 1 - (1 - t) ** 3
    // eslint-disable-next-line kettu/one-beat -- keeps up with the display, then ends with the fold
    frame = t < 1 ? requestAnimationFrame(step) : 0
    shown = {
      contentPx: Math.round(from.contentPx + (target.contentPx - from.contentPx) * eased),
      opacity: from.opacity + (target.opacity - from.opacity) * eased,
    }
    apply(shown)
    if (frame !== 0) return
    const done = atRest
    atRest = null
    done?.()
  }

  return {
    to(place) {
      const folds = (place.contentPx === 0) !== (target.contentPx === 0)
      target = place
      if (folds && !reducedMotion) {
        from = shown
        startedAt = performance.now()
        if (frame === 0) frame = requestAnimationFrame(step)
        return
      }
      // A glide under way ends at the new place.
      if (frame !== 0) return
      shown = place
      apply(place)
    },
    whenAtRest(done) {
      if (frame === 0) done()
      else atRest = done
    },
    stop() {
      cancelAnimationFrame(frame)
      frame = 0
      atRest = null
    },
  }
}
