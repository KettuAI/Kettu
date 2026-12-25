import { diffLinesMyers, formatGitDiffPath, type DiffLineOp } from './diff-hunks'
import { changeEntryKey, type ChangedFile, type FileDiff, type FileDiffTooLargeReason } from './git'

/** Maximum diff lines rendered inside a file row's inline preview before truncating. */
export const INLINE_DIFF_MAX_LINES = 200

/** Maximum content length of any single line accepted inside an inline diff preview. */
export const INLINE_DIFF_MAX_LINE_CHARS = 4_000

const INLINE_DIFF_CONTEXT_LINES = 3
const INLINE_DIFF_MYERS_MAX_LINES = 100_000
const INLINE_DIFF_MYERS_MAX_D = 1_500
const NO_NEWLINE_MARKER = '\\ No newline at end of file'
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

/** Specific reason why an inline diff preview could not be rendered. */
export type InlineDiffTooLargeReason = FileDiffTooLargeReason

/** Every visual state an expanded inline diff region can show. */
export type InlineDiffView =
  | { kind: 'loading' }
  | { kind: 'error'; error: string }
  | { kind: 'binary' }
  | {
      kind: 'too-large'
      reason: InlineDiffTooLargeReason
      /**
       * True when opening the full Diff tab can still render this change (for example, a <= 1 MB
       * file whose inline preview exceeded budget). False for > 1 MB files without a usable patch,
       * where the UI must offer "Open file" instead of a dead-end "Open full diff" action.
       */
      canOpenFullDiff: boolean
    }
  | { kind: 'renamed-only'; oldPath: string; path: string }
  | { kind: 'empty-added' }
  | { kind: 'empty-deleted' }
  | { kind: 'empty' }
  | {
      kind: 'diff'
      oldText: string | null
      newText: string
      /** Bounded git unified patch preserving true hunk line numbers for `@pierre/diffs`. */
      patch?: string
      /** True when rendering bounded changed hunks from a > 1 MB backend patch. */
      partial: boolean
      /** True when trailing diff lines were omitted to fit `INLINE_DIFF_MAX_LINES`. */
      truncated: boolean
      shownLines: number
      totalLines: number | null
    }

/** Visual classification for the dedicated full Diff tab (`DiffPreview`). */
export type DiffTabView =
  | { kind: 'error'; error: string }
  | { kind: 'loading' }
  | { kind: 'binary' }
  | { kind: 'too-large'; reason: FileDiffTooLargeReason }
  | { kind: 'same' }
  | { kind: 'patch'; patch: string }
  | { kind: 'full'; oldText: string | null; newText: string | null }

/** Toggles one file path's expanded state without affecting other expanded files. */
export function toggleExpandedPath(open: ReadonlySet<string>, path: string): ReadonlySet<string> {
  const next = new Set(open)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  return next
}

/** Drops expanded paths/entry keys that are no longer present in the current change list. */
export function pruneExpandedPaths(
  open: ReadonlySet<string>,
  files: readonly (Pick<ChangedFile, 'path'> & Partial<Pick<ChangedFile, 'status'>>)[],
): ReadonlySet<string> {
  if (open.size === 0) return open
  const present = new Set<string>()
  for (const file of files) {
    present.add(file.path)
    if (file.status !== undefined) {
      present.add(changeEntryKey({ path: file.path, status: file.status }))
    }
  }
  let changed = false
  for (const key of open) {
    if (!present.has(key)) {
      changed = true
      break
    }
  }
  if (!changed) return open
  const next = new Set<string>()
  for (const key of open) {
    if (present.has(key)) next.add(key)
  }
  return next
}

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function splitLinesWithEol(text: string): string[] {
  if (text === '') return []
  const lines: string[] = []
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) {
      lines.push(text.slice(start))
      break
    }
    lines.push(text.slice(start, nl + 1))
    start = nl + 1
  }
  return lines
}

function contentLengthWithoutEol(line: string): number {
  let len = line.length
  if (len > 0 && line.charCodeAt(len - 1) === 10) len--
  if (len > 0 && line.charCodeAt(len - 1) === 13) len--
  return len
}

function appendPatchOpLine(out: string[], op: DiffLineOp): void {
  const prefix = op.type === 'equal' ? ' ' : op.type === 'delete' ? '-' : '+'
  if (op.line.endsWith('\n')) {
    out.push(`${prefix}${op.line.slice(0, -1)}`)
  } else {
    out.push(`${prefix}${op.line}`)
    out.push(NO_NEWLINE_MARKER)
  }
}

