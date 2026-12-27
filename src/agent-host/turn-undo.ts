// Safe preview and all-or-nothing reversal of a single turn's file changes.

import { append } from '@shared/append'
import { createHash, randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import path from 'node:path'
import {
  applyOldEol,
  crlfToLf,
  diffLinesMyers,
  encodeOldEol,
  hunksOfDiff,
  hunkTextToLines,
  type DiffLineOp,
} from '@shared/diff-hunks'
import { FILE_READ_LIMIT } from '@shared/files'
import type { Platform } from '@shared/platform'
import type { DiffHunk, ToolEntry } from '@shared/thread'
import type {
  TurnUndoAction,
  TurnUndoConflict,
  TurnUndoFileDigest,
  TurnUndoFilePreview,
  TurnUndoFileStatus,
  TurnUndoPreview,
  TurnUndoReason,
  TurnUndoResult,
  TurnUndoRootSummary,
} from '@shared/turn-undo'
import { preserveFileMode, writeHandleInPlace, type InPlaceHandle } from './files'
import type { Exec } from './git/exec'
import { folderName, isAbsolutePath, pathKey } from './paths'
import {
  checkTurnUndoGitCleanPaths,
  recheckSingleFileGitClean,
  type TurnUndoGitFileState,
} from './turn-undo-git'

const BINARY_PROBE_BYTES = 8_000
const HUNK_CONTEXT_LINES = 3
const RENAME_REFUSED: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY'])

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)
}

interface RawLine {
  /** Line content without its trailing LF or CRLF (bare CR inside the line stays verbatim). */
  text: string
  /** Exact line terminator after this line: '\r\n', '\n', or '' on the final element. */
  eol: '\r\n' | '\n' | ''
}

function splitRawLines(raw: string): RawLine[] {
  const parts = raw.split('\n')
  const out: RawLine[] = new Array(parts.length)
  const last = parts.length - 1
  for (let i = 0; i < last; i++) {
    const part = parts[i]!
    if (part.endsWith('\r')) {
      out[i] = { text: part.slice(0, -1), eol: '\r\n' }
    } else {
      out[i] = { text: part, eol: '\n' }
    }
  }
  out[last] = { text: parts[last]!, eol: '' }
  return out
}

function joinRawLines(lines: readonly RawLine[]): string {
  let out = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    out += line.text + line.eol
  }
  return out
}

function dominantEol(lines: readonly RawLine[], prefer?: '\r\n' | '\n'): '\r\n' | '\n' {
  let crlf = 0
  let lf = 0
  for (let i = 0; i < lines.length; i++) {
    const eol = lines[i]!.eol
    if (eol === '\r\n') crlf++
    else if (eol === '\n') lf++
  }
  if (crlf === 0 && lf === 0) return prefer ?? '\n'
  if (lf === 0) return '\r\n'
  if (crlf === 0) return '\n'
  if (prefer) return prefer
  return crlf > lf ? '\r\n' : '\n'
}

/**
 * Builds an index table mapping every character offset in `crlfToLf(raw)` (plus end offset)
 * to the corresponding offset in `raw` without ever splitting a `\r\n` pair.
 */
function buildLfToRawMap(raw: string): { lf: string; lfToRaw: Int32Array } {
  if (!raw.includes('\r\n')) {
    const map = new Int32Array(raw.length + 1)
    for (let i = 0; i <= raw.length; i++) map[i] = i
    return { lf: raw, lfToRaw: map }
  }
  const lf = crlfToLf(raw)
  const map = new Int32Array(lf.length + 1)
  let r = 0
  let l = 0
  while (r < raw.length) {
    map[l] = r
    if (raw.charCodeAt(r) === 13 && r + 1 < raw.length && raw.charCodeAt(r + 1) === 10) {
      r += 2
    } else {
      r += 1
    }
    l += 1
  }
  map[l] = r
  return { lf, lfToRaw: map }
}

/**
 * Reconstructs `RawLine[]` for `targetLines` from `matchedLines`, keeping the exact line break of
 * every unchanged line and inheriting surrounding breaks for replaced or re-inserted lines.
 */
function reconstructRawSlice(
  matchedLines: readonly RawLine[],
  targetLines: readonly string[],
  isAtEnd: boolean,
  fallbackEol: '\r\n' | '\n',
): RawLine[] {
  if (targetLines.length === 0) return []

  const matchedTexts = matchedLines.map((line) => line.text)
  const ops = diffLinesMyers(matchedTexts, targetLines)
  const out: RawLine[] = []

  if (!ops) {
    const eol = dominantEol(matchedLines, fallbackEol)
    for (let i = 0; i < targetLines.length; i++) {
      out.push({
        text: targetLines[i]!,
        eol: isAtEnd && i === targetLines.length - 1 ? '' : eol,
      })
    }
    return out
  }

  let oldIdx = 0
  let i = 0
  while (i < ops.length) {
    const op = ops[i]!
    if (op.type === 'equal') {
      out.push({ text: op.line, eol: matchedLines[oldIdx]!.eol })
      oldIdx++
      i++
      continue
    }

    const delEols: ('\r\n' | '\n' | '')[] = []
    const inserted: string[] = []
    while (i < ops.length && ops[i]!.type !== 'equal') {
      const cur = ops[i]!
      if (cur.type === 'delete') {
        delEols.push(matchedLines[oldIdx]!.eol)
        oldIdx++
      } else {
        inserted.push(cur.line)
      }
      i++
    }
    if (inserted.length === 0) continue

    let blockFallback: '\r\n' | '\n' | null = null
    for (let d = delEols.length - 1; d >= 0; d--) {
      const eol = delEols[d]!
      if (eol !== '') {
        blockFallback = eol
        break
      }
    }
    if (!blockFallback) {
      for (let p = out.length - 1; p >= 0; p--) {
        if (out[p]!.eol !== '') {
          blockFallback = out[p]!.eol as '\r\n' | '\n'
          break
        }
      }
    }
    if (!blockFallback) {
      for (let n = oldIdx; n < matchedLines.length; n++) {
        if (matchedLines[n]!.eol !== '') {
          blockFallback = matchedLines[n]!.eol as '\r\n' | '\n'
          break
        }
      }
    }
    const insertFallback = blockFallback ?? fallbackEol

    for (let k = 0; k < inserted.length; k++) {
      const inherited = k < delEols.length ? delEols[k]! : ''
      out.push({
        text: inserted[k]!,
        eol: inherited !== '' ? inherited : insertFallback,
      })
    }
  }

  for (let k = 0; k < out.length; k++) {
    const line = out[k]!
    if (isAtEnd && k === out.length - 1) {
      line.eol = ''
    } else if (line.eol === '') {
      let chosen: '\r\n' | '\n' = fallbackEol
      if (k > 0 && out[k - 1]!.eol !== '') chosen = out[k - 1]!.eol as '\r\n' | '\n'
      else if (k + 1 < out.length && out[k + 1]!.eol !== '') {
        chosen = out[k + 1]!.eol as '\r\n' | '\n'
      }
      line.eol = chosen
    }
  }
  return out
}

function normalizeFinalRawLines(lines: RawLine[], fallbackEol: '\r\n' | '\n'): RawLine[] {
  if (lines.length === 0) return lines
  const last = lines.length - 1
  for (let i = 0; i < last; i++) {
    if (lines[i]!.eol === '') {
      lines[i]!.eol =
        i > 0 && lines[i - 1]!.eol !== '' ? (lines[i - 1]!.eol as '\r\n' | '\n') : fallbackEol
    }
  }
  lines[last]!.eol = ''
  return lines
}

