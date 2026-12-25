// Extracts target file paths from patch/diff tool payloads (`apply_patch` envelopes,
// unified/git diffs, and structured path fields) so workflow `allowed_paths` and permission
// gates can verify every file a patch touches and fail closed when targets cannot be proven.

import path from 'node:path'
import { toLf } from './session-updates'

const APPLY_PATCH_BEGIN = /^\*\*\* Begin Patch(?:\s+\*\*\*)?\s*$/
const APPLY_PATCH_END = /^\*\*\* End Patch(?:\s+\*\*\*)?\s*$/
const APPLY_PATCH_EOF = /^\*\*\* End of File(?:\s+\*\*\*)?\s*$/
const APPLY_PATCH_FILE_HEADER = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):(.*)$/
const UNIFIED_HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const DIFF_GIT_HEADER = /^diff --git (.+)$/
const RENAME_OR_COPY = /^(rename from|rename to|copy from|copy to) (.+)$/
const BINARY_FILES_HEADER = /^Binary files (.+) differ$/
const INDEX_HEADER = /^Index:[ \t]*(.*)$/
const UNIFIED_OLD_HEADER = /^---[ \t]/
const UNIFIED_NEW_HEADER = /^\+\+\+[ \t]/

const PATCH_TEXT_KEYS = ['patchText', 'patch_text', 'patch', 'input', 'diff'] as const
const STRUCTURED_PATH_KEYS = [
  'path',
  'filePath',
  'file_path',
  'file',
  'filename',
  'targetPath',
  'target_path',
  'oldPath',
  'old_path',
  'newPath',
  'new_path',
  'movePath',
  'move_path',
  'sourcePath',
  'source_path',
  'destPath',
  'dest_path',
  'destinationPath',
  'destination_path',
  'notebook_path',
  'notebookPath',
] as const
const MOVE_PATH_KEYS = ['from', 'to', 'source', 'destination', 'dest'] as const

type PatchTextParseResult =
  { status: 'paths'; paths: string[] } | { status: 'hunk_only' } | { status: 'invalid' }

type DiffGitParseResult =
  { status: 'ok'; paths: string[] } | { status: 'ambiguous' } | { status: 'invalid' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidPathToken(value: string): boolean {
  return (
    value !== '' &&
    value.trim() !== '' &&
    !value.includes('\0') &&
    !value.includes('\n') &&
    !value.includes('\r')
  )
}

function resolveTarget(file: string, cwd?: string): string {
  if (cwd === undefined) return file
  return path.isAbsolute(file) ? file : path.resolve(cwd, file)
}

/** Decodes a git C-quoted path (e.g. `"a/docs/caf\303\251.md"`), or returns unquoted text as is. */
function unquoteGitPath(raw: string): string | null {
  if (!raw.startsWith('"')) return isValidPathToken(raw) ? raw : null
  if (raw.length < 2 || !raw.endsWith('"')) return null
  const bytes: number[] = []
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!
    if (ch !== '\\') {
      for (const byte of Buffer.from(ch, 'utf8')) bytes.push(byte)
      continue
    }
    i++
    if (i >= raw.length - 1) return null
    const esc = raw[i]!
    switch (esc) {
      case 'a':
        bytes.push(0x07)
        break
      case 'b':
        bytes.push(0x08)
        break
      case 't':
        bytes.push(0x09)
        break
      case 'n':
        bytes.push(0x0a)
        break
      case 'v':
        bytes.push(0x0b)
        break
      case 'f':
        bytes.push(0x0c)
        break
      case 'r':
        bytes.push(0x0d)
        break
      case '"':
        bytes.push(0x22)
        break
      case '\\':
        bytes.push(0x5c)
        break
      default: {
        if (esc >= '0' && esc <= '7' && i + 2 < raw.length - 1) {
          const oct = raw.slice(i, i + 3)
          if (/^[0-7]{3}$/.test(oct)) {
            bytes.push(parseInt(oct, 8))
            i += 2
            break
          }
        }
        return null
      }
    }
  }
  const decoded = Buffer.from(bytes).toString('utf8')
  return isValidPathToken(decoded) ? decoded : null
}

/** Finds the closing index of a C-quoted string starting at `start`, or -1 if unterminated. */
function findClosingQuote(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '"') return i
  }
  return -1
}