/** Orders contiguous non-equal ops as deletions followed by insertions (canonical unified diff). */
function normalizeHunkOps(ops: readonly DiffLineOp[]): DiffLineOp[] {
  const normalized: DiffLineOp[] = []
  const deletes: DiffLineOp[] = []
  const inserts: DiffLineOp[] = []
  const flush = (): void => {
    for (let i = 0; i < deletes.length; i++) normalized.push(deletes[i]!)
    for (let i = 0; i < inserts.length; i++) normalized.push(inserts[i]!)
    deletes.length = 0
    inserts.length = 0
  }
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (op.type === 'equal') {
      flush()
      normalized.push(op)
    } else if (op.type === 'delete') {
      deletes.push(op)
    } else {
      inserts.push(op)
    }
  }
  flush()
  return normalized
}

interface ParsedPatchLine {
  kind: 'context' | 'delete' | 'insert'
  raw: string
  marker: string | null
}

interface ParsedPatchHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  tail: string
  lines: ParsedPatchLine[]
}

interface ParsedUnifiedPatch {
  headerLines: string[]
  hunks: ParsedPatchHunk[]
}

function parseUnifiedPatchStructure(rawPatch: string): ParsedUnifiedPatch | null {
  if (rawPatch === '') return null
  const rawLines = rawPatch.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const headerLines: string[] = []
  const hunks: ParsedPatchHunk[] = []
  let current: ParsedPatchHunk | null = null

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!
    const match = HUNK_HEADER_RE.exec(line)
    if (match) {
      current = {
        oldStart: Number(match[1]),
        oldCount: match[2] !== undefined ? Number(match[2]) : 1,
        newStart: Number(match[3]),
        newCount: match[4] !== undefined ? Number(match[4]) : 1,
        tail: match[5] ?? '',
        lines: [],
      }
      hunks.push(current)
      continue
    }
    if (!current) {
      headerLines.push(line)
      continue
    }
    if (line.startsWith('\\')) {
      const prev = current.lines[current.lines.length - 1]
      if (!prev) return null
      prev.marker = line
      continue
    }
    const prefix = line[0]
    if (prefix === ' ') {
      current.lines.push({ kind: 'context', raw: line, marker: null })
    } else if (prefix === '-') {
      current.lines.push({ kind: 'delete', raw: line, marker: null })
    } else if (prefix === '+') {
      current.lines.push({ kind: 'insert', raw: line, marker: null })
    } else {
      return null
    }
  }

  if (hunks.length === 0) return null
  return { headerLines, hunks }
}

/** True when `rawPatch` parses into at least one valid unified diff hunk. */
export function hasValidPatchHunks(rawPatch: string): boolean {
  const parsed = parseUnifiedPatchStructure(rawPatch)
  if (!parsed) return false
  return parsed.hunks.some((hunk) => hunk.lines.length > 0)
}

