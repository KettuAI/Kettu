// The composer's `@` mentions: the word being typed, the project's files and folders that match
// it, the files the session's tool calls used, and the text once one is chosen. Paths are relative
// to the project, with `/`.

import {
  resolveMentionAttachName,
  resolveMentionInsertName,
  type MentionAttachmentLike,
} from '@shared/composer-mentions'
import type { ThreadState } from '@shared/thread'
import { toolStep } from '@renderer/features/session/entries/helpers'
import { bestPaths } from '@renderer/features/files/paths'
import { relativePath } from '@renderer/lib/format'
import { useFilesStore } from '@renderer/stores/files'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { startsWord } from './trigger'

/** Rows the popover shows at most. */
export const MENTION_LIMIT = 50

export interface Mention {
  /** Where the `@` is. */
  start: number
  /** What follows the `@` up to the caret, which choosing a row replaces with the `@`. */
  query: string
}

export interface MentionRow {
  path: string
  folder: boolean
  /** Indexes into `path` of the matched characters; a folder's path is read with a `/` after it. */
  positions: number[]
  /** Workspace root path when the row comes from a multi-folder project. */
  rootPath?: string
  /** Subtle folder label shown at the end of a multi-folder mention row. */
  rootLabel?: string
  /** True when a single-folder row collides on basename and must insert its relative path. */
  disambiguate?: boolean
}

export interface MultiRootMentionSource {
  rootPath: string
  rootLabel: string
  isCurrent: boolean
  files: readonly string[]
  folders: readonly string[]
}

// A full-width at sign is what some input methods type for `@`.
const AT_SIGNS = '@\uFF20'

/**
 * The mention at the caret: the nearest `@` before it in its word that starts a word, with what
 * follows up to the caret; null otherwise.
 */
export function mentionAt(text: string, caret: number | null): Mention | null {
  if (caret === null || caret > text.length) return null
  for (let at = caret - 1; at >= 0 && !/\s/.test(text[at]!); at--) {
    if (AT_SIGNS.includes(text[at]!) && startsWord(text, at)) {
      return { start: at, query: text.slice(at + 1, caret) }
    }
  }
  return null
}

const NO_FOLDERS: readonly string[] = []

const folderCache = new WeakMap<readonly string[], WeakMap<readonly string[], string[]>>()

/**
 * Every folder that holds one of the files or appears in `emptyFolders` (including its ancestors),
 * each ending with `/`, deduplicated and sorted, cached per `(files, emptyFolders)` pair.
 */
export function foldersOf(
  files: readonly string[],
  emptyFolders: readonly string[] = NO_FOLDERS,
): string[] {
  let byEmpty = folderCache.get(files)
  const cached = byEmpty?.get(emptyFolders)
  if (cached) return cached
  const seen = new Set<string>()
  for (const file of files) {
    let slash = file.lastIndexOf('/')
    while (slash > 0) {
      const folder = file.slice(0, slash + 1)
      // Its own folders were seen with it.
      if (seen.has(folder)) break
      seen.add(folder)
      slash = file.lastIndexOf('/', slash - 1)
    }
  }
  for (const raw of emptyFolders) {
    const normalized = raw.replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
    if (!normalized) continue
    let end = normalized.length
    while (end > 0) {
      const folder = `${normalized.slice(0, end)}/`
      if (seen.has(folder)) break
      seen.add(folder)
      end = normalized.lastIndexOf('/', end - 1)
    }
  }
  const folders = [...seen].sort()
  if (!byEmpty) {
    byEmpty = new WeakMap()
    folderCache.set(files, byEmpty)
  }
  byEmpty.set(emptyFolders, folders)
  return folders
}

/** The files and folders that match the query with the Files pane's matcher, best first. */
export function matchMentions(
  query: string,
  files: readonly string[],
  folders: readonly string[],
  limit = MENTION_LIMIT,
): MentionRow[] {
  const found = bestPaths(query, files, limit).map((match) => ({ ...match, folder: false }))
  const inFolders = bestPaths(query, folders, limit).map((match) => ({ ...match, folder: true }))
  return [...found, ...inFolders]
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1))
    .slice(0, limit)
    .map(({ path, folder, positions }) => ({
      path: folder ? path.slice(0, -1) : path,
      folder,
      positions,
    }))
}

/**
 * Matches `@` file and folder mentions across every folder of a multi-folder project.
 * Also understands queries prefixed with `<rootLabel>/` (e.g. from Tab-opening a folder in
 * an external root) and prefers current-`cwd` hits on score ties.
 */