/** Parses the path portion of a `--- ` or `+++ ` unified diff header, stripping any `\t` timestamp. */
function parseUnifiedHeaderPath(rest: string): string | null {
  if (rest.startsWith('"')) {
    const end = findClosingQuote(rest, 0)
    if (end < 0) return null
    const trailing = rest.slice(end + 1)
    if (trailing !== '' && !/^[ \t]/.test(trailing)) return null
    return unquoteGitPath(rest.slice(0, end + 1))
  }
  const tab = rest.indexOf('\t')
  const beforeTab = tab >= 0 ? rest.slice(0, tab) : rest
  const trimmed = beforeTab.trim()
  return isValidPathToken(trimmed) ? trimmed : null
}

function stripGitPrefixPair(
  oldRaw: string,
  newRaw: string,
): { oldPath: string | null; newPath: string | null } | null {
  const strip =
    (oldRaw.startsWith('a/') && newRaw.startsWith('b/')) ||
    (oldRaw === '/dev/null' && newRaw.startsWith('b/')) ||
    (oldRaw.startsWith('a/') && newRaw === '/dev/null')
  const oldPath = oldRaw === '/dev/null' ? null : strip ? oldRaw.slice(2) : oldRaw
  const newPath = newRaw === '/dev/null' ? null : strip ? newRaw.slice(2) : newRaw
  if (oldPath !== null && !isValidPathToken(oldPath)) return null
  if (newPath !== null && !isValidPathToken(newPath)) return null
  if (oldPath === null && newPath === null) return null
  return { oldPath, newPath }
}

/** Parses the two file paths after `diff --git `. */
function parseDiffGitPaths(rest: string): DiffGitParseResult {
  const trimmed = rest.trim()
  if (trimmed === '') return { status: 'invalid' }
  let leftRaw: string | null = null
  let rightRaw: string | null = null

  if (trimmed.startsWith('"')) {
    const end = findClosingQuote(trimmed, 0)
    if (end < 0 || trimmed[end + 1] !== ' ') return { status: 'invalid' }
    leftRaw = unquoteGitPath(trimmed.slice(0, end + 1))
    const rightToken = trimmed.slice(end + 2).trim()
    rightRaw = unquoteGitPath(rightToken)
  } else if (trimmed.endsWith('"')) {
    // Unquoted left path followed by a quoted right path: scan for the opening quote after space.
    let quoteStart = -1
    for (let i = 1; i < trimmed.length - 1; i++) {
      if (trimmed[i] === ' ' && trimmed[i + 1] === '"') {
        const end = findClosingQuote(trimmed, i + 1)
        if (end === trimmed.length - 1) {
          quoteStart = i + 1
          break
        }
      }
    }
    if (quoteStart < 0) return { status: 'invalid' }
    leftRaw = trimmed.slice(0, quoteStart - 1)
    rightRaw = unquoteGitPath(trimmed.slice(quoteStart))
  } else {
    // Both sides unquoted. Handle identical paths (even with spaces) first, then unique ` b/`.
    if ((trimmed.length - 1) % 2 === 0) {
      const mid = (trimmed.length - 1) / 2
      if (trimmed[mid] === ' ') {
        const candidateLeft = trimmed.slice(0, mid)
        const candidateRight = trimmed.slice(mid + 1)
        if (
          candidateLeft === candidateRight ||
          (candidateLeft.startsWith('a/') &&
            candidateRight.startsWith('b/') &&
            candidateLeft.slice(2) === candidateRight.slice(2))
        ) {
          leftRaw = candidateLeft
          rightRaw = candidateRight
        }
      }
    }
    if (leftRaw === null) {
      if (trimmed.startsWith('a/')) {
        const first = trimmed.indexOf(' b/')
        const last = trimmed.lastIndexOf(' b/')
        if (first > 0 && first === last) {
          leftRaw = trimmed.slice(0, first)
          rightRaw = trimmed.slice(first + 1)
        } else if (first > 0) {
          return { status: 'ambiguous' }
        }
      }
      if (leftRaw === null) {
        const firstSpace = trimmed.indexOf(' ')
        const lastSpace = trimmed.lastIndexOf(' ')
        if (firstSpace > 0 && firstSpace === lastSpace) {
          leftRaw = trimmed.slice(0, firstSpace)
          rightRaw = trimmed.slice(firstSpace + 1)
        } else {
          return { status: 'ambiguous' }
        }
      }
    }
  }

  if (
    leftRaw === null ||
    rightRaw === null ||
    !isValidPathToken(leftRaw) ||
    !isValidPathToken(rightRaw)
  ) {
    return { status: 'invalid' }
  }
  const pair = stripGitPrefixPair(leftRaw, rightRaw)
  if (!pair) return { status: 'invalid' }
  const out: string[] = []
  if (pair.oldPath) out.push(pair.oldPath)
  if (pair.newPath && pair.newPath !== pair.oldPath) out.push(pair.newPath)
  return out.length > 0 ? { status: 'ok', paths: out } : { status: 'invalid' }
}

