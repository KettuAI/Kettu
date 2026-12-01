// Markdown ordered list auto-continuation for the CodeMirror 6 composer.
// Continues `N. ` / `N) ` items (preserving leading indentation) when inserting a newline, and
// exits the list by clearing empty markers. Always skips IME composition events so CJK candidate
// confirmation is never intercepted.

import { insertNewline } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import {
  EditorSelection,
  type EditorState,
  type Extension,
  type SelectionRange,
} from '@codemirror/state'
import { EditorView, type Command } from '@codemirror/view'

export interface OrderedListLine {
  /** Leading spaces or tabs before the list number. */
  indent: string
  /** Numeric value of the list marker. */
  number: number
  /** Delimiter character after the number (`.` or `)`). */
  delimiter: '.' | ')'
  /** Character offset within the line where item content starts (right after marker + space). */
  contentOffset: number
  /** True when nothing but whitespace follows the marker. */
  empty: boolean
}

// CommonMark limits ordered list markers to 1-9 digits followed by `.` or `)` and whitespace.
const ORDERED_LIST_RE = /^([ \t]*)(\d{1,9})([.)])([ \t])(.*)$/

const composingKeydown = new WeakMap<EditorView, boolean>()

/** True when a keyboard event belongs to an active IME composition (including legacy keyCode 229). */
export function isImeKeyEvent(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return Boolean(event.isComposing || event.keyCode === 229)
}

function isImeComposing(view: EditorView): boolean {
  return Boolean(view.composing || composingKeydown.get(view))
}

export const orderedListDomEventObservers = {
  keydown(event: KeyboardEvent, view: EditorView): void {
    composingKeydown.set(view, isImeKeyEvent(event))
  },
  keyup(_event: KeyboardEvent, view: EditorView): void {
    composingKeydown.delete(view)
  },
  compositionend(_event: CompositionEvent, view: EditorView): void {
    composingKeydown.delete(view)
  },
  blur(_event: FocusEvent, view: EditorView): void {
    composingKeydown.delete(view)
  },
}

/**
 * Observes raw keyboard and composition events ahead of keymap handlers so `insertComposerNewline`
 * can stay out of the way even when a browser emits `isComposing` or `keyCode === 229` while
 * CodeMirror's `view.composing` flag is false.
 */
export const orderedListContinuationObserver: Extension = EditorView.domEventObservers(
  orderedListDomEventObservers,
)

/** Parses a Markdown ordered list line, or returns null when the line is not an ordered list item. */
export function parseOrderedListLine(text: string): OrderedListLine | null {
  const match = ORDERED_LIST_RE.exec(text)
  if (!match) return null
  const indent = match[1]!
  const digits = match[2]!
  const delimiter = match[3] as '.' | ')'
  const separator = match[4]!
  const rest = match[5]!
  return {
    indent,
    number: Number.parseInt(digits, 10),
    delimiter,
    contentOffset: indent.length + digits.length + delimiter.length + separator.length,
    empty: rest.trim().length === 0,
  }
}

function isInsideFencedCode(state: EditorState, pos: number): boolean {
  let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, 1)
  while (node) {
    if (node.name === 'FencedCode') return true
    node = node.parent
  }
  return false
}

function orderedListRangeChange(
  state: EditorState,
  range: SelectionRange,
  clearedLines: Set<number>,
): { changes?: { from: number; to: number; insert: string }; range: SelectionRange } | null {
  const fromLine = state.doc.lineAt(range.from)
  // A selection spanning multiple lines should replace the selection with a plain newline.
  if (range.to > fromLine.to) return null

  const item = parseOrderedListLine(fromLine.text)
  if (!item) return null

  const contentStart = fromLine.from + item.contentOffset
  // Caret or selection starting before or inside the list marker splits normally without continuing.
  if (range.from < contentStart) return null

  if (isInsideFencedCode(state, fromLine.from)) return null

  if (item.empty) {
    // Exit the list by clearing the empty marker line once even if multiple carets share the line.
    if (clearedLines.has(fromLine.number)) {
      return { range: EditorSelection.cursor(fromLine.from) }
    }
    clearedLines.add(fromLine.number)
    return {
      changes: { from: fromLine.from, to: fromLine.to, insert: '' },
      range: EditorSelection.cursor(fromLine.from),
    }
  }

  const nextMarker = `${item.indent}${item.number + 1}${item.delimiter} `
  return {
    changes: { from: range.from, to: range.to, insert: state.lineBreak + nextMarker },
    // CodeMirror's Text model counts each line break as 1 offset unit regardless of lineSeparator.
    range: EditorSelection.cursor(range.from + 1 + nextMarker.length),
  }
}

/**
 * Continues or exits Markdown ordered list items on newline. Returns false when no cursor sits
 * on an eligible ordered list line, the editor is read-only, or IME composition is active.
 */
export const continueOrderedList: Command = (view) => {
  if (view.state.readOnly || isImeComposing(view)) return false

  const { state } = view
  const clearedLines = new Set<number>()
  let matched = false
  const spec = state.changeByRange((range) => {
    const change = orderedListRangeChange(state, range, clearedLines)
    if (change) {
      matched = true
      return change
    }
    return {
      changes: { from: range.from, to: range.to, insert: state.lineBreak },
      range: EditorSelection.cursor(range.from + 1),
    }
  })

  if (!matched) return false
  view.dispatch(state.update(spec, { scrollIntoView: true, userEvent: 'input' }))
  return true
}

/**
 * Composer newline command bound to Enter and Shift-Enter: continues or exits Markdown ordered
 * lists when applicable, otherwise inserts a plain newline without auto-indenting. Returns false
 * during IME composition so the IME can handle candidate confirmation undisturbed.
 */
export const insertComposerNewline: Command = (view) => {
  if (view.state.readOnly || isImeComposing(view)) return false
  if (continueOrderedList(view)) return true
  return insertNewline(view)
}