function serializeParsedHunk(
  out: string[],
  hunk: ParsedPatchHunk,
  keptLines: readonly ParsedPatchLine[],
): void {
  let oldCount = 0
  let newCount = 0
  for (let i = 0; i < keptLines.length; i++) {
    const kind = keptLines[i]!.kind
    if (kind === 'context') {
      oldCount++
      newCount++
    } else if (kind === 'delete') {
      oldCount++
    } else {
      newCount++
    }
  }
  const oldBoundary = hunk.oldCount === 0 ? hunk.oldStart : Math.max(0, hunk.oldStart - 1)
  const newBoundary = hunk.newCount === 0 ? hunk.newStart : Math.max(0, hunk.newStart - 1)
  const oldStart = oldCount === 0 ? oldBoundary : oldBoundary + 1
  const newStart = newCount === 0 ? newBoundary : newBoundary + 1
  out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${hunk.tail}`)
  for (let i = 0; i < keptLines.length; i++) {
    const entry = keptLines[i]!
    out.push(entry.raw)
    if (entry.marker !== null) out.push(entry.marker)
  }
}

type TruncatedPatchResult =
  | {
      kind: 'ok'
      patch: string
      truncated: boolean
      shownLines: number
      totalLines: number
    }
  | { kind: 'long-lines' }
  | { kind: 'invalid' }

/**
 * Validates and optionally bounds a git unified patch to at most `maxLines` unified hunk lines
 * while keeping valid hunk headers and faithful line numbers.
 */
export function truncateUnifiedPatch(
  rawPatch: string,
  maxLines = INLINE_DIFF_MAX_LINES,
  maxLineChars = INLINE_DIFF_MAX_LINE_CHARS,
): TruncatedPatchResult {
  const parsed = parseUnifiedPatchStructure(rawPatch)
  if (!parsed) return { kind: 'invalid' }

  let totalLines = 0
  for (let i = 0; i < parsed.hunks.length; i++) {
    totalLines += parsed.hunks[i]!.lines.length
  }
  if (totalLines === 0) return { kind: 'invalid' }

  const keptHunks: { hunk: ParsedPatchHunk; lines: readonly ParsedPatchLine[] }[] = []
  let shownLines = 0
  let truncated = false

  if (totalLines <= maxLines) {
    for (let i = 0; i < parsed.hunks.length; i++) {
      const hunk = parsed.hunks[i]!
      keptHunks.push({ hunk, lines: hunk.lines })
    }
    shownLines = totalLines
  } else {
    truncated = true
    for (let i = 0; i < parsed.hunks.length; i++) {
      const hunk = parsed.hunks[i]!
      if (shownLines + hunk.lines.length > maxLines) break
      keptHunks.push({ hunk, lines: hunk.lines })
      shownLines += hunk.lines.length
    }
    if (keptHunks.length === 0) {
      const first = parsed.hunks[0]!
      const slice = first.lines.slice(0, maxLines)
      keptHunks.push({ hunk: first, lines: slice })
      shownLines = slice.length
    }
  }

  for (let i = 0; i < keptHunks.length; i++) {
    const lines = keptHunks[i]!.lines
    for (let j = 0; j < lines.length; j++) {
      const raw = lines[j]!.raw
      // Subtract 1 for the unified diff '+', '-', or ' ' marker prefix.
      const len = contentLengthWithoutEol(raw) - 1
      if (len > maxLineChars) return { kind: 'long-lines' }
    }
  }

  if (!truncated) {
    return {
      kind: 'ok',
      patch: rawPatch,
      truncated: false,
      shownLines,
      totalLines,
    }
  }

  const out = [...parsed.headerLines]
  for (let i = 0; i < keptHunks.length; i++) {
    const item = keptHunks[i]!
    serializeParsedHunk(out, item.hunk, item.lines)
  }
  return {
    kind: 'ok',
    patch: `${out.join('\n')}\n`,
    truncated: true,
    shownLines,
    totalLines,
  }
}

function hasLongLineInDifferingRegion(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxLineChars: number,
): boolean {
  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }
  const oldEnd = oldLines.length - suffix
  const newEnd = newLines.length - suffix
  for (let i = prefix; i < oldEnd; i++) {
    if (contentLengthWithoutEol(oldLines[i]!) > maxLineChars) return true
  }
  for (let i = prefix; i < newEnd; i++) {
    if (contentLengthWithoutEol(newLines[i]!) > maxLineChars) return true
  }
  return false
}

function buildModifiedInlineView(
  path: string,
  oldPath: string | null,
  before: string,
  after: string,
): InlineDiffView {
  const oldLines = splitLinesWithEol(before)
  const newLines = splitLinesWithEol(after)
  const ops = diffLinesMyers(oldLines, newLines, {
    maxLines: INLINE_DIFF_MYERS_MAX_LINES,
    maxD: INLINE_DIFF_MYERS_MAX_D,
  })
  if (!ops) {
    const reason: InlineDiffTooLargeReason = hasLongLineInDifferingRegion(
      oldLines,
      newLines,
      INLINE_DIFF_MAX_LINE_CHARS,
    )
      ? 'long-lines'
      : 'diff-too-large'
    return { kind: 'too-large', reason, canOpenFullDiff: true }
  }

  const oldPos = new Int32Array(ops.length + 1)
  const newPos = new Int32Array(ops.length + 1)
  const changeIndices: number[] = []
  let oIdx = 0
  let nIdx = 0
  for (let i = 0; i < ops.length; i++) {
    oldPos[i] = oIdx
    newPos[i] = nIdx
    const op = ops[i]!
    if (op.type === 'equal') {
      oIdx++
      nIdx++
    } else {
      changeIndices.push(i)
      if (op.type === 'delete') oIdx++
      else nIdx++
    }
  }
  oldPos[ops.length] = oIdx
  newPos[ops.length] = nIdx

  if (changeIndices.length === 0) return { kind: 'empty' }

  const ranges: { start: number; end: number }[] = []
  for (let i = 0; i < changeIndices.length; i++) {
    const idx = changeIndices[i]!
    const hStart = Math.max(0, idx - INLINE_DIFF_CONTEXT_LINES)
    const hEnd = Math.min(ops.length - 1, idx + INLINE_DIFF_CONTEXT_LINES)
    const prev = ranges[ranges.length - 1]
    if (prev && hStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, hEnd)
    } else {
      ranges.push({ start: hStart, end: hEnd })
    }
  }

  let totalLines = 0
  const hunkDefs = ranges.map((range) => {
    const normalized = normalizeHunkOps(ops.slice(range.start, range.end + 1))
    totalLines += normalized.length
    return {
      oStart: oldPos[range.start]!,
      nStart: newPos[range.start]!,
      ops: normalized,
    }
  })

  const keptHunks: { oStart: number; nStart: number; ops: readonly DiffLineOp[] }[] = []
  let shownLines = 0
  let truncated = false

  if (totalLines <= INLINE_DIFF_MAX_LINES) {
    for (let i = 0; i < hunkDefs.length; i++) {
      keptHunks.push(hunkDefs[i]!)
    }
    shownLines = totalLines
  } else {
    truncated = true
    for (let i = 0; i < hunkDefs.length; i++) {
      const hunk = hunkDefs[i]!
      if (shownLines + hunk.ops.length > INLINE_DIFF_MAX_LINES) break
      keptHunks.push(hunk)
      shownLines += hunk.ops.length
    }
    if (keptHunks.length === 0) {
      const first = hunkDefs[0]!
      const slice = first.ops.slice(0, INLINE_DIFF_MAX_LINES)
      keptHunks.push({ oStart: first.oStart, nStart: first.nStart, ops: slice })
      shownLines = slice.length
    }
  }

  for (let i = 0; i < keptHunks.length; i++) {
    const hunkOps = keptHunks[i]!.ops
    for (let j = 0; j < hunkOps.length; j++) {
      if (contentLengthWithoutEol(hunkOps[j]!.line) > INLINE_DIFF_MAX_LINE_CHARS) {
        return { kind: 'too-large', reason: 'long-lines', canOpenFullDiff: true }
      }
    }
  }

  const oldHeaderPath = formatGitDiffPath('a', oldPath ?? path)
  const newHeaderPath = formatGitDiffPath('b', path)
  const out: string[] = [
    `diff --git ${oldHeaderPath} ${newHeaderPath}`,
    `--- ${oldHeaderPath}`,
    `+++ ${newHeaderPath}`,
  ]

  for (let i = 0; i < keptHunks.length; i++) {
    const hunk = keptHunks[i]!
    let oldCount = 0
    let newCount = 0
    for (let j = 0; j < hunk.ops.length; j++) {
      const type = hunk.ops[j]!.type
      if (type === 'equal') {
        oldCount++
        newCount++
      } else if (type === 'delete') {
        oldCount++
      } else {
        newCount++
      }
    }
    const oldHeaderStart = oldCount === 0 ? hunk.oStart : hunk.oStart + 1
    const newHeaderStart = newCount === 0 ? hunk.nStart : hunk.nStart + 1
    out.push(`@@ -${oldHeaderStart},${oldCount} +${newHeaderStart},${newCount} @@`)
    for (let j = 0; j < hunk.ops.length; j++) {
      appendPatchOpLine(out, hunk.ops[j]!)
    }
  }

  return {
    kind: 'diff',
    oldText: null,
    newText: '',
    patch: `${out.join('\n')}\n`,
    partial: false,
    truncated,
    shownLines,
    totalLines,
  }
}

/**
 * Classifies a working-tree or commit file diff for inline rendering:
 * - For > 1 MB files with a backend bounded `patch`, renders the changed hunks (bounded to
 *   `INLINE_DIFF_MAX_LINES`) instead of showing a dead-end error.
 * - For <= 1 MB modified files (including 100 KB-1 MB files), extracts real changed hunks with
 *   `diffLinesMyers` and preserves faithful line numbers rather than slicing the first 200 lines.
 * - When a preview truly cannot be rendered, classifies the exact reason and indicates whether
 *   opening the full Diff tab is actionable (`canOpenFullDiff`).
 */
export function prepareInlineDiff(
  file: Pick<ChangedFile, 'path' | 'oldPath' | 'status'>,
  data: FileDiff | null,
  error: string | null,
): InlineDiffView {
  if (!data) {
    return error ? { kind: 'error', error } : { kind: 'loading' }
  }
  if (data.binary) return { kind: 'binary' }
  if (data.tooLarge) {
    if (typeof data.patch === 'string' && data.patch.length > 0) {
      const bounded = truncateUnifiedPatch(
        data.patch,
        INLINE_DIFF_MAX_LINES,
        INLINE_DIFF_MAX_LINE_CHARS,
      )
      if (bounded.kind === 'ok') {
        return {
          kind: 'diff',
          oldText: null,
          newText: '',
          patch: bounded.patch,
          partial: true,
          truncated: bounded.truncated,
          shownLines: bounded.shownLines,
          totalLines: bounded.totalLines,
        }
      }
      if (bounded.kind === 'long-lines') {
        return { kind: 'too-large', reason: 'long-lines', canOpenFullDiff: false }
      }
    }
    return {
      kind: 'too-large',
      reason: data.tooLargeReason ?? 'file-too-large',
      canOpenFullDiff: false,
    }
  }

  const { oldText, newText } = data
  if (file.status === 'renamed' && file.oldPath && oldText === newText) {
    return { kind: 'renamed-only', oldPath: file.oldPath, path: file.path }
  }
  if (
    (file.status === 'added' || file.status === 'untracked') &&
    oldText === null &&
    (newText ?? '') === ''
  ) {
    return { kind: 'empty-added' }
  }
  if (file.status === 'deleted' && (oldText ?? '') === '' && newText === null) {
    return { kind: 'empty-deleted' }
  }
  if (oldText === newText || (oldText ?? '') === (newText ?? '')) {
    return { kind: 'empty' }
  }

  // Added / untracked file: slice directly from line 1.
  if (oldText === null && newText !== null) {
    const lines = splitLines(newText)
    const shown = lines.slice(0, INLINE_DIFF_MAX_LINES)
    for (let i = 0; i < shown.length; i++) {
      if (contentLengthWithoutEol(shown[i]!) > INLINE_DIFF_MAX_LINE_CHARS) {
        return { kind: 'too-large', reason: 'long-lines', canOpenFullDiff: true }
      }
    }
    const truncated = lines.length > INLINE_DIFF_MAX_LINES
    return {
      kind: 'diff',
      oldText: null,
      newText: truncated ? shown.join('\n') : newText,
      partial: false,
      truncated,
      shownLines: shown.length,
      totalLines: lines.length,
    }
  }

  // Deleted file: slice old text directly from line 1.
  if (oldText !== null && newText === null) {
    const lines = splitLines(oldText)
    const shown = lines.slice(0, INLINE_DIFF_MAX_LINES)
    for (let i = 0; i < shown.length; i++) {
      if (contentLengthWithoutEol(shown[i]!) > INLINE_DIFF_MAX_LINE_CHARS) {
        return { kind: 'too-large', reason: 'long-lines', canOpenFullDiff: true }
      }
    }
    const truncated = lines.length > INLINE_DIFF_MAX_LINES
    return {
      kind: 'diff',
      oldText: truncated ? shown.join('\n') : oldText,
      newText: '',
      partial: false,
      truncated,
      shownLines: shown.length,
      totalLines: lines.length,
    }
  }

  return buildModifiedInlineView(file.path, file.oldPath, oldText ?? '', newText ?? '')
}

/**
 * Classifies a `FileDiff` payload for the full Diff tab (`DiffPreview`), preferring bounded
 * unified patches on > 1 MB files so small edits render cleanly instead of failing.
 */
export function prepareDiffTabView(result: FileDiff | null, error: string | null): DiffTabView {
  if (error && !result) return { kind: 'error', error }
  if (!result) return { kind: 'loading' }
  if (result.binary) return { kind: 'binary' }
  if (result.tooLarge) {
    if (typeof result.patch === 'string' && hasValidPatchHunks(result.patch)) {
      return { kind: 'patch', patch: result.patch }
    }
    return { kind: 'too-large', reason: result.tooLargeReason ?? 'file-too-large' }
  }
  if (result.oldText === result.newText) return { kind: 'same' }
  return { kind: 'full', oldText: result.oldText, newText: result.newText }
}
