/** Blocks longer than this many lines auto-collapse unless expanded by default. */
export const FOLD_OVER = 20
/** How many lines a folded block shows. */
export const FOLDED_LINES = 7

/** Counts logical lines and slices the folded prefix in one pass without splitting. */
export function inspectCodeLines(
  code: string,
  folded: boolean,
): { lineCount: number; shown: string; hidden: number } {
  const end = code.endsWith('\n') ? code.length - 1 : code.length
  let newlines = 0
  let foldCut = -1
  let pos = 0
  while (pos < end) {
    const nl = code.indexOf('\n', pos)
    if (nl === -1 || nl >= end) break
    newlines++
    if (newlines === FOLDED_LINES) foldCut = nl
    pos = nl + 1
  }
  const lineCount = newlines + 1
  if (!folded || lineCount <= FOLD_OVER) return { lineCount, shown: code, hidden: 0 }
  return {
    lineCount,
    shown: code.slice(0, foldCut),
    hidden: lineCount - FOLDED_LINES,
  }
}

/** The lines a block shows, and how many it hides, folded or not. */
export function foldLines(code: string, folded: boolean): { shown: string; hidden: number } {
  if (!folded) return { shown: code, hidden: 0 }
  const { shown, hidden } = inspectCodeLines(code, true)
  return { shown, hidden }
}

export interface CodeBlockFoldInput {
  code: string
  defaultExpand: boolean
  foldedOverride: boolean | null
  isIncomplete: boolean
}

export interface CodeBlockFoldState {
  folded: boolean
  foldable: boolean
  lineCount: number
  shown: string
  hidden: number
}

/**
 * Resolves a conversation code block's folded presentation from the user's `codeBlockExpand`
 * setting, any manual per-block toggle, and whether the fence is still streaming.
 *
 * A fence stays uncollapsed while still incomplete (`isIncomplete`), then honors `defaultExpand`
 * (folding blocks longer than `FOLD_OVER` lines when `defaultExpand` is false) unless the user
 * explicitly toggled that block.
 */
export function resolveCodeBlockFold({
  code,
  defaultExpand,
  foldedOverride,
  isIncomplete,
}: CodeBlockFoldInput): CodeBlockFoldState {
  const wantFolded = !isIncomplete && (foldedOverride ?? !defaultExpand)
  const { lineCount, shown, hidden } = inspectCodeLines(code, wantFolded)
  const foldable = !isIncomplete && lineCount > FOLD_OVER
  return {
    folded: foldable && wantFolded,
    foldable,
    lineCount,
    shown,
    hidden,
  }
}

/**
 * Computes the next per-block `foldedOverride` after a manual fold toggle. Returning a block to
 * the active default clears the override (`null`) so subsequent global setting changes apply.
 */
export function nextCodeBlockFoldOverride(
  currentFolded: boolean,
  defaultExpand: boolean,
): boolean | null {
  const nextFolded = !currentFolded
  const defaultFolded = !defaultExpand
  return nextFolded === defaultFolded ? null : nextFolded
}
