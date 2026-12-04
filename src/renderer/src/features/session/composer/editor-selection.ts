// Safe line-break normalization and selection clamping for the CodeMirror 6 composer.
// CodeMirror splits CRLF into single-unit line breaks in `Text`, so raw UTF-16 string lengths
// or stale caret offsets can otherwise exceed `doc.length` and throw `RangeError`.

import { Text, type ChangeSpec, type EditorState, type TransactionSpec } from '@codemirror/state'

const LINE_BREAK_SPLIT = /\r\n?|\n/

/** Normalizes CRLF and CR line breaks to LF to match CodeMirror's composer document model. */
export function normalizeLineBreaks(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

/** Clamps a selection offset into `[0, docLength]`, defaulting `NaN` to the document end. */
export function clampSelectionOffset(offset: number, docLength: number): number {
  const max = Math.max(0, Math.trunc(docLength))
  if (Number.isNaN(offset)) return max
  if (offset <= 0) return 0
  if (offset >= max) return max
  return Math.trunc(offset)
}

/**
 * Maps a UTF-16 caret offset computed against `text` (which may contain CRLF) into a valid
 * offset within `[0, docLength]` of the normalized CodeMirror document.
 */
export function mapCaretOffset(text: string, caret: number | undefined, docLength: number): number {
  const max = Math.max(0, Math.trunc(docLength))
  if (caret === undefined || Number.isNaN(caret)) return max
  if (caret <= 0) return 0
  if (caret >= text.length) return max
  const raw = Math.trunc(caret)
  if (!text.includes('\r')) return Math.min(raw, max)
  return Math.min(normalizeLineBreaks(text.slice(0, raw)).length, max)
}

/** Converts `text` into a CodeMirror `Text` document using default line-break splitting. */
export function composerDoc(text: string): Text {
  return Text.of(text.split(LINE_BREAK_SPLIT))
}

/** Builds a safe initial `{ doc, selection }` pair for `EditorState.create`. */
export function composerInitialStateConfig(
  text: string,
  caret?: number,
): { doc: Text; selection: { anchor: number } } {
  const doc = composerDoc(text)
  return {
    doc,
    selection: { anchor: mapCaretOffset(text, caret, doc.length) },
  }
}

/** Builds a full-document replacement spec with a selection clamped to the inserted `Text`. */
export function composerReplaceSpec(
  state: Pick<EditorState, 'doc' | 'toText'>,
  text: string,
  caret?: number,
): { changes: ChangeSpec; selection: { anchor: number } } {
  const insert = state.toText(text)
  return {
    changes: { from: 0, to: state.doc.length, insert },
    selection: { anchor: mapCaretOffset(text, caret, insert.length) },
  }
}

/** Builds a suggestion-acceptance transaction spec whose caret matches the inserted `Text`. */
export function composerInsertSuggestionSpec(
  state: Pick<EditorState, 'toText'>,
  suggestion: string,
): TransactionSpec {
  const insert = state.toText(suggestion)
  return {
    changes: { from: 0, insert },
    selection: { anchor: insert.length },
    scrollIntoView: true,
    userEvent: 'input.complete',
  }
}
