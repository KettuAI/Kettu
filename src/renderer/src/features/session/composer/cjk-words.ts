// Word-level movement and deletion for CJK text in the CodeMirror 6 composer.
// CodeMirror's default charCategorizer places every Han, Hiragana, and Katakana
// character into a single Word category, so Option+Backspace / Option+Arrow
// treats an entire Chinese or Japanese sentence as one group. These commands
// intercept contiguous Word runs that contain Han/Kana characters and resolve
// word boundaries with Intl.Segmenter, returning false everywhere else so
// standardKeymap handles Latin text, punctuation, line breaks, selections,
// and atomic chips.

import {
  CharCategory,
  EditorSelection,
  findClusterBreak,
  type EditorState,
  type Line,
  type SelectionRange,
} from '@codemirror/state'
import { Direction, EditorView, type Command, type KeyBinding } from '@codemirror/view'

// Han, Hiragana, and Katakana write without spaces and need dictionary/rule segmentation.
// Korean Hangul separates words with spaces and works with CodeMirror's default word motion.
const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
const KANA_SCRIPT = /[\p{Script=Hiragana}\p{Script=Katakana}]/u

const segmenters = new Map<string, Intl.Segmenter>()

export interface AtomicSpan {
  from: number
  to: number
}

function defaultLocale(text: string): string | undefined {
  if (KANA_SCRIPT.test(text)) return 'ja'
  const lang = typeof document !== 'undefined' ? document.documentElement?.lang?.trim() : ''
  if (lang) return lang
  const nav = typeof navigator !== 'undefined' ? navigator.language?.trim() : ''
  return nav || undefined
}

function getSegmenter(locale?: string): Intl.Segmenter | null {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return null
  const key = locale || ''
  let segmenter = segmenters.get(key)
  if (segmenter) return segmenter
  try {
    segmenter = new Intl.Segmenter(locale || undefined, { granularity: 'word' })
  } catch {
    segmenter = segmenters.get('') ?? new Intl.Segmenter(undefined, { granularity: 'word' })
    segmenters.set('', segmenter)
    return segmenter
  }
  segmenters.set(key, segmenter)
  return segmenter
}

function collectAtomicSpans(view: EditorView, line: Line): AtomicSpan[] {
  const spans: AtomicSpan[] = []
  for (const getter of view.state.facet(EditorView.atomicRanges)) {
    const set = getter(view)
    set.between(line.from, line.to, (from, to) => {
      if (to > from) spans.push({ from, to })
    })
  }
  return spans
}

function skipAtomic(view: EditorView, pos: number, forward: boolean): number {
  const sets = view.state.facet(EditorView.atomicRanges).map((getter) => getter(view))
  for (;;) {
    let next = pos
    for (const set of sets) {
      set.between(pos, pos, (from, to) => {
        if (from < pos && to > pos) next = forward ? to : from
      })
    }
    if (next === pos) return pos
    pos = next
  }
}

/**
 * Computes the next or previous CJK word boundary from `pos` on its current line, or null when
 * standard CodeMirror group movement/deletion should handle the step instead.
 */