function surroundingEol(raw: string, start: number, end: number): '\r\n' | '\n' | undefined {
  if (end + 1 < raw.length && raw.charCodeAt(end) === 13 && raw.charCodeAt(end + 1) === 10) {
    return '\r\n'
  }
  if (end < raw.length && raw.charCodeAt(end) === 10) return '\n'
  if (start >= 2 && raw.charCodeAt(start - 2) === 13 && raw.charCodeAt(start - 1) === 10) {
    return '\r\n'
  }
  if (start >= 1 && raw.charCodeAt(start - 1) === 10) return '\n'
  return undefined
}

function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function withinRoot(outer: string, inner: string, platform: Platform): boolean {
  const api = platform === 'win32' ? path.win32 : path.posix
  const outerKey = pathKey(outer, platform)
  const innerKey = pathKey(inner, platform)
  const prefix = outerKey.endsWith(api.sep) ? outerKey : outerKey + api.sep
  return innerKey === outerKey || innerKey.startsWith(prefix)
}

function hasReplaceAll(rawInput: string | undefined): boolean {
  if (!rawInput || !rawInput.includes('replace_all')) return false
  try {
    const parsed = JSON.parse(rawInput) as unknown
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>).replace_all === true
    )
  } catch {
    return false
  }
}

type FileOp =
  | { kind: 'create'; newText: string }
  | { kind: 'delete'; oldText: string | null; oldEol?: string }
  | {
      kind: 'edit'
      oldText: string
      newText: string
      oldEol?: string
      hunks?: readonly DiffHunk[]
    }
  | { kind: 'unsupported'; reason: TurnUndoReason }

interface LogicalRoot {
  logical: string
  resolved: string
  key: string
  name: string
  /** Disambiguated prefix used when formatting paths outside the primary root. */
  label: string
  isPrimary: boolean
}

function buildLogicalRoots(
  workRoot: string,
  additionalRoots: readonly string[] | undefined,
  platform: Platform,
): LogicalRoot[] {
  const api = platform === 'win32' ? path.win32 : path.posix
  const rawList = [workRoot, ...(additionalRoots ?? [])]
  const roots: LogicalRoot[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i]
    if (!raw) continue
    const resolved = api.resolve(raw)
    const key = pathKey(resolved, platform)
    if (seen.has(key)) continue
    seen.add(key)
    const name = folderName(resolved, platform)
    roots.push({
      logical: raw,
      resolved,
      key,
      name,
      label: name,
      isPrimary: roots.length === 0,
    })
  }
  const nameCounts = new Map<string, number>()
  for (const root of roots) {
    const k = platform === 'win32' ? root.name.toLowerCase() : root.name
    nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1)
  }
  for (const root of roots) {
    const k = platform === 'win32' ? root.name.toLowerCase() : root.name
    if ((nameCounts.get(k) ?? 0) > 1) {
      const parent = folderName(api.dirname(root.resolved), platform)
      if (parent && parent !== root.name) root.label = `${parent}/${root.name}`
    }
  }
  return roots
}

interface CollectedFile {
  /** Canonical key for merging multiple ops on the same file within one turn. */
  key: string
  /** Display/digest path ('/'-separated) when valid, else the raw recorded path. */
  path: string
  /** First path string recorded in the turn's tool entries. */
  displayPath: string
  /** Matched workspace root when valid; null when outside all authorized roots. */
  root: LogicalRoot | null
  /** Path relative to `root` using '/' separators when valid. */
  rootRelativePath: string
  /** Whether the logical path stays within an authorized root and outside `.git`. */
  pathValid: boolean
  /** Reason if `pathValid` is false. */
  pathReason?: TurnUndoReason
  ops: FileOp[]
}

function matchLogicalPath(
  roots: readonly LogicalRoot[],
  rawPath: string,
  platform: Platform,
):
  | { ok: true; root: LogicalRoot; rootRelative: string; displayPath: string }
  | { ok: false; reason: TurnUndoReason } {
  const api = platform === 'win32' ? path.win32 : path.posix
  if (rawPath === '' || rawPath.includes('\0') || roots.length === 0) {
    return { ok: false, reason: 'outside_workspace' }
  }
  const primary = roots[0]!
  let resolvedTarget: string
  if (isAbsolutePath(rawPath, platform)) {
    resolvedTarget = api.resolve(rawPath)
  } else {
    if (platform === 'win32' && rawPath.includes(':')) {
      return { ok: false, reason: 'outside_workspace' }
    }
    resolvedTarget = api.resolve(primary.resolved, rawPath)
  }

  // Sort candidate roots by longest path key so nested repositories win over parent folders.
  const ordered = [...roots].sort((a, b) => b.key.length - a.key.length)
  for (const root of ordered) {
    if (!withinRoot(root.resolved, resolvedTarget, platform)) continue
    const rel = api.relative(root.resolved, resolvedTarget)
    if (rel === '' || rel === '.' || rel.startsWith('..') || isAbsolutePath(rel, platform)) {
      continue
    }
    const segments = rel.split(platform === 'win32' ? /[\\/]/ : '/').filter(Boolean)
    if (segments.length === 0 || segments.includes('..') || segments.includes('.git')) {
      return { ok: false, reason: 'outside_workspace' }
    }
    const rootRelative = segments.join('/')
    const multiRoot = roots.length > 1
    let displayPath = rootRelative
    if (multiRoot) {
      if (withinRoot(primary.resolved, resolvedTarget, platform)) {
        const relPrimary = api.relative(primary.resolved, resolvedTarget)
        const primarySegments = relPrimary
          .split(platform === 'win32' ? /[\\/]/ : '/')
          .filter(Boolean)
        if (primarySegments.includes('.git')) {
          return { ok: false, reason: 'outside_workspace' }
        }
        displayPath = primarySegments.join('/')
      } else {
        displayPath = `${root.label}/${rootRelative}`
      }
    }
    return { ok: true, root, rootRelative, displayPath }
  }
  return { ok: false, reason: 'outside_workspace' }
}