/** Parses the two file paths inside `Binary files <left> and <right> differ`. */
function parseBinaryFilesPaths(
  body: string,
): { oldPath: string | null; newPath: string | null } | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  let leftRaw: string | null = null
  let rightRaw: string | null = null

  if (trimmed.startsWith('"')) {
    const end = findClosingQuote(trimmed, 0)
    if (end < 0 || !trimmed.slice(end + 1).startsWith(' and ')) return null
    leftRaw = unquoteGitPath(trimmed.slice(0, end + 1))
    rightRaw = unquoteGitPath(trimmed.slice(end + 6).trim())
  } else if (trimmed.endsWith('"')) {
    let splitAt = -1
    for (let i = 1; i < trimmed.length - 5; i++) {
      if (trimmed.slice(i, i + 6) === ' and "') {
        const end = findClosingQuote(trimmed, i + 5)
        if (end === trimmed.length - 1) {
          splitAt = i
          break
        }
      }
    }
    if (splitAt < 0) return null
    leftRaw = trimmed.slice(0, splitAt)
    rightRaw = unquoteGitPath(trimmed.slice(splitAt + 5))
  } else {
    if ((trimmed.length - 5) % 2 === 0) {
      const mid = (trimmed.length - 5) / 2
      if (trimmed.slice(mid, mid + 5) === ' and ') {
        const candidateLeft = trimmed.slice(0, mid)
        const candidateRight = trimmed.slice(mid + 5)
        if (
          candidateLeft === candidateRight ||
          (candidateLeft.startsWith('a/') &&
            candidateRight.startsWith('b/') &&
            candidateLeft.slice(2) === candidateRight.slice(2))
        ) {
          leftRaw = candidateLeft
          rightRaw = candidateRight
        }
      }
    }
    if (leftRaw === null) {
      if (trimmed.startsWith('/dev/null and ')) {
        leftRaw = '/dev/null'
        rightRaw = trimmed.slice('/dev/null and '.length)
      } else if (trimmed.endsWith(' and /dev/null')) {
        leftRaw = trimmed.slice(0, trimmed.length - ' and /dev/null'.length)
        rightRaw = '/dev/null'
      } else {
        const first = trimmed.indexOf(' and ')
        const last = trimmed.lastIndexOf(' and ')
        if (first > 0 && first === last) {
          leftRaw = trimmed.slice(0, first)
          rightRaw = trimmed.slice(first + 5)
        } else if (first > 0 && trimmed.startsWith('a/')) {
          const firstB = trimmed.indexOf(' and b/')
          const lastB = trimmed.lastIndexOf(' and b/')
          if (firstB > 0 && firstB === lastB) {
            leftRaw = trimmed.slice(0, firstB)
            rightRaw = trimmed.slice(firstB + 5)
          } else {
            return null
          }
        } else {
          return null
        }
      }
    }
  }

  if (
    leftRaw === null ||
    rightRaw === null ||
    !isValidPathToken(leftRaw) ||
    !isValidPathToken(rightRaw)
  ) {
    return null
  }
  return stripGitPrefixPair(leftRaw, rightRaw)
}

interface AmbiguousGitDiffState {
  renameFrom: boolean
  renameTo: boolean
  copyFrom: boolean
  copyTo: boolean
}