export function matchMultiRootMentions(
  query: string,
  sources: readonly MultiRootMentionSource[],
  limit = MENTION_LIMIT,
): MentionRow[] {
  const normalizedQuery = query.replace(/\\/g, '/')
  const scored: {
    path: string
    folder: boolean
    positions: number[]
    score: number
    rootPath: string
    rootLabel: string
    isCurrent: boolean
  }[] = []
  for (const source of sources) {
    const prefix = `${source.rootLabel}/`
    const hasRootPrefix = normalizedQuery.toLowerCase().startsWith(prefix.toLowerCase())
    const effectiveQuery = hasRootPrefix ? normalizedQuery.slice(prefix.length) : normalizedQuery
    // A query naming another root prefix (e.g. `cloud/src/`) only filters that root when matched.
    if (
      !hasRootPrefix &&
      sources.some(
        (other) =>
          other !== source &&
          normalizedQuery.toLowerCase().startsWith(`${other.rootLabel.toLowerCase()}/`),
      )
    ) {
      continue
    }
    const found = bestPaths(effectiveQuery, source.files, limit).map((match) => ({
      ...match,
      folder: false,
    }))
    const inFolders = bestPaths(effectiveQuery, source.folders, limit).map((match) => ({
      ...match,
      folder: true,
    }))
    for (const item of [...found, ...inFolders]) {
      scored.push({
        path: item.folder ? item.path.slice(0, -1) : item.path,
        folder: item.folder,
        positions: item.positions,
        score: item.score + (hasRootPrefix ? 2 : 0),
        rootPath: source.rootPath,
        rootLabel: source.rootLabel,
        isCurrent: source.isCurrent,
      })
    }
  }
  return scored
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.isCurrent === b.isCurrent ? 0 : a.isCurrent ? -1 : 1) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : a.rootLabel.localeCompare(b.rootLabel)),
    )
    .slice(0, limit)
    .map(({ path, folder, positions, rootPath, rootLabel }) => ({
      path,
      folder,
      positions,
      rootPath,
      rootLabel,
    }))
}

/**
 * Recently read or edited files across all folders of a multi-folder project, newest first.
 */
export function usedMultiRootFiles(
  thread: ThreadState | null | undefined,
  sources: readonly { rootPath: string; rootLabel: string; known: ReadonlySet<string> }[],
  limit = MENTION_LIMIT,
): MentionRow[] {
  if (!thread || sources.length === 0) return []
  const rows: MentionRow[] = []
  const seen = new Set<string>()
  for (let i = thread.order.length - 1; i >= 0 && rows.length < limit; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind !== 'tool' || (entry.toolKind !== 'read' && entry.toolKind !== 'edit')) continue
    const step = toolStep(entry)
    if (step.kind !== 'tool') continue
    for (const rawPath of step.paths) {
      for (const source of sources) {
        const inside = relativePath(rawPath, source.rootPath).replace(/\\/g, '/')
        const key = `${source.rootPath}\0${inside}`
        if (seen.has(key) || !source.known.has(inside)) continue
        seen.add(key)
        rows.push({
          path: inside,
          folder: false,
          positions: [],
          rootPath: source.rootPath,
          rootLabel: source.rootLabel,
        })
        break
      }
      if (rows.length >= limit) break
    }
  }
  return rows
}

/**
 * The project's files this session's tool calls read or edited, most recent first, as far as the
 * thread is loaded.
 */
export function usedFiles(
  thread: ThreadState | null | undefined,
  projectPath: string,
  known: ReadonlySet<string>,
  limit = MENTION_LIMIT,
): string[] {
  if (!thread) return []
  const used: string[] = []
  const seen = new Set<string>()
  for (let i = thread.order.length - 1; i >= 0 && used.length < limit; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind !== 'tool' || (entry.toolKind !== 'read' && entry.toolKind !== 'edit')) continue
    const step = toolStep(entry)
    if (step.kind !== 'tool') continue
    for (const path of step.paths) {
      const inside = relativePath(path, projectPath).replace(/\\/g, '/')
      if (seen.has(inside) || !known.has(inside)) continue
      seen.add(inside)
      used.push(inside)
      if (used.length >= limit) break
    }
  }
  return used
}

/** The name a chosen row is written as: a file's name, or a folder's with `/` after it. */
export function mentionName(row: Pick<MentionRow, 'path' | 'folder'>): string {
  const name = row.path.slice(row.path.lastIndexOf('/') + 1)
  return row.folder ? `${name}/` : name
}

