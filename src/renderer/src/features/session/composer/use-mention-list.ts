import { useDeferredValue, useEffect, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { topLevelWorkspaceEntries } from '@shared/mention-menu'
import type { ThreadState } from '@shared/thread'
import { resolveWorkspaceRoots } from '@renderer/features/files/multi-root'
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

const usedCache = new WeakMap<
  ThreadState,
  { projectPath: string; known: ReadonlySet<string>; used: string[] }
>()

/** The used files, worked out again only when this session's thread changes. */
function usedIn(
  thread: ThreadState | null | undefined,
  projectPath: string,
  known: ReadonlySet<string>,
): string[] {
  if (!thread) return NO_PATHS
  const hit = usedCache.get(thread)
  if (hit && hit.projectPath === projectPath && hit.known === known) return hit.used
  const used = usedFiles(thread, projectPath, known)
  usedCache.set(thread, { projectPath, known, used })
  return used
}

/**
 * The rows for a mention's query, or none while no mention is typed. The project's files are
 * listed again as each mention starts, and while it is open, so files made since show up.
 * Multi-folder projects search across every available folder in parallel.
 */
export function useMentionList(
  sessionId: string,
  projectPath: string | null,
  query: string | null,
  browseMode = false,
): MentionList {
  const projects = useProjectsStore((s) => s.projects)
  const roots = useMemo(
    () => (projectPath ? resolveWorkspaceRoots(projectPath, projects) : []),
    [projectPath, projects],
  )
  const multiRoot = roots.length > 1
  const rootsKey = roots.map((r) => r.path).join('\0')
  const active = query !== null && projectPath !== null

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
  // Matching tens of thousands of paths can trail the typing rather than hold it up; the rows
  // shown are always those of the query they were matched for.
  const typed = useDeferredValue(query)

  const used = useThreadsStore(
    useShallow((s) =>
      !multiRoot && typed === '' && files && projectPath
        ? usedIn(s.replicas[sessionId]?.state, projectPath, files.known)
        : NO_PATHS,
    ),
  )
  const threadState = useThreadsStore((s) =>
    multiRoot && typed === '' ? s.replicas[sessionId]?.state : undefined,
  )

  const multiUsedRows = useMemo(() => {
    if (!multiRoot || typed !== '' || !byProject || !threadState) return NO_ROWS
    const sources = roots.flatMap((root) => {
      const entry = byProject[root.path]
      return entry ? [{ rootPath: root.path, rootLabel: root.label, known: entry.known }] : []
    })
    return usedMultiRootFiles(threadState, sources)
  }, [multiRoot, typed, byProject, threadState, roots])

  const matched = useMemo(() => {
    if (!typed) return NO_ROWS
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
  }, [files, byProject, multiRoot, roots, projectPath, typed])

  const usedRows = useMemo(
    () =>
      multiRoot ? multiUsedRows : used.map((path) => ({ path, folder: false, positions: [] })),
    [multiRoot, multiUsedRows, used],
  )

  const browseRows = useMemo<MentionRow[]>(() => {
    if (!browseMode || typed !== '') return NO_ROWS
    if (!multiRoot) {
      if (!files) return NO_ROWS
      return topLevelWorkspaceEntries(files.paths, files.folders, MENTION_LIMIT).map((entry) => ({
        path: entry.path,
        folder: entry.folder,
        positions: [],
      }))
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
      for (const item of topLevelWorkspaceEntries(entry.paths, entry.folders, MENTION_LIMIT)) {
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
    return [...folderRows, ...fileRows].slice(0, MENTION_LIMIT)
  }, [browseMode, typed, multiRoot, files, byProject, projectPath, roots])

  const totalFiles = useMemo(() => {
    if (!multiRoot || !byProject) return undefined
    let count = 0
    for (const root of roots) count += byProject[root.path]?.paths.length ?? 0
    return count
  }, [multiRoot, byProject, roots])

  // The same object while nothing changed, so the composer can tell when the list did.
  const noProject = projectPath === null
  return useMemo(() => {
    const folderMeta = multiRoot ? { folderCount: roots.length, totalFiles } : {}
    if (typed === null || noProject) {
      return { rows: NO_ROWS, used: false, files, noProject, ...folderMeta }
    }
    if (typed === '') {
      return browseMode
        ? { rows: browseRows, used: false, files, noProject, ...folderMeta }
        : { rows: usedRows, used: true, files, noProject, ...folderMeta }
    }
    return { rows: matched, used: false, files, noProject, ...folderMeta }
  }, [
    typed,
    browseMode,
    browseRows,
    usedRows,
    matched,
    files,
    noProject,
    multiRoot,
    roots.length,
    totalFiles,
  ])
}
