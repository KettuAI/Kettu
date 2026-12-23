/** How far a list that opens or folds has come: its frame's height, and its opacity. */
export interface FoldState {
  height: number
  opacity: number
}

export interface FoldPart {
  /** What grows and shrinks. */
  frame: HTMLElement
  /** The list inside, which fades; it can be the frame itself. */
  list: HTMLElement | null
}

/** Where a part stands while it still glides, or null when it stands still. */
export function foldMidway({ frame, list }: FoldPart): FoldState | null {
  if (!frame.dataset['folding']) return null
  return {
    height: frame.getBoundingClientRect().height,
    opacity: list ? Number(getComputedStyle(list).opacity) : 1,
  }
}

function hold(part: FoldPart, phase: 'at' | 'glide', state: FoldState): void {
  part.frame.dataset['folding'] = phase
  part.frame.style.height = `${state.height}px`
  if (part.list) part.list.style.opacity = `${state.opacity}`
}

/** Lets a part take its own height and opacity again. */
export function releaseFold({ frame, list }: FoldPart): void {
  delete frame.dataset['folding']
  frame.style.height = ''
  if (list) list.style.opacity = ''
}

/**
 * Glides parts from one state to another together; `[data-folding]` in the styles has the timing.
 * They keep the last state until `releaseFold`. `done` is called when they have come to it, or
 * were turned around on the way.
 */
export function glideFold(
  ways: readonly { part: FoldPart; from: FoldState; to: FoldState }[],
  done: () => void,
): void {
  for (const { part, from } of ways) hold(part, 'at', from)
  // The transition needs the first state drawn before it starts.
  void ways[0]?.part.frame.offsetHeight
  for (const { part, to } of ways) hold(part, 'glide', to)
  void Promise.allSettled(
    ways.flatMap(({ part }) => part.frame.getAnimations().map((animation) => animation.finished)),
  ).then(done)
}
