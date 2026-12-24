// The diffs of a thread in a find. `@pierre/diffs` draws each one in a shadow root of its own, late
// and again as it is highlighted, themed or laid out anew, where neither the text walk of the
// thread nor its styles and its mutation observer reach.

/** The element whose shadow root holds a diff: the library's DIFFS_TAG_NAME, which would load it. */
export const DIFF_SELECTOR = 'diffs-container'

// The colors `:root::highlight()` in styles/session/tool-calls.css gives the rest of the thread. A
// browser in which highlights do not inherit takes none of them into a shadow root.
const MARKS = `
::highlight(find-match) {
  background-color: var(--mark);
}
::highlight(find-current) {
  background-color: color-mix(in srgb, var(--attention-dot) 45%, transparent);
}`

let sheet: CSSStyleSheet | null = null

function takeMarks(root: ShadowRoot): void {
  if (!sheet) {
    sheet = new CSSStyleSheet()
    sheet.replaceSync(MARKS)
  }
  if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets.push(sheet)
}

/** Has `observer` told of what the diffs inside `entry` draw, and their roots paint the marks. */
export function watchDiffs(entry: Element, observer: MutationObserver | null): void {
  for (const { shadowRoot } of entry.querySelectorAll(DIFF_SELECTOR)) {
    if (!shadowRoot) continue
    takeMarks(shadowRoot)
    observer?.observe(shadowRoot, { childList: true, subtree: true, characterData: true })
  }
}

const isDrawn = (diff: Element | null): boolean => !!diff?.shadowRoot?.querySelector('[data-line]')

/** Whether a diff shown inside `entry` has no lines yet: its code still loads, or it is not drawn. */
export function drawsDiff(entry: Element): boolean {
  for (const block of entry.querySelectorAll('[data-diff-block]')) {
    if (!isDrawn(block.querySelector(DIFF_SELECTOR))) return true
  }
  return false
}

/**
 * The matches in the lines of `diff`, whose columns `find` looks through; the text between hunks is
 * not the file's. Side by side they go row by row, and an unchanged line, shown in both columns, is
 * one match with a range in each.
 */
export function diffMatchesOf(diff: Element, find: (column: Element) => Range[]): Range[][] {
  const columns = [...(diff.shadowRoot?.querySelectorAll('[data-content]') ?? [])]
  const found: { row: number; ranges: Range[] }[] = []
  const unchanged = new Map<string, Range[]>()
  for (const column of columns) {
    let last: Element | null = null
    let nth = 0
    for (const range of find(column)) {
      const line = range.startContainer.parentElement?.closest<HTMLElement>('[data-line]')
      if (!line) continue
      nth = line === last ? nth + 1 : 0
      last = line
      // "unified,split": the line's place in either layout.
      const row = Number(line.dataset.lineIndex?.split(',')[1])
      const ranges = [range]
      if (columns.length > 1 && line.dataset.lineType?.startsWith('context')) {
        const key = `${row}:${nth}`
        const other = unchanged.get(key)
        if (other) {
          other.push(range)
          continue
        }
        unchanged.set(key, ranges)
      }
      found.push({ row, ranges })
    }
  }
  if (columns.length > 1) found.sort((a, b) => a.row - b.row)
  return found.map(({ ranges }) => ranges)
}
