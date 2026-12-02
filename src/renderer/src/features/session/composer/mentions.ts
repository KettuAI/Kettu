// The composer's `@` mentions: the word being typed, the project's files and folders that match
// it, the files the session's tool calls used, and the text once one is chosen. Paths are relative
// to the project, with `/`.

import type { ThreadState } from '@shared/thread'
import { toolStep } from '@renderer/features/session/entries/helpers'
import { bestPaths } from '@renderer/features/files/paths'
import { relativePath } from '@renderer/lib/format'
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

/**
 * The text inserted after `@` when choosing `row`:
 * - Single-folder projects keep the basename (`mentionName`) for unchanged behavior.
 * - Multi-folder projects insert the path relative to `currentCwd` for files inside `currentCwd`,
 *   and `<rootLabel>/<path>` for files inside an external folder so the agent can identify it.
 */
export function mentionInsertName(
  row: Pick<MentionRow, 'path' | 'folder' | 'rootPath' | 'rootLabel'>,
  currentCwd: string | null,
): string {
  if (!row.rootPath) return mentionName(row)
  const suffix = row.folder ? '/' : ''
  if (currentCwd && sameRepoPath(row.rootPath, currentCwd)) {
    return `${row.path}${suffix}`
  }
  return row.rootLabel ? `${row.rootLabel}/${row.path}${suffix}` : `${row.path}${suffix}`
}

/** Display name attached to the draft tile so inline chip resolution matches `mentionInsertName`. */
export function mentionAttachName(
  row: Pick<MentionRow, 'path' | 'folder' | 'rootPath' | 'rootLabel'>,
  currentCwd: string | null,
): string | undefined {
  if (!row.rootPath) return undefined
  const inserted = mentionInsertName(row, currentCwd)
  return row.folder && inserted.endsWith('/') ? inserted.slice(0, -1) : inserted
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
