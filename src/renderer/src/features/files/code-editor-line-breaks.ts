// Per-line ending tracking for CodeMirror 6 so mixed CRLF/LF/CR files keep exact physical line
// boundaries without rewriting untouched disk line endings on save, undo, redo, or disk reload.

import { invertedEffects } from '@codemirror/commands'
import {
  StateEffect,
  StateField,
  Text,
  type EditorState,
  type Extension,
  type Transaction,
} from '@codemirror/state'
import {
  applyLineBreakEdits,
  joinEditorLines,
  lineChange,
  sameLineBreaks,
  splitEditorText,
  type LineBreak,
  type LineBreakEdit,
} from './editor-text'

export interface EditorLineBreaksState {
  readonly breaks: readonly LineBreak[]
  readonly defaultBreak: LineBreak
}

interface RestoredBreak {
  readonly from: number
  readonly to: number
  readonly lineBreak: LineBreak
}

/** Replaces the tracked line-break table (used when reloading disk content). */
export const setEditorLineBreaks = StateEffect.define<EditorLineBreaksState>()

/** Restores specific line breaks by their 1-unit break span `[pos, pos + 1]` in `tr.newDoc`. */
const restoreEditorLineBreaks = StateEffect.define<readonly RestoredBreak[]>({
  map(entries, mapping) {
    const mapped: RestoredBreak[] = []
    for (const entry of entries) {
      const from = mapping.mapPos(entry.from, 1)
      const to = mapping.mapPos(entry.to, -1)
      if (to - from === 1) {
        mapped.push({ from, to, lineBreak: entry.lineBreak })
      }
    }
    return mapped.length > 0 ? mapped : undefined
  },
})

function isEndOfLineNewlineInsert(
  oldDoc: Text,
  fromA: number,
  toA: number,
  startLine: number,
  inserted: Text,
): boolean {
  return (
    fromA === toA &&
    inserted.lines > 1 &&
    startLine < oldDoc.lines &&
    fromA === oldDoc.line(startLine).to &&
    inserted.line(1).text === ''
  )
}

function isEmptyFollowingLineDelete(
  oldDoc: Text,
  fromA: number,
  toA: number,
  startLine: number,
  endLine: number,
  inserted: Text,
): boolean {
  if (endLine !== startLine + 1 || inserted.lines !== 1 || inserted.length !== 0) return false
  if (endLine >= oldDoc.lines) return false
  const first = oldDoc.line(startLine)
  const second = oldDoc.line(endLine)
  return fromA === first.to && toA === second.from && second.length === 0
}

function extractLineBreakEdits(tr: Transaction): LineBreakEdit[] {
  const oldDoc = tr.startState.doc
  const edits: LineBreakEdit[] = []
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const startLine = oldDoc.lineAt(fromA).number
    const endLine = oldDoc.lineAt(toA).number
    const insertedBreaks = inserted.lines - 1
    const keepTrailingBreak = isEndOfLineNewlineInsert(oldDoc, fromA, toA, startLine, inserted)
    const dropNextBreak = isEmptyFollowingLineDelete(
      oldDoc,
      fromA,
      toA,
      startLine,
      endLine,
      inserted,
    )
    edits.push({ startLine, endLine, insertedBreaks, keepTrailingBreak, dropNextBreak })
  })
  return edits
}

function applyRestoredBreaks(
  breaks: readonly LineBreak[],
  doc: Text,
  effects: readonly StateEffect<unknown>[],
): readonly LineBreak[] {
  let mutable: LineBreak[] | null = null
  for (const effect of effects) {
    if (!effect.is(restoreEditorLineBreaks)) continue
    for (const entry of effect.value) {
      if (entry.from < 0 || entry.to !== entry.from + 1 || entry.to > doc.length) continue
      const line = doc.lineAt(entry.from)
      if (line.to !== entry.from || line.number >= doc.lines) continue
      const index = line.number - 1
      const current = mutable ? mutable[index] : breaks[index]
      if (current === entry.lineBreak) continue
      if (!mutable) mutable = breaks.slice()
      mutable[index] = entry.lineBreak
    }
  }
  return mutable ?? breaks
}

const lineBreaksField = StateField.define<EditorLineBreaksState>({
  create: (state) => ({
    breaks: Array.from({ length: Math.max(0, state.doc.lines - 1) }, () => '\n'),
    defaultBreak: '\n',
  }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setEditorLineBreaks)) return effect.value
    }
    let breaks = value.breaks
    if (tr.docChanged) {
      breaks = applyLineBreakEdits(breaks, value.defaultBreak, extractLineBreakEdits(tr))
    }
    if (tr.effects.length > 0) {
      breaks = applyRestoredBreaks(breaks, tr.newDoc, tr.effects)
    }
    return breaks === value.breaks ? value : { breaks, defaultBreak: value.defaultBreak }
  },
})