export function findCjkWordBoundary(
  state: EditorState,
  pos: number,
  forward: boolean,
  mode: 'move' | 'delete',
  atoms: readonly AtomicSpan[] = [],
  locale?: string,
): number | null {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return null

  const line = state.doc.lineAt(pos)
  if (forward ? pos >= line.to : pos <= line.from) return null

  for (const atom of atoms) {
    if (atom.from < pos && pos < atom.to) return null
  }

  // Keep scanning inside the current line and strictly outside any atomic chip.
  let leftBound = line.from
  let rightBound = line.to
  for (const atom of atoms) {
    if (atom.to <= pos && atom.to > leftBound) leftBound = atom.to
    if (atom.from >= pos && atom.from < rightBound) rightBound = atom.from
  }

  const limit = forward ? rightBound : leftBound
  if (pos === limit) return null

  const categorize = state.charCategorizer(pos)
  const stepCluster = (at: number, dir: boolean): { next: number; char: string } => {
    const raw = line.from + findClusterBreak(line.text, at - line.from, dir)
    const next = dir ? Math.min(raw, rightBound) : Math.max(raw, leftBound)
    const char = line.text.slice(Math.min(at, next) - line.from, Math.max(at, next) - line.from)
    return { next, char }
  }

  let scan = pos
  if (mode === 'move') {
    // Match CodeMirror's moveByGroup: cross any adjacent whitespace before the word.
    while (scan !== limit) {
      const { next, char } = stepCluster(scan, forward)
      if (next === scan || categorize(char) !== CharCategory.Space) break
      scan = next
    }
    if (scan === limit) return null
  } else {
    // Match CodeMirror's deleteByGroup: skip a single leading ASCII space before a word,
    // while leaving multi-space runs and other whitespace to standard deletion.
    const first = stepCluster(scan, forward)
    if (first.char === ' ') {
      if (first.next === limit) return null
      const second = stepCluster(first.next, forward)
      if (categorize(second.char) === CharCategory.Space) return null
      scan = first.next
    }
  }

  // Punctuation and other non-word clusters stay on CodeMirror's default behavior.
  const adjacent = stepCluster(scan, forward)
  if (adjacent.next === scan || categorize(adjacent.char) !== CharCategory.Word) return null

  // Expand to the full contiguous Word run so Intl.Segmenter sees complete word context
  // even when the caret starts mid-word or on an adjacent Latin sub-token inside a CJK run.
  let runStart = scan
  while (runStart > leftBound) {
    const { next, char } = stepCluster(runStart, false)
    if (next === runStart || categorize(char) !== CharCategory.Word) break
    runStart = next
  }

  let runEnd = scan
  while (runEnd < rightBound) {
    const { next, char } = stepCluster(runEnd, true)
    if (next === runEnd || categorize(char) !== CharCategory.Word) break
    runEnd = next
  }

  const runText = line.text.slice(runStart - line.from, runEnd - line.from)
  if (!CJK_SCRIPT.test(runText)) return null

  const segmenter = getSegmenter(locale ?? defaultLocale(runText))
  if (!segmenter) return null

  const rel = scan - runStart
  if (!forward) {
    let target = runStart
    for (const part of segmenter.segment(runText)) {
      if (part.index < rel) target = runStart + part.index
      else break
    }
    return target
  }

  for (const part of segmenter.segment(runText)) {
    const end = part.index + part.segment.length
    if (end > rel) return runStart + end
  }
  return runEnd
}

// Fallback matching @codemirror/commands deleteByGroup for non-CJK ranges inside a multi-cursor edit.
function fallbackDeleteGroupPos(state: EditorState, pos: number, forward: boolean): number {
  const line = state.doc.lineAt(pos)
  const categorize = state.charCategorizer(pos)
  let cur = pos
  for (let cat: CharCategory | null = null; ;) {
    if (cur === (forward ? line.to : line.from)) {
      if (cur === pos && line.number !== (forward ? state.doc.lines : 1)) {
        cur += forward ? 1 : -1
      }
      break
    }
    const next = findClusterBreak(line.text, cur - line.from, forward) + line.from
    const nextChar = line.text.slice(
      Math.min(cur, next) - line.from,
      Math.max(cur, next) - line.from,
    )
    const nextCat = categorize(nextChar)
    if (cat !== null && nextCat !== cat) break
    if (nextChar !== ' ' || cur !== pos) cat = nextCat
    cur = next
  }
  return cur
}

// Fallback matching moveByGroup when a test harness passes a lightweight view without moveByGroup.
function fallbackMoveGroup(
  view: EditorView,
  range: SelectionRange,
  forward: boolean,
): SelectionRange {
  if (typeof view.moveByGroup === 'function') return view.moveByGroup(range, forward)
  const { state } = view
  const line = state.doc.lineAt(range.head)
  const categorize = state.charCategorizer(range.head)
  let cur = range.head
  let cat: CharCategory | null = null
  for (;;) {
    if (cur === (forward ? line.to : line.from)) {
      if (cur === range.head && line.number !== (forward ? state.doc.lines : 1)) {
        cur += forward ? 1 : -1
      }
      break
    }
    const next = findClusterBreak(line.text, cur - line.from, forward) + line.from
    const nextChar = line.text.slice(
      Math.min(cur, next) - line.from,
      Math.max(cur, next) - line.from,
    )
    const nextCat = categorize(nextChar)
    if (cat === null || cat === CharCategory.Space) cat = nextCat
    else if (nextCat !== cat) break
    cur = next
  }
  const skipped = skipAtomic(view, cur, forward)
  return EditorSelection.cursor(skipped, forward ? -1 : 1)
}

function ltrAtCursor(view: EditorView): boolean {
  return typeof view.textDirectionAt === 'function'
    ? view.textDirectionAt(view.state.selection.main.head) === Direction.LTR
    : true
}

