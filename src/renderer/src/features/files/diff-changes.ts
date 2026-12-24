// The runs of changed lines of a parsed diff: where each is in the file, and its rows on screen.

import type { FileDiffMetadata } from '@pierre/diffs'

/** One run of changed lines. */
export interface DiffChange {
  /** The first line taken out, by its number in the old file. */
  deletionStart: number
  deletions: number
  /** The first line put in, by its number in the new file. */
  additionStart: number
  additions: number
  /** The lines above it with the taken out ones counted in, as the unified view lists them. */
  top: number
}

export interface DiffChanges {
  list: DiffChange[]
  /** The lines of the whole file, counted as `top` counts them. */
  lines: number
}

export function diffChanges(fileDiff: FileDiffMetadata): DiffChanges {
  const list: DiffChange[] = []
  let removed = 0
  let end = 0
  for (const hunk of fileDiff.hunks) {
    // A side without lines is numbered by the line before it.
    const firstDeletion = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0)
    const firstAddition = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0)
    for (const block of hunk.hunkContent) {
      if (block.type !== 'change') continue
      const additionStart = firstAddition + block.additionLineIndex - hunk.additionLineIndex
      list.push({
        deletionStart: firstDeletion + block.deletionLineIndex - hunk.deletionLineIndex,
        deletions: block.deletions,
        additionStart,
        additions: block.additions,
        top: additionStart - 1 + removed,
      })
      removed += block.deletions
    }
    end = firstAddition + hunk.additionCount - 1
  }
  // A patch alone does not say how long the file goes on after its last hunk.
  return { list, lines: (fileDiff.isPartial ? end : fileDiff.additionLines.length) + removed }
}

const KINDS = [
  ['change-deletion', 'deletionStart', 'deletions'],
  ['change-addition', 'additionStart', 'additions'],
] as const

/** The first and the last row of each side of a change, as the diff draws them now. */
export function rowsOfChange(
  root: ShadowRoot,
  change: DiffChange,
): { first: HTMLElement; last: HTMLElement }[] {
  return KINDS.flatMap(([type, start, count]) => {
    if (change[count] === 0) return []
    const row = (line: number) =>
      root.querySelector<HTMLElement>(`[data-line="${line}"][data-line-type="${type}"]`)
    const first = row(change[start])
    const last = row(change[start] + change[count] - 1)
    return first && last ? [{ first, last }] : []
  })
}

/** The line number beside a changed row, which the diff draws in a column of its own. */
const numberOf = (root: ShadowRoot, { dataset: { line, lineType } }: HTMLElement) =>
  root.querySelector(`[data-column-number="${line}"][data-line-type="${lineType}"]`)

/** Frames the change the reader is on, and takes the frame off the one before. */
export function frameChange(root: ShadowRoot, change: DiffChange | null): void {
  for (const row of root.querySelectorAll('[data-current-top],[data-current-bottom]')) {
    row.removeAttribute('data-current-top')
    row.removeAttribute('data-current-bottom')
  }
  if (!change) return
  const sides = rowsOfChange(root, change)
  if (sides.length === 0) return
  // One frame around both sides in one column, and one each side by side.
  const together =
    sides.length === 2 && sides[0]!.first.parentElement === sides[1]!.first.parentElement
  for (const { first, last } of together
    ? [{ first: sides[0]!.first, last: sides[1]!.last }]
    : sides) {
    for (const part of [first, numberOf(root, first)]) part?.setAttribute('data-current-top', '')
    for (const part of [last, numberOf(root, last)]) part?.setAttribute('data-current-bottom', '')
  }
}