function invertLineBreaks(tr: Transaction): readonly StateEffect<unknown>[] {
  const tracked = tr.startState.field(lineBreaksField, false)
  if (!tracked) return []
  const oldDoc = tr.startState.doc
  const oldBreaks = tracked.breaks
  const byPos = new Map<number, LineBreak>()

  const recordIndex = (index: number): void => {
    if (index < 0 || index >= oldBreaks.length) return
    const pos = oldDoc.line(index + 1).to
    if (!byPos.has(pos)) byPos.set(pos, oldBreaks[index]!)
  }

  if (tr.docChanged) {
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const startLine = oldDoc.lineAt(fromA).number
      const endLine = oldDoc.lineAt(toA).number
      const startIdx = startLine - 1
      const endIdx = endLine - 1
      for (let i = startIdx; i < endIdx; i++) recordIndex(i)
      if (isEndOfLineNewlineInsert(oldDoc, fromA, toA, startLine, inserted)) {
        recordIndex(startIdx)
      }
      if (isEmptyFollowingLineDelete(oldDoc, fromA, toA, startLine, endLine, inserted)) {
        recordIndex(endIdx)
      }
    })
  }

  if (tr.effects.length > 0) {
    const invDesc = tr.changes.invertedDesc
    for (const effect of tr.effects) {
      if (!effect.is(restoreEditorLineBreaks)) continue
      for (const entry of effect.value) {
        const oldFrom = invDesc.mapPos(entry.from, 1)
        const oldTo = invDesc.mapPos(entry.to, -1)
        if (oldTo - oldFrom !== 1 || oldFrom < 0 || oldTo > oldDoc.length) continue
        const line = oldDoc.lineAt(oldFrom)
        if (line.to === oldFrom && line.number < oldDoc.lines) {
          recordIndex(line.number - 1)
        }
      }
    }
  }

  if (byPos.size === 0) return []
  const restored: RestoredBreak[] = []
  for (const [from, lineBreak] of byPos) {
    restored.push({ from, to: from + 1, lineBreak })
  }
  return [restoreEditorLineBreaks.of(restored)]
}

/** Extension tracking per-line disk line endings across edits, undo, redo, and disk reloads. */
export function createLineBreaksExtension(initial: EditorLineBreaksState): Extension {
  return [
    lineBreaksField.init(() => ({
      breaks: initial.breaks,
      defaultBreak: initial.defaultBreak,
    })),
    invertedEffects.of(invertLineBreaks),
  ]
}

/** Returns the current per-line breaks tracked on `state`, or an empty list when untracked. */
export function editorLineBreaks(state: EditorState): readonly LineBreak[] {
  return state.field(lineBreaksField, false)?.breaks ?? []
}

/** Serializes `state` to disk text using tracked per-line breaks, falling back to `sliceDoc()`. */
export function serializeEditorState(state: EditorState): string {
  const tracked = state.field(lineBreaksField, false)
  if (!tracked) return state.sliceDoc()
  return joinEditorLines(state.doc.toJSON(), tracked.breaks, tracked.defaultBreak)
}

/** Whether `state` differs from its saved `baseDoc` and `baseBreaks` snapshot. */
export function isEditorStateDirty(
  state: EditorState,
  baseDoc: Text,
  baseBreaks?: readonly LineBreak[],
): boolean {
  if (!state.doc.eq(baseDoc)) return true
  const tracked = state.field(lineBreaksField, false)
  if (!tracked || !baseBreaks) return false
  return !sameLineBreaks(tracked.breaks, baseBreaks)
}

/** Computes the minimal change and line-break effect to reload `doc` from `diskText`. */
export function createReloadSpec(
  doc: Text,
  diskText: string,
): {
  changes?: { from: number; to: number; insert: Text }
  effect: StateEffect<EditorLineBreaksState>
} {
  const parsed = splitEditorText(diskText)
  const change = lineChange(doc.toJSON(), parsed.lines)
  return {
    ...(change && {
      changes: {
        from: change.from,
        to: change.to,
        insert: Text.of(change.insert.length ? change.insert : ['']),
      },
    }),
    effect: setEditorLineBreaks.of({ breaks: parsed.breaks, defaultBreak: parsed.defaultBreak }),
  }
}
