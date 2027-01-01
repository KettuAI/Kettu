import { useDeferredValue, useEffect, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { hasMentionBasenameCollision } from '@shared/composer-mentions'
import {
  normalizeWorkspacePath,
  topLevelWorkspaceEntries,
  workspaceEntriesInFolder,
  type MentionBrowseFolder,
} from '@shared/mention-menu'
import type { ThreadEntry, ThreadState } from '@shared/thread'
import { resolveWorkspaceRoots } from '@renderer/features/files/multi-root'
import { useShownFileLists } from '@renderer/features/files/use-shown-file-lists'
import { selectDraft, useAttachmentsStore } from '@renderer/stores/attachments'
import { loadFiles, useFilesStore, watchFiles, type ProjectFiles } from '@renderer/stores/files'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  foldersOf,
  matchMentions,
  matchMultiRootMentions,
  MENTION_LIMIT,
  usedFiles,
  usedMultiRootFiles,
  type MentionRow,
} from './mentions'

export interface MentionList {
  rows: MentionRow[]
  /** Nothing is typed, so the rows are the files the session used. */
  used: boolean
  /** The rows are still those of the query before. */
  matching: boolean
  files: ProjectFiles | undefined
  /** Number of folders searched (1 for single-folder projects, >1 for multi-folder projects). */
  folderCount?: number
  /** Combined file count across all searched folders when `folderCount > 1`. */
  totalFiles?: number
  /** No project is chosen yet, as on New session, so there are no files to mention. */
  noProject: boolean
}

const NO_PATHS: string[] = []
const NO_ROWS: MentionRow[] = []
/** Higher cap when browsing a directory directly so larger folders stay browsable without truncation. */
const BROWSE_MENTION_LIMIT = 200

interface TrackedUnsettledTool {
  id: string
  entry: ThreadEntry
}

interface ThreadCursorSnapshot {
  orderLength: number
  firstId: string | null
  lastId: string | null
  lastSettledId: string | null
  lastSettledEntry: ThreadEntry | undefined
  unsettledTools: readonly TrackedUnsettledTool[]
  revision: number
}

interface UsedFilesCacheEntry {
  revision: number
  projectPath: string
  known: ReadonlySet<string>
  used: string[]
}

const MAX_USED_CACHE = 32
const cursorCache = new Map<string, ThreadCursorSnapshot>()
const usedCache = new Map<string, UsedFilesCacheEntry>()
let nextCursorRevision = 0

function isUnsettledTool(entry: ThreadEntry | undefined): entry is ThreadEntry {
  return entry?.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')
}

function isSettledEntry(entry: ThreadEntry | undefined): boolean {
  if (!entry) return false
  if (entry.kind === 'agent' || entry.kind === 'thought') return !entry.streaming
  if (entry.kind === 'tool') return entry.status !== 'pending' && entry.status !== 'in_progress'
  return true
}

function collectUnsettledTools(thread: ThreadState): TrackedUnsettledTool[] {
  const unsettled: TrackedUnsettledTool[] = []
  for (const id of thread.order) {
    const entry = thread.byId[id]
    if (isUnsettledTool(entry)) unsettled.push({ id, entry })
  }
  return unsettled
}

function settledCursor(thread: ThreadState): {
  orderLength: number
  firstId: string | null
  lastId: string | null
  lastSettledId: string | null
  lastSettledEntry: ThreadEntry | undefined
} {
  const orderLength = thread.order.length
  const firstId = orderLength > 0 ? thread.order[0]! : null
  const lastId = orderLength > 0 ? thread.order[orderLength - 1]! : null
  for (let i = orderLength - 1; i >= 0; i--) {
    const id = thread.order[i]!
    const entry = thread.byId[id]
    if (isSettledEntry(entry)) {
      return { orderLength, firstId, lastId, lastSettledId: id, lastSettledEntry: entry }
    }
  }
  return { orderLength, firstId, lastId, lastSettledId: null, lastSettledEntry: undefined }
}

function matchesThreadCursor(
  cached: ThreadCursorSnapshot,
  cursor: ReturnType<typeof settledCursor>,
  thread: ThreadState,
): boolean {
  if (
    cached.orderLength !== cursor.orderLength ||
    cached.firstId !== cursor.firstId ||
    cached.lastId !== cursor.lastId ||
    cached.lastSettledId !== cursor.lastSettledId ||
    cached.lastSettledEntry !== cursor.lastSettledEntry
  ) {
    return false
  }
  for (const tracked of cached.unsettledTools) {
    if (thread.byId[tracked.id] !== tracked.entry) return false
  }
  return true
}