export interface MentionInsertContext {
  /** Known project-relative paths of the same kind (files or folders) in the current root. */
  peerPaths?: readonly string[]
  /** Existing draft attachments that may collide with a bare basename. */
  attached?: readonly Pick<MentionAttachmentLike, 'name' | 'kind' | 'path'>[]
}

function peerPathsForRow(
  row: Pick<MentionRow, 'folder' | 'rootPath'>,
  currentCwd: string | null,
  context?: MentionInsertContext,
): readonly string[] | undefined {
  if (context?.peerPaths !== undefined) return context.peerPaths
  if (row.rootPath || !currentCwd) return undefined
  const entry = useFilesStore.getState().byProject[currentCwd]
  if (!entry) return undefined
  return row.folder ? foldersOf(entry.paths, entry.folders) : entry.paths
}

/**
 * The text inserted after `@` when choosing `row`:
 * - Single-folder projects keep the basename (`mentionName`) when unique, and insert the
 *   project-relative path whenever another file/folder or existing attachment shares the basename.
 * - Multi-folder projects insert the path relative to `currentCwd` for files inside `currentCwd`,
 *   and `<rootLabel>/<path>` for files inside an external folder so the agent can identify it.
 */
export function mentionInsertName(
  row: Pick<MentionRow, 'path' | 'folder' | 'rootPath' | 'rootLabel' | 'disambiguate'>,
  currentCwd: string | null,
  context?: MentionInsertContext,
): string {
  return resolveMentionInsertName(row, currentCwd, {
    peerPaths: peerPathsForRow(row, currentCwd, context),
    attached: context?.attached,
    sameRoot: sameRepoPath,
  })
}

/** Display name attached to the draft tile so inline chip resolution matches `mentionInsertName`. */
export function mentionAttachName(
  row: Pick<MentionRow, 'path' | 'folder' | 'rootPath' | 'rootLabel' | 'disambiguate'>,
  currentCwd: string | null,
  context?: MentionInsertContext,
): string | undefined {
  return resolveMentionAttachName(row, currentCwd, {
    peerPaths: peerPathsForRow(row, currentCwd, context),
    attached: context?.attached,
    sameRoot: sameRepoPath,
  })
}

/**
 * The text with the mention replaced by `@name `, and where the caret goes after it. Only what was
 * typed up to the caret is replaced, so nothing after it is lost.
 */
export function replaceMention(
  text: string,
  mention: Mention,
  name: string,
): { text: string; caret: number } {
  const before = `${text.slice(0, mention.start)}@${name}`
  const after = text.slice(mention.start + 1 + mention.query.length)
  // A space already there is the one after the name.
  const next = after.startsWith(' ') ? `${before}${after}` : `${before} ${after}`
  return { text: next, caret: before.length + 1 }
}

/** The text with `sign` put at the caret, at the start of a word, and the caret after it. */
export function insertSign(
  text: string,
  from: number,
  to: number,
  sign: '@' | '/',
): { text: string; caret: number } {
  const before = text.slice(0, from)
  const typed = before === '' || /\s$/.test(before) ? sign : ` ${sign}`
  return { text: `${before}${typed}${text.slice(to)}`, caret: from + typed.length }
}

/** What a key in the composer does while its popovers may be open. */
export type PopoverKey =
  /** Nothing: an input method is composing, so no key reaches a popover or the composer. */
  | 'block'
  /** The open popover handles it: moves, chooses with Enter, or closes with Esc. */
  | 'popover'
  /** Tab chooses the highlighted mention. */
  | 'choose'
  /** The composer handles it as usual. */
  | 'composer'

export function popoverKey(
  key: string,
  state: {
    composing: boolean
    /** Shift, Ctrl, Alt or Cmd is held; such keys go to the composer. */
    modified: boolean
    slashOpen: boolean
    mentionOpen: boolean
    /** The mention popover has rows to choose from. */
    mentionRows: boolean
    /** The `#` GitHub reference picker is open. */
    hashOpen?: boolean
    /** The `#` GitHub reference picker has rows to choose from. */
    hashRows?: boolean
  },
): PopoverKey {
  if (state.composing) return 'block'
  if (state.modified) return 'composer'
  if (state.slashOpen && (key === 'Enter' || key === 'Tab' || key === 'Escape')) return 'popover'
  if (state.mentionOpen) {
    if (key === 'Escape') return 'popover'
    // With no row to choose, Enter sends as usual.
    if (key === 'Enter') return state.mentionRows ? 'popover' : 'composer'
    if (key === 'Tab' && state.mentionRows) return 'choose'
    return 'composer'
  }
  if (!state.hashOpen) return 'composer'
  if (key === 'Escape') return 'popover'
  // With no row to choose, Enter sends as usual and never blocks plain-text input.
  if (key === 'Enter') return state.hashRows ? 'popover' : 'composer'
  if (key === 'Tab' && state.hashRows) return 'choose'
  return 'composer'
}