function deleteCjkWord(view: EditorView, forward: boolean): boolean {
  const { state } = view
  if (state.readOnly) return false

  const targets = new Map<SelectionRange, number>()
  for (const range of state.selection.ranges) {
    if (!range.empty) continue
    const line = state.doc.lineAt(range.head)
    const target = findCjkWordBoundary(
      state,
      range.head,
      forward,
      'delete',
      collectAtomicSpans(view, line),
    )
    if (target !== null) targets.set(range, target)
  }
  if (targets.size === 0) return false

  const changes = state.changeByRange((range) => {
    let { from, to } = range
    if (from === to) {
      const cjkTarget = targets.get(range)
      let towards =
        cjkTarget !== undefined
          ? cjkTarget
          : skipAtomic(view, fallbackDeleteGroupPos(state, range.head, forward), forward)
      if (cjkTarget !== undefined) towards = skipAtomic(view, towards, forward)
      from = Math.min(from, towards)
      to = Math.max(to, towards)
    } else {
      from = skipAtomic(view, from, false)
      to = skipAtomic(view, to, true)
    }
    return from === to
      ? { range }
      : {
          changes: { from, to },
          range: EditorSelection.cursor(from, from < range.head ? -1 : 1),
        }
  })
  if (changes.changes.empty) return false

  view.dispatch(
    state.update(changes, {
      scrollIntoView: true,
      userEvent: forward ? 'delete.forward' : 'delete.backward',
    }),
  )
  return true
}

function moveCjkWord(view: EditorView, forward: boolean, extend: boolean): boolean {
  const { state } = view
  const targets = new Map<SelectionRange, number>()
  for (const range of state.selection.ranges) {
    if (!extend && !range.empty) continue
    const effectiveHead =
      extend && range.undirectional && range.head >= range.anchor !== forward
        ? range.anchor
        : range.head
    const line = state.doc.lineAt(effectiveHead)
    const target = findCjkWordBoundary(
      state,
      effectiveHead,
      forward,
      'move',
      collectAtomicSpans(view, line),
    )
    if (target !== null) targets.set(range, target)
  }
  if (targets.size === 0) return false

  const nextRanges = state.selection.ranges.map((range) => {
    if (!extend) {
      if (!range.empty) return EditorSelection.cursor(forward ? range.to : range.from)
      const target = targets.get(range)
      if (target !== undefined) return EditorSelection.cursor(target, forward ? -1 : 1)
      return fallbackMoveGroup(view, range, forward)
    }
    let active = range
    if (active.undirectional && active.head >= active.anchor !== forward) {
      active = EditorSelection.range(active.head, active.anchor)
    }
    const target = targets.get(range)
    const head =
      target !== undefined
        ? EditorSelection.cursor(target, forward ? -1 : 1)
        : fallbackMoveGroup(view, active, forward)
    return EditorSelection.range(
      active.anchor,
      head.head,
      head.goalColumn,
      head.bidiLevel || undefined,
      head.assoc,
    )
  })

  const selection = EditorSelection.create(nextRanges, state.selection.mainIndex)
  if (selection.eq(state.selection, !extend)) return false

  view.dispatch(state.update({ selection, scrollIntoView: true, userEvent: 'select' }))
  return true
}

export const deleteCjkWordBackward: Command = (view) => deleteCjkWord(view, false)
export const deleteCjkWordForward: Command = (view) => deleteCjkWord(view, true)
export const cursorCjkWordLeft: Command = (view) => moveCjkWord(view, !ltrAtCursor(view), false)
export const cursorCjkWordRight: Command = (view) => moveCjkWord(view, ltrAtCursor(view), false)
export const selectCjkWordLeft: Command = (view) => moveCjkWord(view, !ltrAtCursor(view), true)
export const selectCjkWordRight: Command = (view) => moveCjkWord(view, ltrAtCursor(view), true)

/** Keybindings registered ahead of `standardKeymap` for CJK word navigation and deletion. */
export const cjkWordKeymap: readonly KeyBinding[] = [
  {
    key: 'Mod-ArrowLeft',
    mac: 'Alt-ArrowLeft',
    run: cursorCjkWordLeft,
    shift: selectCjkWordLeft,
    preventDefault: true,
  },
  {
    key: 'Mod-ArrowRight',
    mac: 'Alt-ArrowRight',
    run: cursorCjkWordRight,
    shift: selectCjkWordRight,
    preventDefault: true,
  },
  {
    key: 'Mod-Backspace',
    mac: 'Alt-Backspace',
    run: deleteCjkWordBackward,
    preventDefault: true,
  },
  {
    key: 'Mod-Delete',
    mac: 'Alt-Delete',
    run: deleteCjkWordForward,
    preventDefault: true,
  },
]