/** Collects per-file operations in chronological order from one turn's completed tool entries. */
export function collectTurnFileOps(
  entries: readonly ToolEntry[],
  workRoot: string,
  platform: Platform,
  additionalRoots?: readonly string[],
): CollectedFile[] {
  const roots = buildLogicalRoots(workRoot, additionalRoots, platform)
  const byKey = new Map<string, CollectedFile>()

  const getOrAdd = (rawPath: string): CollectedFile => {
    const matched = matchLogicalPath(roots, rawPath, platform)
    const key = matched.ok
      ? `rel:${matched.root.key}\0${platform === 'win32' ? matched.rootRelative.toLowerCase() : matched.rootRelative}`
      : `raw:${rawPath}`
    let item = byKey.get(key)
    if (!item) {
      item = {
        key,
        path: matched.ok ? matched.displayPath : rawPath,
        displayPath: rawPath,
        root: matched.ok ? matched.root : null,
        rootRelativePath: matched.ok ? matched.rootRelative : rawPath,
        pathValid: matched.ok,
        ...(matched.ok ? {} : { pathReason: matched.reason }),
        ops: [],
      }
      byKey.set(key, item)
    }
    return item
  }

  const recordUnsupportedLocations = (
    locations: readonly { path: string }[],
    reason: TurnUndoReason,
  ): void => {
    const seenKeys = new Set<string>()
    for (const loc of locations) {
      const file = getOrAdd(loc.path)
      if (seenKeys.has(file.key)) continue
      seenKeys.add(file.key)
      file.ops.push({ kind: 'unsupported', reason })
    }
  }

  for (const entry of entries) {
    if (entry.kind !== 'tool' || entry.status !== 'completed') continue
    const diffs = entry.content.filter(
      (item): item is Extract<(typeof entry.content)[number], { type: 'diff' }> =>
        item.type === 'diff',
    )
    const replaceAll = hasReplaceAll(entry.rawInput)

    if (diffs.length > 0) {
      for (const diff of diffs) {
        const file = getOrAdd(diff.path)
        if (replaceAll) {
          file.ops.push({ kind: 'unsupported', reason: 'replace_all_unsupported' })
        } else if (diff.oldText === null) {
          if (diff.beforeUnknown) {
            file.ops.push({ kind: 'unsupported', reason: 'missing_before_snapshot' })
          } else {
            file.ops.push({ kind: 'create', newText: crlfToLf(diff.newText) })
          }
        } else if (entry.toolKind === 'delete') {
          const oldEol = diff.oldEol ?? encodeOldEol(diff.oldText)
          file.ops.push({
            kind: 'delete',
            oldText: crlfToLf(diff.oldText),
            ...(oldEol ? { oldEol } : {}),
          })
        } else {
          const oldEol = diff.oldEol ?? encodeOldEol(diff.oldText)
          // Structured diffs retain normalized hunks for single-pass atomic reverse patching.
          const structuredHunks = hunksOfDiff(diff)
          if (structuredHunks) {
            file.ops.push({
              kind: 'edit',
              oldText: crlfToLf(diff.oldText),
              newText: crlfToLf(diff.newText),
              ...(oldEol ? { oldEol } : {}),
              hunks: structuredHunks.map((hunk) => ({
                ...hunk,
                oldText: crlfToLf(hunk.oldText),
                newText: crlfToLf(hunk.newText),
              })),
            })
          } else {
            file.ops.push({
              kind: 'edit',
              oldText: crlfToLf(diff.oldText),
              newText: crlfToLf(diff.newText),
              ...(oldEol ? { oldEol } : {}),
            })
          }
        }
      }
      continue
    }

    if (entry.toolKind === 'delete' || entry.toolKind === 'edit') {
      // Completed edit/delete calls without diff payloads lack before-change snapshots, so record
      // every touched location in chronological order rather than silently dropping them.
      recordUnsupportedLocations(entry.locations, 'missing_before_snapshot')
    } else if (entry.toolKind === 'move') {
      recordUnsupportedLocations(entry.locations, 'unsupported_operation')
    }
  }

  return [...byKey.values()]
}

type TargetCheck =
  | {
      ok: true
      relative: string
      targetPath: string
      exists: boolean
      info: Stats | null
    }
  | {
      ok: false
      relative: string
      reason: TurnUndoReason
    }

/**
 * Validates that `relative` stays strictly inside `realRoot` without crossing any symlink out of
 * the workspace or targeting a symlink or directory directly.
 */
async function resolveSafeTarget(
  realRoot: string,
  relative: string,
  platform: Platform,
): Promise<TargetCheck> {
  const api = platform === 'win32' ? path.win32 : path.posix
  const segments = relative.split('/')
  let current = realRoot

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    const isLast = i === segments.length - 1
    const candidate = api.join(current, segment)

    let linkInfo: Stats
    try {
      linkInfo = await lstat(candidate)
    } catch (error) {
      if (isGone(error)) {
        // Remaining segments do not exist on disk; build the non-existent target path under the verified parent.
        const remaining = segments.slice(i)
        return {
          ok: true,
          relative,
          targetPath: api.join(current, ...remaining),
          exists: false,
          info: null,
        }
      }
      throw error
    }

    if (isLast) {
      if (linkInfo.isSymbolicLink()) {
        return { ok: false, relative, reason: 'symlink_not_allowed' }
      }
      if (linkInfo.isDirectory()) {
        return { ok: false, relative, reason: 'directory_in_way' }
      }
      if (!linkInfo.isFile()) {
        return { ok: false, relative, reason: 'unsupported_operation' }
      }
      const realTarget = await realpath(candidate)
      if (!withinRoot(realRoot, realTarget, platform)) {
        return { ok: false, relative, reason: 'outside_workspace' }
      }
      return {
        ok: true,
        relative,
        targetPath: realTarget,
        exists: true,
        info: linkInfo,
      }
    }

    // Intermediate segment must resolve to a directory strictly inside realRoot.
    let realSegment: string
    try {
      realSegment = await realpath(candidate)
    } catch (error) {
      if (isGone(error)) {
        // Broken symlink in path.
        return { ok: false, relative, reason: 'symlink_not_allowed' }
      }
      throw error
    }
    if (!withinRoot(realRoot, realSegment, platform)) {
      return { ok: false, relative, reason: 'outside_workspace' }
    }
    const segStat = await stat(realSegment)
    if (!segStat.isDirectory()) {
      return { ok: false, relative, reason: 'directory_in_way' }
    }
    current = realSegment
  }

  return { ok: false, relative, reason: 'outside_workspace' }
}

interface DiskSnapshot {
  digest: TurnUndoFileDigest
  exists: boolean
  /** Exact UTF-8 text on disk with original CRLF, LF, and bare CR intact. */
  rawText: string | null
  /** CRLF-normalized view of `rawText` for diff preview rendering. */
  textLf: string | null
  rawBytes: Buffer | null
  mode: number | null
  nlink: number
  readError?: TurnUndoReason
}

async function readDiskSnapshot(
  target: Extract<TargetCheck, { ok: true }>,
  digestPath: string,
  rootPath: string | undefined,
  maxBytes: number,
): Promise<DiskSnapshot> {
  const rootMeta = rootPath ? { rootPath } : {}
  if (!target.exists || target.info === null) {
    return {
      digest: { path: digestPath, ...rootMeta, exists: false, sha256: null, size: null },
      exists: false,
      rawText: null,
      textLf: null,
      rawBytes: null,
      mode: null,
      nlink: 0,
    }
  }

  const { size, mode, nlink } = target.info
  if (size > maxBytes) {
    return {
      digest: { path: digestPath, ...rootMeta, exists: true, sha256: null, size },
      exists: true,
      rawText: null,
      textLf: null,
      rawBytes: null,
      mode,
      nlink,
      readError: 'too_large',
    }
  }

  const handle = await open(target.targetPath, 'r')
  let bytes: Buffer
  try {
    const buffer = Buffer.allocUnsafe(size)
    let filled = 0
    while (filled < size) {
      const { bytesRead } = await handle.read(buffer, filled, size - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    bytes = buffer.subarray(0, filled)
  } finally {
    await handle.close()
  }

  const digest: TurnUndoFileDigest = {
    path: digestPath,
    ...rootMeta,
    exists: true,
    sha256: sha256Hex(bytes),
    size: bytes.length,
  }

  if (isBinary(bytes)) {
    return {
      digest,
      exists: true,
      rawText: null,
      textLf: null,
      rawBytes: bytes,
      mode,
      nlink,
      readError: 'binary_or_unreadable',
    }
  }

  let decoded: string
  try {
    decoded = utf8Strict.decode(bytes)
  } catch {
    return {
      digest,
      exists: true,
      rawText: null,
      textLf: null,
      rawBytes: bytes,
      mode,
      nlink,
      readError: 'binary_or_unreadable',
    }
  }

  return {
    digest,
    exists: true,
    rawText: decoded,
    textLf: crlfToLf(decoded),
    rawBytes: bytes,
    mode,
    nlink,
  }
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  if (needle === '') return []
  const indices: number[] = []
  let from = 0
  while (from <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, from)
    if (found < 0) break
    indices.push(found)
    from = found + 1
  }
  return indices
}

function isLineBounded(text: string, index: number, length: number): boolean {
  const beforeOk = index === 0 || text[index - 1] === '\n'
  const end = index + length
  const afterOk = end === text.length || text[end] === '\n'
  return beforeOk && afterOk
}

interface LineHunk {
  oldLines: string[]
  newLines: string[]
  atStart: boolean
  atEnd: boolean
  contextCount: number
}

function buildContextHunks(ops: readonly DiffLineOp[]): LineHunk[] | null {
  const equalCount = ops.filter((op) => op.type === 'equal').length
  if (equalCount === 0) return null

  const changeIndices: number[] = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== 'equal') changeIndices.push(i)
  }
  if (changeIndices.length === 0) return []

  // Group changes separated by <= 2 * HUNK_CONTEXT_LINES equal lines into single hunks.
  const ranges: { start: number; end: number }[] = []
  for (const idx of changeIndices) {
    const hStart = Math.max(0, idx - HUNK_CONTEXT_LINES)
    const hEnd = Math.min(ops.length - 1, idx + HUNK_CONTEXT_LINES)
    const prev = ranges.at(-1)
    if (prev && hStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, hEnd)
    } else {
      ranges.push({ start: hStart, end: hEnd })
    }
  }

  const hunks: LineHunk[] = []
  for (const range of ranges) {
    const oldLines: string[] = []
    const newLines: string[] = []
    let contextCount = 0
    for (let i = range.start; i <= range.end; i++) {
      const op = ops[i]!
      if (op.type === 'equal') {
        oldLines.push(op.line)
        newLines.push(op.line)
        contextCount++
      } else if (op.type === 'delete') {
        oldLines.push(op.line)
      } else {
        newLines.push(op.line)
      }
    }
    if (contextCount === 0 || newLines.length === 0) return null
    hunks.push({
      oldLines,
      newLines,
      atStart: range.start === 0,
      atEnd: range.end === ops.length - 1,
      contextCount,
    })
  }
  return hunks
}