/** The row ArrowDown or ArrowUp moves the highlight to, round from the last row to the first. */
export function moveHighlight(index: number, count: number, key: 'ArrowDown' | 'ArrowUp'): number {
  if (count === 0) return -1
  if (index < 0) return key === 'ArrowDown' ? 0 : count - 1
  return key === 'ArrowDown' ? (index + 1) % count : (index - 1 + count) % count
}

/**
 * Whether the mention popover shows: not after Esc closed it for this `@`, and not for an `@` an
 * input method is still composing; one that was open stays open while a composition goes on.
 */
export function mentionShown(
  mention: Mention | null,
  dismissed: number | null,
  composition: { open: boolean } | null,
): boolean {
  return mention !== null && mention.start !== dismissed && (composition?.open ?? true)
}

/**
 * A name cut into runs of matched and unmatched characters, so each run is marked once. `offset`
 * is where the name starts in the path the positions index, in UTF-16 units as they are.
 */
export function markedRuns(
  name: string,
  offset: number,
  positions: readonly number[],
): { text: string; marked: boolean }[] {
  const marked = new Set(positions)
  const runs: { text: string; marked: boolean }[] = []
  let start = 0
  for (let i = 1; i <= name.length; i++) {
    if (i < name.length && marked.has(offset + i) === marked.has(offset + start)) continue
    runs.push({ text: name.slice(start, i), marked: marked.has(offset + start) })
    start = i
  }
  return runs
}

/** A slice of a mention row's parent directory, paired with its UTF-16 offset in `row.path`. */
export interface MentionDirPart {
  text: string
  offset: number
}

/** Disambiguated parent directory breakdown for a duplicate-named mention candidate. */
export interface MentionDirDisambiguation {
  /** True when leading prefix segments were elided (rendered as `…/` before `prefix`). */
  prefixElided: boolean
  /** Visible shared prefix before `diff` (includes trailing `/`), or null. */
  prefix: MentionDirPart | null
  /** Minimal distinguishing parent directory segment(s), or null when only `rootLabel` differs. */
  diff: MentionDirPart | null
  /** Trailing shared directory segment(s) after `diff` (includes leading `/`), or null. */
  suffix: MentionDirPart | null
  /** True when another duplicate-named row in a different workspace root has the exact same `dir`. */
  highlightRootLabel: boolean
}

const PREFIX_MAX_CHARS = 16
const MIN_ELIDED_CHARS = 4
const MAX_LOOSE_DIFF_SEGMENTS = 2

function commonPrefixLength(a: readonly string[], b: readonly string[]): number {
  const limit = Math.min(a.length, b.length)
  let i = 0
  while (i < limit && a[i] === b[i]) i++
  return i
}

function commonSuffixLength(a: readonly string[], b: readonly string[]): number {
  const limit = Math.min(a.length, b.length)
  let i = 0
  while (i < limit && a[a.length - 1 - i] === b[b.length - 1 - i]) i++
  return i
}

function endsWithSegments(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false
  const offset = haystack.length - needle.length
  for (let i = 0; i < needle.length; i++) {
    if (haystack[offset + i] !== needle[i]) return false
  }
  return true
}

/** Full workspace-relative path shown for a mention row, including `<root>/` and trailing `/` for folders. */
export function mentionFullPath(row: Pick<MentionRow, 'path' | 'folder' | 'rootLabel'>): string {
  const base = row.rootLabel ? `${row.rootLabel}/${row.path}` : row.path
  return row.folder ? `${base}/` : base
}

/**
 * Computes minimal distinguishing parent directory segments for rows that share the same basename
 * in the current mention candidate list, left-truncating overly long shared prefixes while
 * preserving exact UTF-16 offsets into `row.path` for match highlighting.
 */