/** Parses patch text and classifies whether target file paths were extracted cleanly. */
function parsePatchText(patchText: string): PatchTextParseResult {
  const normalized = toLf(patchText)
  if (normalized.trim() === '') return { status: 'invalid' }

  const lines = normalized.split('\n')
  const paths: string[] = []
  const seen = new Set<string>()
  let inApplyPatch = false
  let sawApplyPatchEnvelope = false
  let sawGitDiff = false
  let pendingAmbiguousGitDiff: AmbiguousGitDiffState | null = null
  let oldRemaining = 0
  let newRemaining = 0
  let sawHunk = false

  const addPath = (rawPath: string): boolean => {
    if (!isValidPathToken(rawPath)) return false
    if (!seen.has(rawPath)) {
      seen.add(rawPath)
      paths.push(rawPath)
    }
    return true
  }

  const startsUnifiedFileHeaderAt = (index: number): boolean =>
    UNIFIED_OLD_HEADER.test(lines[index]!) &&
    index + 1 < lines.length &&
    UNIFIED_NEW_HEADER.test(lines[index + 1]!)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!

    if (oldRemaining === 0 && newRemaining === 0) {
      if (APPLY_PATCH_BEGIN.test(line)) {
        if (pendingAmbiguousGitDiff) return { status: 'invalid' }
        inApplyPatch = true
        sawApplyPatchEnvelope = true
        continue
      }
      if (APPLY_PATCH_END.test(line)) {
        inApplyPatch = false
        continue
      }
      const applyFile = APPLY_PATCH_FILE_HEADER.exec(line)
      if (applyFile) {
        if (pendingAmbiguousGitDiff) return { status: 'invalid' }
        inApplyPatch = true
        sawApplyPatchEnvelope = true
        if (!addPath(applyFile[1]!.trim())) return { status: 'invalid' }
        continue
      }
      if (inApplyPatch) {
        if (APPLY_PATCH_EOF.test(line)) continue
        if (line.startsWith('*** ')) return { status: 'invalid' }
        if (DIFF_GIT_HEADER.test(line)) {
          inApplyPatch = false
        } else {
          continue
        }
      }
    }

    if (oldRemaining > 0 || newRemaining > 0) {
      // Guard against inflated `@@ -1,999 +1,999 @@` hunk counts hiding a new file's headers.
      if (startsUnifiedFileHeaderAt(i)) {
        const nextAfter = i + 2 < lines.length ? lines[i + 2]! : null
        const looksLikeFileHeader =
          oldRemaining === 0 ||
          nextAfter === '@@' ||
          (nextAfter !== null && nextAfter.startsWith('@@ '))
        if (looksLikeFileHeader) {
          oldRemaining = 0
          newRemaining = 0
        }
      }
      if (oldRemaining > 0 || newRemaining > 0) {
        if (line.startsWith('-')) {
          if (oldRemaining > 0) {
            oldRemaining--
            continue
          }
          oldRemaining = 0
          newRemaining = 0
        } else if (line.startsWith('+')) {
          if (newRemaining > 0) {
            newRemaining--
            continue
          }
          oldRemaining = 0
          newRemaining = 0
        } else if (line.startsWith(' ') || line === '') {
          if (oldRemaining > 0 && newRemaining > 0) {
            oldRemaining--
            newRemaining--
            continue
          }
          oldRemaining = 0
          newRemaining = 0
        } else if (line.startsWith('\\')) {
          continue
        } else {
          oldRemaining = 0
          newRemaining = 0
        }
      }
    }

    // Re-check `apply_patch` markers if a hunk just ended early.
    if (APPLY_PATCH_BEGIN.test(line)) {
      if (pendingAmbiguousGitDiff) return { status: 'invalid' }
      inApplyPatch = true
      sawApplyPatchEnvelope = true
      continue
    }
    const applyFileAfterHunk = APPLY_PATCH_FILE_HEADER.exec(line)
    if (applyFileAfterHunk) {
      if (pendingAmbiguousGitDiff) return { status: 'invalid' }
      inApplyPatch = true
      sawApplyPatchEnvelope = true
      if (!addPath(applyFileAfterHunk[1]!.trim())) return { status: 'invalid' }
      continue
    }

    const hunk = UNIFIED_HUNK_HEADER.exec(line)
    if (hunk) {
      if (pendingAmbiguousGitDiff) return { status: 'invalid' }
      sawHunk = true
      oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2])
      newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4])
      continue
    }

    const diffGit = DIFF_GIT_HEADER.exec(line)
    if (diffGit) {
      if (pendingAmbiguousGitDiff) return { status: 'invalid' }
      sawGitDiff = true
      const parsed = parseDiffGitPaths(diffGit[1]!)
      if (parsed.status === 'invalid') return { status: 'invalid' }
      if (parsed.status === 'ambiguous') {
        pendingAmbiguousGitDiff = {
          renameFrom: false,
          renameTo: false,
          copyFrom: false,
          copyTo: false,
        }
      } else {
        for (const target of parsed.paths) {
          if (!addPath(target)) return { status: 'invalid' }
        }
      }
      continue
    }

    const renameOrCopy = RENAME_OR_COPY.exec(line)
    if (renameOrCopy) {
      const kind = renameOrCopy[1]!
      const target = unquoteGitPath(renameOrCopy[2]!.trim())
      if (!target || !addPath(target)) return { status: 'invalid' }
      if (pendingAmbiguousGitDiff) {
        if (kind === 'rename from') pendingAmbiguousGitDiff.renameFrom = true
        else if (kind === 'rename to') pendingAmbiguousGitDiff.renameTo = true
        else if (kind === 'copy from') pendingAmbiguousGitDiff.copyFrom = true
        else if (kind === 'copy to') pendingAmbiguousGitDiff.copyTo = true
        if (
          (pendingAmbiguousGitDiff.renameFrom && pendingAmbiguousGitDiff.renameTo) ||
          (pendingAmbiguousGitDiff.copyFrom && pendingAmbiguousGitDiff.copyTo)
        ) {
          pendingAmbiguousGitDiff = null
        }
      }
      continue
    }

    const binary = BINARY_FILES_HEADER.exec(line)
    if (binary) {
      const pair = parseBinaryFilesPaths(binary[1]!)
      if (!pair) return { status: 'invalid' }
      if (pair.oldPath && !addPath(pair.oldPath)) return { status: 'invalid' }
      if (pair.newPath && !addPath(pair.newPath)) return { status: 'invalid' }
      if (pendingAmbiguousGitDiff && pair.oldPath !== null && pair.newPath !== null) {
        pendingAmbiguousGitDiff = null
      }
      continue
    }

    const indexHeader = INDEX_HEADER.exec(line)
    if (indexHeader) {
      if (pendingAmbiguousGitDiff) return { status: 'invalid' }
      if (!addPath(indexHeader[1]!.trim())) return { status: 'invalid' }
      continue
    }

    if (startsUnifiedFileHeaderAt(i)) {
      const oldRaw = parseUnifiedHeaderPath(lines[i]!.slice(4))
      const newRaw = parseUnifiedHeaderPath(lines[i + 1]!.slice(4))
      if (oldRaw === null || newRaw === null) return { status: 'invalid' }
      const pair = stripGitPrefixPair(oldRaw, newRaw)
      if (!pair) return { status: 'invalid' }
      if (pair.oldPath && !addPath(pair.oldPath)) return { status: 'invalid' }
      if (pair.newPath && !addPath(pair.newPath)) return { status: 'invalid' }
      if (pendingAmbiguousGitDiff && pair.oldPath !== null && pair.newPath !== null) {
        pendingAmbiguousGitDiff = null
      }
      i++
      continue
    }
  }

  if (pendingAmbiguousGitDiff) return { status: 'invalid' }
  if (paths.length > 0) return { status: 'paths', paths }
  if (sawHunk && !sawApplyPatchEnvelope && !sawGitDiff) return { status: 'hunk_only' }
  return { status: 'invalid' }
}