function findLineSequenceMatches(
  haystack: readonly string[],
  needle: readonly string[],
  atStart: boolean,
  atEnd: boolean,
): number[] {
  if (needle.length === 0 || needle.length > haystack.length) return []
  const matches: number[] = []
  const minStart = atStart ? 0 : 0
  const maxStart = atStart ? 0 : haystack.length - needle.length
  for (let start = minStart; start <= maxStart; start++) {
    if (atEnd && start + needle.length !== haystack.length) continue
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[start + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) matches.push(start)
  }
  return matches
}

type ReverseStepResult =
  { ok: true; text: string } | { ok: false; reason: 'content_mismatch' | 'ambiguous_match' }

/**
 * Applies structured reverse hunks directly on `RawLine[]` so untouched lines keep their exact
 * original line endings and bare CR characters.
 */
function reverseStructuredHunksRaw(
  currentRaw: string,
  hunks: readonly DiffHunk[],
  oldEol?: string,
): ReverseStepResult {
  if (hunks.length === 0) return { ok: true, text: currentRaw }

  const rawLines = splitRawLines(currentRaw)
  const currentLines = rawLines.map((line) => line.text)
  const matched: { start: number; end: number; oldLines: string[] }[] = []

  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i]!
    const atStart = hunk.atStart === true
    const atEnd = hunk.atEnd === true
    const needle = hunkTextToLines(hunk.newText, atEnd)
    const replacement = hunkTextToLines(hunk.oldText, atEnd)

    if (needle.length === 0) {
      return { ok: false, reason: 'content_mismatch' }
    }

    const hits = findLineSequenceMatches(currentLines, needle, atStart, atEnd)
    if (hits.length === 0) return { ok: false, reason: 'content_mismatch' }
    if (hits.length > 1) return { ok: false, reason: 'ambiguous_match' }

    const start = hits[0]!
    const end = start + needle.length
    const prev = matched.at(-1)
    if (prev && start < prev.end) {
      return { ok: false, reason: 'content_mismatch' }
    }
    matched.push({ start, end, oldLines: replacement })
  }

  const fallback = dominantEol(rawLines)
  const out: RawLine[] = []
  let cursor = 0
  for (const item of matched) {
    append(out, rawLines.slice(cursor, item.start))
    append(
      out,
      reconstructRawSlice(
        rawLines.slice(item.start, item.end),
        item.oldLines,
        item.end === rawLines.length,
        fallback,
      ),
    )
    cursor = item.end
  }
  append(out, rawLines.slice(cursor))
  const joined = joinRawLines(normalizeFinalRawLines(out, fallback))
  if (oldEol && !currentRaw.includes('\r\n')) {
    const restored = applyOldEol(crlfToLf(joined), oldEol)
    if (restored !== null) return { ok: true, text: restored }
  }
  return { ok: true, text: joined }
}

/**
 * Attempts a strict, context-anchored reverse line patch when an edit's full `newText` does not
 * match verbatim because later edits modified unrelated lines elsewhere in the file.
 */
function reverseLineHunks(currentRaw: string, oldText: string, newText: string): ReverseStepResult {
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  const ops = diffLinesMyers(oldLines, newLines)
  if (!ops) return { ok: false, reason: 'content_mismatch' }
  const hunks = buildContextHunks(ops)
  if (!hunks || hunks.length === 0) return { ok: false, reason: 'content_mismatch' }

  const rawLines = splitRawLines(currentRaw)
  const currentLines = rawLines.map((line) => line.text)
  const matched: { start: number; end: number; oldLines: string[] }[] = []

  for (const hunk of hunks) {
    // Only require start/end anchoring when the original diff itself spanned multiple lines and
    // touched the boundary, so unrelated lines added elsewhere still allow clean matching unless
    // the hunk relies on boundary anchoring (missing leading/trailing context).
    const leadingContext = hunk.atStart && hunk.oldLines[0] !== hunk.newLines[0]
    const trailingContext =
      hunk.atEnd &&
      hunk.oldLines[hunk.oldLines.length - 1] !== hunk.newLines[hunk.newLines.length - 1]
    const hits = findLineSequenceMatches(
      currentLines,
      hunk.newLines,
      leadingContext,
      trailingContext,
    )
    if (hits.length === 0) return { ok: false, reason: 'content_mismatch' }
    if (hits.length > 1) return { ok: false, reason: 'ambiguous_match' }
    const start = hits[0]!
    const end = start + hunk.newLines.length
    const prev = matched.at(-1)
    if (prev && start < prev.end) {
      return { ok: false, reason: 'content_mismatch' }
    }
    matched.push({ start, end, oldLines: hunk.oldLines })
  }

  const fallback = dominantEol(rawLines)
  const out: RawLine[] = []
  let cursor = 0
  for (const item of matched) {
    append(out, rawLines.slice(cursor, item.start))
    append(
      out,
      reconstructRawSlice(
        rawLines.slice(item.start, item.end),
        item.oldLines,
        item.end === rawLines.length,
        fallback,
      ),
    )
    cursor = item.end
  }
  append(out, rawLines.slice(cursor))
  return { ok: true, text: joinRawLines(normalizeFinalRawLines(out, fallback)) }
}