export function disambiguateMentionDirs(
  rows: readonly MentionRow[],
): Map<MentionRow, MentionDirDisambiguation> {
  const result = new Map<MentionRow, MentionDirDisambiguation>()
  if (rows.length < 2) return result

  interface ParsedEntry {
    row: MentionRow
    dir: string
    segs: string[]
    segOffsets: number[]
  }

  const groups = new Map<string, ParsedEntry[]>()
  for (const row of rows) {
    const slash = row.path.lastIndexOf('/')
    const name = row.path.slice(slash + 1)
    const dir = slash >= 0 ? row.path.slice(0, slash) : ''
    const key = `${row.folder ? 'd' : 'f'}\0${name.toLowerCase()}`
    const segs: string[] = []
    const segOffsets: number[] = []
    if (dir) {
      let pos = 0
      for (const part of dir.split('/')) {
        segs.push(part)
        segOffsets.push(pos)
        pos += part.length + 1
      }
    }
    let group = groups.get(key)
    if (!group) {
      group = []
      groups.set(key, group)
    }
    group.push({ row, dir, segs, segOffsets })
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue
    for (const entry of group) {
      const highlightRootLabel =
        Boolean(entry.row.rootLabel) &&
        group.some(
          (other) =>
            other !== entry &&
            other.dir === entry.dir &&
            other.row.rootLabel !== entry.row.rootLabel,
        )
      const peers = group
        .filter((other) => other !== entry && other.dir !== entry.dir)
        .map((other) => other.segs)

      if (entry.segs.length === 0 || peers.length === 0) {
        if (highlightRootLabel) {
          result.set(entry.row, {
            prefixElided: false,
            prefix: null,
            diff: null,
            suffix: null,
            highlightRootLabel: true,
          })
        }
        continue
      }

      const m = entry.segs.length
      let maxLcp = 0
      for (const peer of peers) {
        const len = commonPrefixLength(entry.segs, peer)
        if (len > maxLcp) maxLcp = len
      }
      let start = Math.min(maxLcp, m - 1)
      for (const peer of peers) {
        const suffixLen = commonSuffixLength(entry.segs, peer)
        if (suffixLen >= m - start) {
          start = Math.min(start, Math.max(0, m - 1 - suffixLen))
        }
      }

      let end = m - 1
      const samePrefixPeers = peers.filter(
        (peer) => peer.length > 0 && commonPrefixLength(entry.segs, peer) >= start,
      )
      if (samePrefixPeers.length > 0 && end > start) {
        let maxTrim = end - start
        for (const peer of samePrefixPeers) {
          const suffixLen = commonSuffixLength(entry.segs, peer)
          if (suffixLen < maxTrim) maxTrim = suffixLen
        }
        while (maxTrim > 0) {
          const candidate = entry.segs.slice(start, m - maxTrim)
          const ambiguous = peers.some(
            (peer) =>
              commonSuffixLength(entry.segs, peer) < maxTrim && endsWithSegments(peer, candidate),
          )
          if (!ambiguous) break
          maxTrim--
        }
        end = m - 1 - maxTrim
      }

      if (end - start + 1 > MAX_LOOSE_DIFF_SEGMENTS) {
        let tightened = end - MAX_LOOSE_DIFF_SEGMENTS + 1
        while (tightened > start) {
          const candidate = entry.segs.slice(tightened, end + 1)
          const collides = peers.some((peer) => {
            const suffixLen = commonSuffixLength(entry.segs, peer)
            return (
              suffixLen >= m - tightened ||
              (suffixLen < m - 1 - end && endsWithSegments(peer, candidate))
            )
          })
          if (!collides) break
          tightened--
        }
        start = tightened
      }

      let prefixElided = false
      let prefix: MentionDirPart | null = null
      if (start > 0) {
        const fullPrefixEnd = entry.segOffsets[start]! - 1
        const fullPrefix = entry.dir.slice(0, fullPrefixEnd)
        if (start >= 2) {
          const lastPrefixOffset = entry.segOffsets[start - 1]!
          const elidedLen = lastPrefixOffset - 1
          if (
            (start > 2 || fullPrefix.length > PREFIX_MAX_CHARS) &&
            elidedLen >= MIN_ELIDED_CHARS
          ) {
            prefixElided = true
            prefix = {
              text: entry.dir.slice(lastPrefixOffset, fullPrefixEnd + 1),
              offset: lastPrefixOffset,
            }
          }
        }
        if (!prefix) {
          prefix = {
            text: entry.dir.slice(0, fullPrefixEnd + 1),
            offset: 0,
          }
        }
      }

      const diffStartOffset = entry.segOffsets[start]!
      const diffEndOffset = end === m - 1 ? entry.dir.length : entry.segOffsets[end + 1]! - 1
      const diff: MentionDirPart = {
        text: entry.dir.slice(diffStartOffset, diffEndOffset),
        offset: diffStartOffset,
      }
      const suffix: MentionDirPart | null =
        end < m - 1
          ? {
              text: entry.dir.slice(diffEndOffset),
              offset: diffEndOffset,
            }
          : null

      result.set(entry.row, {
        prefixElided,
        prefix,
        diff,
        suffix,
        highlightRootLabel,
      })
    }
  }

  return result
}