/**
 * Monotonic revision for thread-derived `@` used-file lists: skips in O(1 + k) across streaming
 * `agent`/`thought` chunks while invalidating whenever any active/parallel tool entry updates or
 * settles, or when entry order bounds or the last settled tail entry change.
 */
export function threadUsedRevision(
  sessionId: string,
  thread: ThreadState | null | undefined,
): number {
  if (!thread) return 0
  const cursor = settledCursor(thread)
  const cached = cursorCache.get(sessionId)
  if (cached && matchesThreadCursor(cached, cursor, thread)) {
    return cached.revision
  }
  const revision = ++nextCursorRevision
  cursorCache.delete(sessionId)
  cursorCache.set(sessionId, {
    ...cursor,
    unsettledTools: collectUnsettledTools(thread),
    revision,
  })
  if (cursorCache.size > MAX_USED_CACHE) {
    const oldest = cursorCache.keys().next().value
    if (oldest !== undefined) cursorCache.delete(oldest)
  }
  return revision
}

/**
 * The used files, cached by `threadUsedRevision` per session so streaming text chunks that only
 * replace the `ThreadState` wrapper never rescan the whole thread, while active/parallel tool
 * path updates invalidate immediately.
 */
export function usedIn(
  sessionId: string,
  thread: ThreadState | null | undefined,
  projectPath: string,
  known: ReadonlySet<string>,
): string[] {
  if (!thread) return NO_PATHS
  const revision = threadUsedRevision(sessionId, thread)
  const hit = usedCache.get(sessionId)
  if (hit && hit.revision === revision && hit.projectPath === projectPath && hit.known === known) {
    return hit.used
  }
  const used = usedFiles(thread, projectPath, known)
  usedCache.delete(sessionId)
  usedCache.set(sessionId, {
    revision,
    projectPath,
    known,
    used,
  })
  if (usedCache.size > MAX_USED_CACHE) {
    const oldest = usedCache.keys().next().value
    if (oldest !== undefined) usedCache.delete(oldest)
  }
  return used
}

/** Matches `query` strictly inside `folderPath` while returning workspace-relative paths & match offsets. */
function matchMentionsInFolder(
  query: string,
  files: readonly string[],
  emptyFolders: readonly string[],
  folderPath: string,
  rootMeta?: { rootPath: string; rootLabel: string },
): MentionRow[] {
  const base = normalizeWorkspacePath(folderPath)
  const allFolders = foldersOf(files, emptyFolders)
  if (!base) {
    return matchMentions(query, files, allFolders, MENTION_LIMIT).map((row) =>
      rootMeta ? { ...row, ...rootMeta } : row,
    )
  }
  const prefix = `${base}/`
  const subFiles: string[] = []
  for (const file of files) {
    if (file.startsWith(prefix)) subFiles.push(file.slice(prefix.length))
  }
  const subFolders: string[] = []
  for (const folder of allFolders) {
    if (folder.startsWith(prefix) && folder.length > prefix.length) {
      subFolders.push(folder.slice(prefix.length))
    }
  }
  return matchMentions(query, subFiles, subFolders, MENTION_LIMIT).map((row) => ({
    path: `${prefix}${row.path}`,
    folder: row.folder,
    positions: row.positions.map((pos) => pos + prefix.length),
    ...(rootMeta ?? {}),
  }))
}

/**
 * The rows for a mention's query, or none while no mention is typed. The project's files are
 * listed again as each mention starts, and while it is open, so files made since show up.
 * Multi-folder projects search across every available folder in parallel; `projectOwner` is the
 * project the session was started from, when others may have its folder too.
 */