/** Reverses a single `oldText -> newText` edit against raw disk text without corrupting line endings. */
function reverseSingleEdit(
  currentRaw: string,
  oldText: string,
  newText: string,
  hunks?: readonly DiffHunk[],
  oldEol?: string,
): ReverseStepResult {
  if (hunks && hunks.length > 0) {
    return reverseStructuredHunksRaw(currentRaw, hunks, oldEol)
  }
  if (oldText === newText) {
    if (oldEol && crlfToLf(currentRaw) === newText) {
      const restored = applyOldEol(oldText, oldEol)
      if (restored !== null) return { ok: true, text: restored }
    }
    return { ok: true, text: currentRaw }
  }
  if (newText === '') {
    // Only unambiguous when the entire file was cleared and is still empty.
    if (currentRaw === '') return { ok: true, text: applyOldEol(oldText, oldEol) ?? oldText }
    return { ok: false, reason: 'ambiguous_match' }
  }

  const { lf: currentLf, lfToRaw } = buildLfToRawMap(currentRaw)
  if (currentLf === newText) {
    if (oldEol) {
      const restored = applyOldEol(oldText, oldEol)
      if (restored !== null) return { ok: true, text: restored }
    }
    const rawLines = splitRawLines(currentRaw)
    const reconstructed = reconstructRawSlice(
      rawLines,
      oldText.split('\n'),
      true,
      dominantEol(rawLines),
    )
    return { ok: true, text: joinRawLines(reconstructed) }
  }

  const replaceSpan = (lfStart: number): ReverseStepResult => {
    const rawStart = lfToRaw[lfStart]!
    const rawEnd = lfToRaw[lfStart + newText.length]!
    const matchedRaw = currentRaw.slice(rawStart, rawEnd)
    let replacement: string
    if (oldEol && !matchedRaw.includes('\r\n')) {
      const applied = applyOldEol(oldText, oldEol)
      replacement = applied ?? oldText
    } else if (!oldText.includes('\n') && !newText.includes('\n')) {
      replacement = oldText
    } else {
      const fileLines = splitRawLines(currentRaw)
      const neighbor = surroundingEol(currentRaw, rawStart, rawEnd)
      const fallback = dominantEol(fileLines, neighbor)
      replacement = joinRawLines(
        reconstructRawSlice(splitRawLines(matchedRaw), oldText.split('\n'), true, fallback),
      )
    }
    return {
      ok: true,
      text: currentRaw.slice(0, rawStart) + replacement + currentRaw.slice(rawEnd),
    }
  }

  const allHits = findAllOccurrences(currentLf, newText)
  if (newText.includes('\n')) {
    const bounded = allHits.filter((idx) => isLineBounded(currentLf, idx, newText.length))
    if (bounded.length === 1) return replaceSpan(bounded[0]!)
    if (bounded.length > 1) return { ok: false, reason: 'ambiguous_match' }
  }

  if (allHits.length === 1) return replaceSpan(allHits[0]!)
  if (allHits.length > 1) return { ok: false, reason: 'ambiguous_match' }

  // Exact replacement did not match; try strict context-anchored line hunks for partial-file
  // edits or whole-file writes where unrelated lines changed later.
  return reverseLineHunks(currentRaw, oldText, newText)
}

export type ReverseFileResult =
  | {
      ok: true
      action: TurnUndoAction
      afterExists: boolean
      afterText: string | null
    }
  | {
      ok: false
      action: TurnUndoAction
      status: Exclude<TurnUndoFileStatus, 'ready'>
      reason: TurnUndoReason
    }

function inferAction(ops: readonly FileOp[]): TurnUndoAction {
  const first = ops[0]
  const last = ops.at(-1)
  if (first?.kind === 'create' && last?.kind !== 'delete') return 'delete'
  if (last?.kind === 'delete' && first?.kind !== 'create') return 'restore'
  return 'revert'
}

/** Reverses all operations for one file in reverse chronological order against its current disk state. */
export function reverseFileOps(
  disk: { exists: boolean; text: string | null },
  ops: readonly FileOp[],
): ReverseFileResult {
  const fallbackAction = inferAction(ops)
  // Permanent unsupported ops block reversal even if disk content also diverged after the turn.
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!
    if (op.kind === 'unsupported') {
      return { ok: false, action: fallbackAction, status: 'unsupported', reason: op.reason }
    }
  }
  let exists = disk.exists
  let text = disk.text

  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!
    switch (op.kind) {
      case 'unsupported':
        return { ok: false, action: fallbackAction, status: 'unsupported', reason: op.reason }
      case 'create': {
        if (!exists || text === null) {
          return { ok: false, action: 'delete', status: 'conflict', reason: 'file_missing' }
        }
        if (crlfToLf(text) !== op.newText) {
          return {
            ok: false,
            action: 'delete',
            status: 'conflict',
            reason: 'modified_after_turn',
          }
        }
        exists = false
        text = null
        break
      }
      case 'delete': {
        if (op.oldText === null) {
          return {
            ok: false,
            action: 'restore',
            status: 'unsupported',
            reason: 'missing_before_snapshot',
          }
        }
        if (exists) {
          return {
            ok: false,
            action: 'restore',
            status: 'conflict',
            reason: 'file_already_exists',
          }
        }
        exists = true
        text = applyOldEol(op.oldText, op.oldEol) ?? op.oldText
        break
      }
      case 'edit': {
        const hasStructuredHunks = op.hunks !== undefined && op.hunks.length > 0
        // Multi-hunk diffs have empty outer oldText/newText, so check the hunks themselves.
        const textUnchanged = hasStructuredHunks
          ? op.hunks!.every((hunk) => hunk.oldText === hunk.newText)
          : op.oldText === op.newText
        if (textUnchanged && !op.oldEol) {
          break
        }
        if (!exists || text === null) {
          return { ok: false, action: fallbackAction, status: 'conflict', reason: 'file_missing' }
        }
        const reversed = reverseSingleEdit(text, op.oldText, op.newText, op.hunks, op.oldEol)
        if (!reversed.ok) {
          return {
            ok: false,
            action: fallbackAction,
            status: 'conflict',
            reason: reversed.reason,
          }
        }
        text = reversed.text
        break
      }
    }
  }

  let action: TurnUndoAction
  if (disk.exists && !exists) action = 'delete'
  else if (!disk.exists && exists) action = 'restore'
  else action = 'revert'

  return { ok: true, action, afterExists: exists, afterText: text }
}

interface PlannedWrite {
  relative: string
  /** Path relative to `realRoot` using '/' separators. */
  rootRelative: string
  realRoot: string
  rootPath?: string
  rootName?: string
  targetPath: string
  action: TurnUndoAction
  /** True when disk state already equals post-undo state (no-op). */
  noop: boolean
  originalExists: boolean
  originalDigest: TurnUndoFileDigest
  originalBytes: Buffer | null
  originalMode: number | null
  originalNlink: number
  writeBytes: Buffer | null
  /** Git repository metadata when the file resides in a Git working tree, for pre-write rechecks. */
  gitInfo?: { topLevel: string; repoRelPath: string }
}

interface InternalPlan {
  multiRoot: boolean
  preview: TurnUndoPreview
  writes: PlannedWrite[]
}

function digestKey(digest: Pick<TurnUndoFileDigest, 'path' | 'rootPath'>): string {
  return digest.rootPath ? `${digest.rootPath}\0${digest.path}` : digest.path
}