/**
 * Extracts every target file path referenced in a raw patch/diff string (`apply_patch` envelopes
 * and unified/git diffs), in order without duplicates. Returns `[]` when the patch has no
 * verifiable target paths or contains malformed headers so permission gates fail closed.
 */
export function extractPatchTextPaths(patchText: string, cwd?: string): string[] {
  const parsed = parsePatchText(patchText)
  if (parsed.status !== 'paths') return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const target of parsed.paths) {
    const resolved = resolveTarget(target, cwd)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      out.push(resolved)
    }
  }
  return out
}

interface CollectOptions {
  includeMoveKeys?: boolean
  allowContentAsPatch?: boolean
}

function hasPatchMarkers(text: string): boolean {
  const lines = toLf(text).split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (
      APPLY_PATCH_BEGIN.test(line) ||
      APPLY_PATCH_FILE_HEADER.test(line) ||
      DIFF_GIT_HEADER.test(line)
    ) {
      return true
    }
    if (
      UNIFIED_OLD_HEADER.test(line) &&
      i + 1 < lines.length &&
      UNIFIED_NEW_HEADER.test(lines[i + 1]!)
    ) {
      return true
    }
  }
  return false
}

function collectObjectPatchPaths(
  obj: Record<string, unknown>,
  out: string[],
  seen: Set<string>,
  cwd: string | undefined,
  options: CollectOptions,
  depth = 0,
): boolean {
  if (depth > 3) return false
  const addResolved = (raw: string): boolean => {
    if (!isValidPathToken(raw)) return false
    const resolved = resolveTarget(raw, cwd)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      out.push(resolved)
    }
    return true
  }

  let sawStructuredPath = false
  for (const key of STRUCTURED_PATH_KEYS) {
    const value = obj[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !addResolved(value)) return false
    sawStructuredPath = true
  }

  if (options.includeMoveKeys) {
    for (const key of MOVE_PATH_KEYS) {
      const value = obj[key]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string' || !addResolved(value)) return false
      sawStructuredPath = true
    }
  }

  // Codex-style nested `kind: { type: 'update', move_path: '...' }`.
  if (isRecord(obj.kind)) {
    for (const key of ['move_path', 'movePath'] as const) {
      const value = obj.kind[key]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string' || !addResolved(value)) return false
      sawStructuredPath = true
    }
  }

  let sawPatchText = false
  for (const key of PATCH_TEXT_KEYS) {
    const value = obj[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') return false
    if (value.trim() === '') return false
    sawPatchText = true
    const parsed = parsePatchText(value)
    if (parsed.status === 'invalid') return false
    if (parsed.status === 'paths') {
      for (const target of parsed.paths) {
        if (!addResolved(target)) return false
      }
    }
  }

  if (
    options.allowContentAsPatch &&
    typeof obj.content === 'string' &&
    obj.content.trim() !== '' &&
    ((!sawStructuredPath && !sawPatchText && depth === 0) || hasPatchMarkers(obj.content))
  ) {
    const parsed = parsePatchText(obj.content)
    if (parsed.status === 'invalid') return false
    if (parsed.status === 'paths') {
      for (const target of parsed.paths) {
        if (!addResolved(target)) return false
      }
    }
  }

  if (obj.paths !== undefined) {
    if (!Array.isArray(obj.paths)) return false
    for (const item of obj.paths) {
      if (typeof item !== 'string' || !addResolved(item)) return false
    }
  }

  for (const arrayKey of ['files', 'changes', 'patches'] as const) {
    const list = obj[arrayKey]
    if (list === undefined) continue
    if (!Array.isArray(list)) return false
    for (const item of list) {
      const before = out.length
      if (typeof item === 'string') {
        if (arrayKey === 'patches') {
          const parsed = parsePatchText(item)
          if (parsed.status !== 'paths') return false
          for (const target of parsed.paths) {
            if (!addResolved(target)) return false
          }
        } else if (!addResolved(item)) {
          return false
        }
      } else if (isRecord(item)) {
        const subPaths: string[] = []
        const subSeen = new Set<string>()
        if (
          !collectObjectPatchPaths(
            item,
            subPaths,
            subSeen,
            cwd,
            { ...options, allowContentAsPatch: false },
            depth + 1,
          )
        ) {
          return false
        }
        if (subPaths.length === 0) return false
        for (const target of subPaths) {
          if (!seen.has(target)) {
            seen.add(target)
            out.push(target)
          }
        }
      } else {
        return false
      }
      if (out.length === before && seen.size === 0) return false
    }
  }

  return true
}

