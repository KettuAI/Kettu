// Long work on a window's own thread, cut into slices so the window keeps drawing and answering.

/** How long one slice may run; the rest of a 60 Hz frame is left for drawing. */
export const SLICE_MS = 8

/** Work that stops at each `yield`, where it may be left until the next slice. */
export type Sliced<T> = Generator<void, T, void>

/** Runs the work for one slice: its result, or null when more of it is left. */
export function runSlice<T>(work: Sliced<T>, ms = SLICE_MS): { value: T } | null {
  const until = Date.now() + ms
  for (;;) {
    const step = work.next()
    if (step.done) return { value: step.value }
    if (Date.now() >= until) return null
  }
}

/**
 * Runs the work to its end, a slice at a time, and gives `done` its result: at once when it fits in
 * the first slice. The function returned stops it.
 */
export function runSliced<T>(work: Sliced<T>, done: (value: T) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const next = (): void => {
    const result = runSlice(work)
    if (result) done(result.value)
    else timer = setTimeout(next, 0)
  }
  next()
  return () => clearTimeout(timer)
}