function combinedFingerprint(digests: readonly TurnUndoFileDigest[]): string {
  const sorted = [...digests].sort((a, b) => {
    const ka = digestKey(a)
    const kb = digestKey(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
  return sha256Hex(JSON.stringify(sorted))
}

async function buildPlan(options: {
  workRoot: string
  additionalRoots?: readonly string[]
  entries: readonly ToolEntry[]
  platform: Platform
  alreadyUndone: boolean
  maxBytes?: number
  gitExec?: Exec
}): Promise<InternalPlan> {
  const { workRoot, additionalRoots, entries, platform, alreadyUndone } = options
  const maxBytes = options.maxBytes ?? FILE_READ_LIMIT
  const roots = buildLogicalRoots(workRoot, additionalRoots, platform)
  const multiRoot = roots.length > 1
  const primaryRealRoot = await realpath(workRoot)
  const realRoots = new Map<string, string | null>()
  if (roots[0]) realRoots.set(roots[0].key, primaryRealRoot)
  for (const root of roots.slice(1)) {
    realRoots.set(root.key, await realpath(root.resolved).catch(() => null))
  }

  const collected = collectTurnFileOps(entries, workRoot, platform, additionalRoots)

  const fileDigests: TurnUndoFileDigest[] = []
  const affectedFiles: TurnUndoFilePreview[] = []
  const conflicts: TurnUndoConflict[] = []
  const writes: PlannedWrite[] = []
  const rootStats = new Map<string, TurnUndoRootSummary>()

  const recordRootStat = (root: LogicalRoot | null, hasConflict: boolean): void => {
    if (!multiRoot || !root) return
    let entry = rootStats.get(root.key)
    if (!entry) {
      entry = {
        rootPath: root.logical,
        rootName: root.name,
        fileCount: 0,
        conflictCount: 0,
      }
      rootStats.set(root.key, entry)
    }
    entry.fileCount++
    if (hasConflict) entry.conflictCount++
  }

  type PreparedItem =
    | {
        kind: 'blocked'
        item: CollectedFile
        rootMeta: { rootPath?: string; rootName?: string; rootRelativePath?: string }
        conflictRootMeta: { rootPath?: string; rootName?: string }
        action: TurnUndoAction
        status: Exclude<TurnUndoFileStatus, 'ready'>
        reason: TurnUndoReason
      }
    | {
        kind: 'check'
        item: CollectedFile
        rootMeta: { rootPath?: string; rootName?: string; rootRelativePath?: string }
        conflictRootMeta: { rootPath?: string; rootName?: string }
        matchedRealRoot: string
        checked: Extract<TargetCheck, { ok: true }>
        disk: DiskSnapshot
      }

  const prepared: PreparedItem[] = []
  const gitTargets: { key: string; targetPath: string }[] = []

  const pushBlocked = (
    item: CollectedFile,
    rootMeta: { rootPath?: string; rootName?: string; rootRelativePath?: string },
    conflictRootMeta: { rootPath?: string; rootName?: string },
    action: TurnUndoAction,
    status: Exclude<TurnUndoFileStatus, 'ready'>,
    reason: TurnUndoReason,
    beforeText: string | null,
  ): void => {
    affectedFiles.push({
      path: item.path,
      displayPath: item.displayPath,
      ...rootMeta,
      action,
      status,
      reason,
      beforeText,
      afterText: null,
      editCount: item.ops.length,
    })
    conflicts.push({ path: item.path, ...conflictRootMeta, reason })
    recordRootStat(item.root, true)
  }

  for (const item of collected) {
    const rootMeta =
      multiRoot && item.root
        ? {
            rootPath: item.root.logical,
            rootName: item.root.name,
            rootRelativePath: item.rootRelativePath,
          }
        : {}
    const conflictRootMeta =
      multiRoot && item.root ? { rootPath: item.root.logical, rootName: item.root.name } : {}
    const digestRootMeta = multiRoot && item.root ? { rootPath: item.root.logical } : {}

    if (!item.pathValid || !item.root) {
      fileDigests.push({ path: item.path, exists: false, sha256: null, size: null })
      prepared.push({
        kind: 'blocked',
        item,
        rootMeta: {},
        conflictRootMeta: {},
        action: inferAction(item.ops),
        status: 'unsupported',
        reason: item.pathReason ?? 'outside_workspace',
      })
      continue
    }

    const matchedRealRoot = realRoots.get(item.root.key) ?? null
    if (!matchedRealRoot) {
      fileDigests.push({
        path: item.path,
        ...digestRootMeta,
        exists: false,
        sha256: null,
        size: null,
      })
      prepared.push({
        kind: 'blocked',
        item,
        rootMeta,
        conflictRootMeta,
        action: inferAction(item.ops),
        status: 'conflict',
        reason: 'file_missing',
      })
      continue
    }

    const checked = await resolveSafeTarget(matchedRealRoot, item.rootRelativePath, platform)
    if (!checked.ok) {
      fileDigests.push({
        path: item.path,
        ...digestRootMeta,
        exists: false,
        sha256: null,
        size: null,
      })
      prepared.push({
        kind: 'blocked',
        item,
        rootMeta,
        conflictRootMeta,
        action: inferAction(item.ops),
        status: checked.reason === 'directory_in_way' ? 'conflict' : 'unsupported',
        reason: checked.reason,
      })
      continue
    }

    const disk = await readDiskSnapshot(
      checked,
      item.path,
      multiRoot ? item.root.logical : undefined,
      maxBytes,
    )
    fileDigests.push(disk.digest)

    if (disk.readError) {
      prepared.push({
        kind: 'blocked',
        item,
        rootMeta,
        conflictRootMeta,
        action: inferAction(item.ops),
        status: 'unsupported',
        reason: disk.readError,
      })
      continue
    }

    gitTargets.push({ key: item.key, targetPath: checked.targetPath })
    prepared.push({
      kind: 'check',
      item,
      rootMeta,
      conflictRootMeta,
      matchedRealRoot,
      checked,
      disk,
    })
  }

  const gitStates: Map<string, TurnUndoGitFileState> = await checkTurnUndoGitCleanPaths({
    targets: gitTargets,
    platform,
    ...(options.gitExec ? { exec: options.gitExec } : {}),
  })

  for (const entry of prepared) {
    if (entry.kind === 'blocked') {
      pushBlocked(
        entry.item,
        entry.rootMeta,
        entry.conflictRootMeta,
        entry.action,
        entry.status,
        entry.reason,
        null,
      )
      continue
    }
    const { item, rootMeta, conflictRootMeta, matchedRealRoot, checked, disk } = entry
    const reversed = reverseFileOps({ exists: disk.exists, text: disk.rawText }, item.ops)
    const gitState = gitStates.get(item.key)

    if (!reversed.ok && reversed.status === 'unsupported') {
      pushBlocked(
        item,
        rootMeta,
        conflictRootMeta,
        reversed.action,
        reversed.status,
        reversed.reason,
        disk.textLf,
      )
      continue
    }

    if (gitState?.clean) {
      pushBlocked(
        item,
        rootMeta,
        conflictRootMeta,
        reversed.action,
        'conflict',
        'already_committed',
        disk.textLf,
      )
      continue
    }

    if (!reversed.ok) {
      pushBlocked(
        item,
        rootMeta,
        conflictRootMeta,
        reversed.action,
        reversed.status,
        reversed.reason,
        disk.textLf,
      )
      continue
    }

    const noop =
      disk.exists === reversed.afterExists && (!disk.exists || disk.rawText === reversed.afterText)
    const writeBytes =
      reversed.afterExists && reversed.afterText !== null
        ? Buffer.from(reversed.afterText, 'utf8')
        : null

    affectedFiles.push({
      path: item.path,
      displayPath: item.displayPath,
      ...rootMeta,
      action: reversed.action,
      status: 'ready',
      beforeText: disk.textLf,
      afterText: reversed.afterText === null ? null : crlfToLf(reversed.afterText),
      editCount: item.ops.length,
    })
    recordRootStat(item.root, false)

    writes.push({
      relative: item.path,
      rootRelative: item.rootRelativePath,
      realRoot: matchedRealRoot,
      ...(multiRoot && item.root ? { rootPath: item.root.logical, rootName: item.root.name } : {}),
      targetPath: checked.targetPath,
      action: reversed.action,
      noop,
      originalExists: disk.exists,
      originalDigest: disk.digest,
      originalBytes: disk.rawBytes,
      originalMode: disk.mode,
      originalNlink: disk.nlink,
      writeBytes,
      ...(gitState
        ? { gitInfo: { topLevel: gitState.topLevel, repoRelPath: gitState.repoRelPath } }
        : {}),
    })
  }

  const fingerprint = combinedFingerprint(fileDigests)
  const canApply = !alreadyUndone && affectedFiles.length > 0 && conflicts.length === 0
  const rootSummaries = [...rootStats.values()]

  return {
    multiRoot,
    preview: {
      fingerprint,
      fileDigests,
      affectedFiles,
      conflicts,
      ...(multiRoot && rootSummaries.length > 0 ? { roots: rootSummaries } : {}),
      canApply,
      alreadyUndone,
    },
    writes,
  }
}

/** Computes a read-only preview and current disk fingerprints for undoing one turn. */
export async function previewTurnUndo(options: {
  workRoot: string
  additionalRoots?: readonly string[]
  entries: readonly ToolEntry[]
  platform: Platform
  alreadyUndone?: boolean
  maxBytes?: number
  gitExec?: Exec
}): Promise<TurnUndoPreview> {
  const plan = await buildPlan({
    workRoot: options.workRoot,
    ...(options.additionalRoots ? { additionalRoots: options.additionalRoots } : {}),
    entries: options.entries,
    platform: options.platform,
    alreadyUndone: options.alreadyUndone ?? false,
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.gitExec ? { gitExec: options.gitExec } : {}),
  })
  return plan.preview
}

/** Returns every path whose current digest differs from the preview's `expectedDigests`. */
export function diffFileDigests(
  expected: readonly TurnUndoFileDigest[],
  actual: readonly TurnUndoFileDigest[],
): string[] {
  const expectedMap = new Map(expected.map((d) => [digestKey(d), d]))
  const actualMap = new Map(actual.map((d) => [digestKey(d), d]))
  const allKeys = new Set([...expectedMap.keys(), ...actualMap.keys()])
  const changed: string[] = []
  for (const key of allKeys) {
    const a = expectedMap.get(key)
    const b = actualMap.get(key)
    if (!a || !b || a.exists !== b.exists || a.sha256 !== b.sha256 || a.size !== b.size) {
      changed.push((b ?? a)!.path)
    }
  }
  changed.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return changed
}

type InPlaceHandleWrapper = (handle: FileHandle, targetPath: string) => InPlaceHandle

async function writeInPlace(
  targetPath: string,
  bytes: Buffer,
  maxBackupBytes: number,
  wrapInPlaceHandle?: InPlaceHandleWrapper,
): Promise<void> {
  const rawHandle = await open(targetPath, 'r+')
  const handle: InPlaceHandle = wrapInPlaceHandle
    ? wrapInPlaceHandle(rawHandle, targetPath)
    : rawHandle
  try {
    await writeHandleInPlace(handle, bytes, maxBackupBytes)
  } catch (error) {
    await rawHandle.close().catch(() => {})
    throw error
  }
  await rawHandle.close()
}

async function replaceFileAtomic(
  targetPath: string,
  bytes: Buffer,
  mode: number,
  nlink: number,
  platform: Platform,
  maxBackupBytes: number,
  wrapInPlaceHandle?: InPlaceHandleWrapper,
): Promise<void> {
  if (nlink > 1) {
    await writeInPlace(targetPath, bytes, maxBackupBytes, wrapInPlaceHandle)
    return
  }
  const api = platform === 'win32' ? path.win32 : path.posix
  const temp = api.join(
    api.dirname(targetPath),
    `.${api.basename(targetPath)}.${randomBytes(4).toString('hex')}.kettu-undo-tmp`,
  )
  const fileMode = mode & 0o7777
  const handle = await open(temp, 'wx', fileMode || 0o666)
  try {
    await handle.writeFile(bytes)
    await preserveFileMode(handle, fileMode, platform)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(temp).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    await rename(temp, targetPath)
  } catch (error) {
    await unlink(temp).catch(() => {})
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
    if (platform !== 'win32' || !RENAME_REFUSED.has(code)) throw error
    await writeInPlace(targetPath, bytes, maxBackupBytes, wrapInPlaceHandle)
  }
}

async function ensureSafeParentDirs(
  realRoot: string,
  relative: string,
  platform: Platform,
): Promise<{ parentDir: string; createdDirs: string[] }> {
  const api = platform === 'win32' ? path.win32 : path.posix
  const dirSegments = relative.split('/').slice(0, -1)
  let current = realRoot
  const createdDirs: string[] = []

  for (const segment of dirSegments) {
    const next = api.join(current, segment)
    let created = false
    try {
      await mkdir(next)
      created = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error
    }
    const realNext = await realpath(next)
    if (!withinRoot(realRoot, realNext, platform)) {
      if (created) await rmdir(next).catch(() => {})
      throw new Error(`Target directory escapes workspace: ${relative}`)
    }
    if (!(await stat(realNext)).isDirectory()) {
      throw new Error(`Parent path is not a directory: ${relative}`)
    }
    if (created) createdDirs.push(realNext)
    current = realNext
  }

  return { parentDir: current, createdDirs }
}

async function createFileExclusive(
  targetPath: string,
  bytes: Buffer,
  platform: Platform,
  mode?: number,
): Promise<void> {
  const fileMode = mode ? mode & 0o7777 : 0o666
  const handle = await open(targetPath, 'wx', fileMode)
  try {
    await handle.writeFile(bytes)
    if (mode) await preserveFileMode(handle, fileMode, platform)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(targetPath).catch(() => {})
    throw error
  }
  await handle.close()
}

interface RollbackRecord {
  plan: PlannedWrite
  createdDirs: string[]
  finalPath: string
  mode?: number
  nlink?: number
}

async function readCurrentDigest(
  target: Extract<TargetCheck, { ok: true }>,
  digestPath: string,
  rootPath: string | undefined,
  maxBytes: number,
): Promise<TurnUndoFileDigest> {
  try {
    const snapshot = await readDiskSnapshot(target, digestPath, rootPath, maxBytes)
    return snapshot.digest
  } catch (error) {
    if (isGone(error)) {
      return {
        path: digestPath,
        ...(rootPath ? { rootPath } : {}),
        exists: false,
        sha256: null,
        size: null,
      }
    }
    throw error
  }
}

function sameFileDigest(a: TurnUndoFileDigest, b: TurnUndoFileDigest): boolean {
  return a.exists === b.exists && a.sha256 === b.sha256 && a.size === b.size
}

async function fileMatchesBytes(targetPath: string, expected: Buffer): Promise<boolean> {
  let info: Stats
  try {
    info = await lstat(targetPath)
  } catch {
    return false
  }
  if (!info.isFile() || info.size !== expected.length) return false
  const handle = await open(targetPath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(info.size)
    let filled = 0
    while (filled < info.size) {
      const { bytesRead } = await handle.read(buffer, filled, info.size - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return filled === expected.length && buffer.subarray(0, filled).equals(expected)
  } finally {
    await handle.close()
  }
}

async function rollbackApplied(
  records: readonly RollbackRecord[],
  platform: Platform,
  maxBackupBytes: number,
  wrapInPlaceHandle?: InPlaceHandleWrapper,
): Promise<void> {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!
    const { plan, finalPath, createdDirs } = record
    try {
      if (plan.action === 'revert' && plan.originalBytes !== null) {
        // Only roll back files that still hold the bytes we wrote so unexpected newer edits are preserved.
        if (plan.writeBytes === null || (await fileMatchesBytes(finalPath, plan.writeBytes))) {
          await replaceFileAtomic(
            finalPath,
            plan.originalBytes,
            record.mode ?? plan.originalMode ?? 0o666,
            record.nlink ?? plan.originalNlink,
            platform,
            maxBackupBytes,
            wrapInPlaceHandle,
          )
        }
      } else if (plan.action === 'delete' && plan.originalBytes !== null) {
        await createFileExclusive(
          finalPath,
          plan.originalBytes,
          platform,
          plan.originalMode ?? undefined,
        )
      } else if (plan.action === 'restore') {
        if (await fileMatchesBytes(finalPath, plan.writeBytes ?? Buffer.alloc(0))) {
          await unlink(finalPath).catch(() => {})
          for (let d = createdDirs.length - 1; d >= 0; d--) {
            await rmdir(createdDirs[d]!).catch(() => {})
          }
        }
      }
    } catch {
      // Best-effort rollback: keep restoring the remaining files even if one fails.
    }
  }
}

/**
 * Re-verifies every affected file against `expectedDigests` and conflict rules before writing a
 * single byte. Writes all changes cleanly (with rollback on unexpected mid-write I/O errors), or
 * returns `stale` / `conflict` with zero bytes written.
 */
export async function applyTurnUndo(options: {
  workRoot: string
  additionalRoots?: readonly string[]
  entries: readonly ToolEntry[]
  expectedDigests: readonly TurnUndoFileDigest[]
  platform: Platform
  alreadyUndone?: boolean
  maxBytes?: number
  gitExec?: Exec
  /** Optional hook for testing mid-write rollback on unexpected I/O errors or TOCTOU races. */
  beforeWrite?: (relative: string, index: number) => void | Promise<void>
  /** Wraps the open FileHandle used during in-place writes, for tests. */
  wrapInPlaceHandle?: InPlaceHandleWrapper
}): Promise<TurnUndoResult> {
  const { workRoot, additionalRoots, entries, expectedDigests, platform } = options
  const maxBytes = options.maxBytes ?? FILE_READ_LIMIT
  const buildPlanOptions = {
    workRoot,
    ...(additionalRoots ? { additionalRoots } : {}),
    entries,
    platform,
    alreadyUndone: options.alreadyUndone ?? false,
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.gitExec ? { gitExec: options.gitExec } : {}),
  }
  const plan = await buildPlan(buildPlanOptions)

  // 1. Check whether any file on disk changed since the preview was generated.
  const changedPaths = diffFileDigests(expectedDigests, plan.preview.fileDigests)
  if (changedPaths.length > 0) {
    return {
      status: 'stale',
      changedPaths,
      preview: plan.preview,
    }
  }

  // 2. Refuse to write anything if any file has a conflict, is unsupported, or already undone.
  if (!plan.preview.canApply || plan.preview.conflicts.length > 0) {
    return {
      status: 'conflict',
      preview: plan.preview,
    }
  }

  // 3. Apply every planned filesystem change with per-file TOCTOU digest revalidation and rollback.
  const api = platform === 'win32' ? path.win32 : path.posix
  const applied: RollbackRecord[] = []
  const revertedFiles: string[] = []
  const deletedFiles: string[] = []
  const restoredFiles: string[] = []
  const appliedByRoot = new Map<string, { rootPath: string; rootName: string; fileCount: number }>()

  const countAppliedRoot = (write: PlannedWrite): void => {
    if (!plan.multiRoot || !write.rootPath || !write.rootName) return
    const key = pathKey(write.rootPath, platform)
    let entry = appliedByRoot.get(key)
    if (!entry) {
      entry = { rootPath: write.rootPath, rootName: write.rootName, fileCount: 0 }
      appliedByRoot.set(key, entry)
    }
    entry.fileCount++
  }

  const recoverMidUndoChange = async (changedRelative: string): Promise<TurnUndoResult> => {
    await rollbackApplied(applied, platform, maxBytes, options.wrapInPlaceHandle)
    const refreshed = await buildPlan(buildPlanOptions)
    const refreshedChanged = diffFileDigests(expectedDigests, refreshed.preview.fileDigests)
    return {
      status: 'stale',
      changedPaths: refreshedChanged.length > 0 ? refreshedChanged : [changedRelative],
      preview: refreshed.preview,
    }
  }

  try {
    for (let i = 0; i < plan.writes.length; i++) {
      const write = plan.writes[i]!
      if (write.noop) continue
      await options.beforeWrite?.(write.relative, i)

      // Final TOCTOU safety and digest guard immediately before touching disk.
      const recheck = await resolveSafeTarget(write.realRoot, write.rootRelative, platform)
      if (!recheck.ok) {
        throw new Error(`Unsafe undo target (${recheck.reason}): ${write.relative}`)
      }
      const currentDigest = await readCurrentDigest(
        recheck,
        write.relative,
        plan.multiRoot ? write.rootPath : undefined,
        maxBytes,
      )
      if (!sameFileDigest(write.originalDigest, currentDigest)) {
        return await recoverMidUndoChange(write.relative)
      }
      if (
        write.gitInfo &&
        (await recheckSingleFileGitClean({
          ...write.gitInfo,
          platform,
          ...(options.gitExec ? { exec: options.gitExec } : {}),
        }))
      ) {
        await rollbackApplied(applied, platform, maxBytes, options.wrapInPlaceHandle)
        const refreshed = await buildPlan(buildPlanOptions)
        return { status: 'conflict', preview: refreshed.preview }
      }

      if (write.action === 'delete') {
        try {
          await unlink(recheck.targetPath)
        } catch (error) {
          if (isGone(error)) return await recoverMidUndoChange(write.relative)
          throw error
        }
        applied.push({ plan: write, createdDirs: [], finalPath: recheck.targetPath })
        deletedFiles.push(write.relative)
        countAppliedRoot(write)
      } else if (write.action === 'restore') {
        const { parentDir, createdDirs } = await ensureSafeParentDirs(
          write.realRoot,
          write.rootRelative,
          platform,
        )
        const finalPath = api.join(parentDir, api.basename(write.rootRelative))
        try {
          await createFileExclusive(finalPath, write.writeBytes ?? Buffer.alloc(0), platform)
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') {
            for (let d = createdDirs.length - 1; d >= 0; d--) {
              await rmdir(createdDirs[d]!).catch(() => {})
            }
            return await recoverMidUndoChange(write.relative)
          }
          throw error
        }
        applied.push({ plan: write, createdDirs, finalPath })
        restoredFiles.push(write.relative)
        countAppliedRoot(write)
      } else {
        const mode = recheck.info?.mode ?? write.originalMode ?? 0o666
        const nlink = recheck.info?.nlink ?? write.originalNlink
        await replaceFileAtomic(
          recheck.targetPath,
          write.writeBytes ?? Buffer.alloc(0),
          mode,
          nlink,
          platform,
          maxBytes,
          options.wrapInPlaceHandle,
        )
        applied.push({ plan: write, createdDirs: [], finalPath: recheck.targetPath, mode, nlink })
        revertedFiles.push(write.relative)
        countAppliedRoot(write)
      }
    }
  } catch (error) {
    await rollbackApplied(applied, platform, maxBytes, options.wrapInPlaceHandle)
    throw error
  }

  const appliedRoots = [...appliedByRoot.values()]
  return {
    status: 'applied',
    revertedFiles,
    deletedFiles,
    restoredFiles,
    ...(plan.multiRoot && appliedRoots.length > 0 ? { roots: appliedRoots } : {}),
  }
}