/**
 * Extracts every target file path from a `patch` / `apply_patch` tool input (raw patch string,
 * `patchText`/`patch`/`input`/`diff` fields, structured path fields, or file/change lists).
 * Fails closed (`[]`) if any patch field is unparseable or any structured entry cannot be
 * verified.
 */
export function extractPatchInputPaths(input: unknown, cwd?: string): string[] {
  if (typeof input === 'string') return extractPatchTextPaths(input, cwd)
  if (!isRecord(input)) return []
  const out: string[] = []
  const seen = new Set<string>()
  if (!collectObjectPatchPaths(input, out, seen, cwd, { allowContentAsPatch: true })) return []
  return out
}

/**
 * Extracts target file paths from a generic file-mutating tool input (`edit`, `delete`, `move`),
 * treating `content` as file body rather than patch text and recognizing move keys (`from`/`to`/
 * `source`/`destination`/`dest`) only for `move` tools.
 */
export function extractMutationInputPaths(
  toolKind: 'edit' | 'delete' | 'move',
  input: unknown,
  cwd?: string,
): string[] {
  if (typeof input === 'string') return extractPatchTextPaths(input, cwd)
  if (!isRecord(input)) return []
  const out: string[] = []
  const seen = new Set<string>()
  if (
    !collectObjectPatchPaths(input, out, seen, cwd, {
      includeMoveKeys: toolKind === 'move',
      allowContentAsPatch: false,
    })
  ) {
    return []
  }
  return out
}