export function useMentionList(
  sessionId: string,
  projectPath: string | null,
  query: string | null,
  browseMode = false,
  browseFolder: MentionBrowseFolder | null = null,
  projectOwner?: string,
): MentionList {
  const projects = useProjectsStore((s) => s.projects)
  const roots = useMemo(
    () => (projectPath ? resolveWorkspaceRoots(projectPath, projects, projectOwner) : []),
    [projectPath, projects, projectOwner],
  )
  const multiRoot = roots.length > 1
  const rootsKey = roots.map((r) => r.path).join('\0')
  const active = query !== null && projectPath !== null
  useShownFileLists(active ? roots.map((root) => root.path) : [])

  useEffect(() => {
    if (!active) return
    const paths = rootsKey ? rootsKey.split('\0') : [projectPath]
    const stops = paths.map((path) => {
      const stop = watchFiles(path)
      void loadFiles(path)
      return stop
    })
    return () => {
      for (const stop of stops) stop()
    }
  }, [active, projectPath, rootsKey])

  const files = useFilesStore((s) => (active ? s.byProject[projectPath] : undefined))
  const byProject = useFilesStore((s) => (active && multiRoot ? s.byProject : undefined))
  const attachments = useAttachmentsStore(selectDraft(sessionId))
  // Matching tens of thousands of paths can trail the typing rather than hold it up; the rows
  // shown are always those of the query they were matched for.
  const typed = useDeferredValue(query)

  const used = useThreadsStore(
    useShallow((s) =>
      !multiRoot && typed === '' && files && projectPath
        ? usedIn(sessionId, s.replicas[sessionId]?.state, projectPath, files.known)
        : NO_PATHS,
    ),
  )
  const multiUsedRevision = useThreadsStore((s) =>
    multiRoot && typed === '' ? threadUsedRevision(sessionId, s.replicas[sessionId]?.state) : 0,
  )

  const multiUsedRows = useMemo(() => {
    if (!multiRoot || typed !== '' || !byProject || multiUsedRevision === 0) return NO_ROWS
    const threadState = useThreadsStore.getState().replicas[sessionId]?.state
    if (!threadState) return NO_ROWS
    const sources = roots.flatMap((root) => {
      const entry = byProject[root.path]
      return entry ? [{ rootPath: root.path, rootLabel: root.label, known: entry.known }] : []
    })
    return usedMultiRootFiles(threadState, sources)
  }, [multiRoot, typed, byProject, multiUsedRevision, roots, sessionId])

  const matched = useMemo(() => {
    if (!typed) return NO_ROWS
    if (browseFolder) {
      if (!multiRoot) {
        return files
          ? matchMentionsInFolder(typed, files.paths, files.folders, browseFolder.path)
          : NO_ROWS
      }
      if (!byProject || !projectPath) return NO_ROWS
      const targetRoot =
        (browseFolder.rootPath
          ? roots.find((r) => sameRepoPath(r.path, browseFolder.rootPath!))
          : roots.find((r) => sameRepoPath(r.path, projectPath))) ?? roots[0]
      if (!targetRoot) return NO_ROWS
      const entry = byProject[targetRoot.path]
      if (!entry) return NO_ROWS
      return matchMentionsInFolder(typed, entry.paths, entry.folders, browseFolder.path, {
        rootPath: targetRoot.path,
        rootLabel: targetRoot.label,
      })
    }
    if (!multiRoot) {
      return files
        ? matchMentions(typed, files.paths, foldersOf(files.paths, files.folders))
        : NO_ROWS
    }
    if (!byProject || !projectPath) return NO_ROWS
    const sources = roots.flatMap((root) => {
      const entry = byProject[root.path]
      if (!entry) return []
      return [
        {
          rootPath: root.path,
          rootLabel: root.label,
          isCurrent: sameRepoPath(root.path, projectPath),
          files: entry.paths,
          folders: foldersOf(entry.paths, entry.folders),
        },
      ]
    })
    return sources.length > 0 ? matchMultiRootMentions(typed, sources) : NO_ROWS
  }, [files, byProject, multiRoot, roots, projectPath, typed, browseFolder])

  const usedRows = useMemo(
    () =>
      multiRoot ? multiUsedRows : used.map((path) => ({ path, folder: false, positions: [] })),
    [multiRoot, multiUsedRows, used],
  )

  const browseRows = useMemo<MentionRow[]>(() => {
    if (!browseMode || typed !== '') return NO_ROWS
    if (browseFolder) {
      if (!multiRoot) {
        if (!files) return NO_ROWS
        return workspaceEntriesInFolder(
          files.paths,
          browseFolder.path,
          files.folders,
          BROWSE_MENTION_LIMIT,
        ).map((entry) => ({
          path: entry.path,
          folder: entry.folder,
          positions: [],
        }))
      }
      if (!byProject || !projectPath) return NO_ROWS
      const targetRoot =
        (browseFolder.rootPath
          ? roots.find((r) => sameRepoPath(r.path, browseFolder.rootPath!))
          : roots.find((r) => sameRepoPath(r.path, projectPath))) ?? roots[0]
      if (!targetRoot) return NO_ROWS
      const entry = byProject[targetRoot.path]
      if (!entry) return NO_ROWS
      return workspaceEntriesInFolder(
        entry.paths,
        browseFolder.path,
        entry.folders,
        BROWSE_MENTION_LIMIT,
      ).map((item) => ({
        path: item.path,
        folder: item.folder,
        positions: [],
        rootPath: targetRoot.path,
        rootLabel: targetRoot.label,
      }))
    }
    if (!multiRoot) {
      if (!files) return NO_ROWS
      return topLevelWorkspaceEntries(files.paths, files.folders, BROWSE_MENTION_LIMIT).map(
        (entry) => ({
          path: entry.path,
          folder: entry.folder,
          positions: [],
        }),
      )
    }
    if (!byProject || !projectPath) return NO_ROWS
    const orderedRoots = [...roots].sort((a, b) => {
      const aCur = sameRepoPath(a.path, projectPath)
      const bCur = sameRepoPath(b.path, projectPath)
      return aCur === bCur ? 0 : aCur ? -1 : 1
    })
    const folderRows: MentionRow[] = []
    const fileRows: MentionRow[] = []
    for (const root of orderedRoots) {
      const entry = byProject[root.path]
      if (!entry) continue
      for (const item of topLevelWorkspaceEntries(
        entry.paths,
        entry.folders,
        BROWSE_MENTION_LIMIT,
      )) {
        const row: MentionRow = {
          path: item.path,
          folder: item.folder,
          positions: [],
          rootPath: root.path,
          rootLabel: root.label,
        }
        if (item.folder) folderRows.push(row)
        else fileRows.push(row)
      }
    }
    return [...folderRows, ...fileRows].slice(0, BROWSE_MENTION_LIMIT)
  }, [browseMode, browseFolder, typed, multiRoot, files, byProject, projectPath, roots])

  const totalFiles = useMemo(() => {
    if (!multiRoot || !byProject) return undefined
    let count = 0
    for (const root of roots) count += byProject[root.path]?.paths.length ?? 0
    return count
  }, [multiRoot, byProject, roots])

  const activeFiles =
    multiRoot && browseFolder?.rootPath && byProject
      ? (byProject[browseFolder.rootPath] ?? files)
      : files

  // The same object while nothing changed, so the composer can tell when the list did.
  const noProject = projectPath === null
  const matching = typed !== query
  return useMemo(() => {
    const folderMeta = {
      matching,
      ...(multiRoot ? { folderCount: roots.length, totalFiles } : {}),
    }
    if (typed === null || noProject) {
      return { rows: NO_ROWS, used: false, files: activeFiles, noProject, ...folderMeta }
    }
    const usedMode = typed === '' && !browseMode
    const rawRows: MentionRow[] = typed === '' ? (browseMode ? browseRows : usedRows) : matched
    if (multiRoot || rawRows.length === 0) {
      return { rows: rawRows, used: usedMode, files: activeFiles, noProject, ...folderMeta }
    }
    const allFiles = files?.paths ?? NO_PATHS
    const allFolders = files ? foldersOf(files.paths, files.folders) : NO_PATHS
    let changed = false
    const disambiguatedRows = rawRows.map((row) => {
      if (row.rootPath) return row
      const peerPaths = row.folder ? allFolders : allFiles
      const disambiguate = hasMentionBasenameCollision(row, peerPaths, attachments)
      if (!disambiguate) return row
      changed = true
      return { ...row, disambiguate: true }
    })
    return {
      rows: changed ? disambiguatedRows : rawRows,
      used: usedMode,
      files: activeFiles,
      noProject,
      ...folderMeta,
    }
  }, [
    typed,
    matching,
    browseMode,
    browseRows,
    usedRows,
    matched,
    activeFiles,
    files,
    attachments,
    noProject,
    multiRoot,
    roots.length,
    totalFiles,
  ])
}
