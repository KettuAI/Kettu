import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowRight01Icon,
  AtIcon,
  ComputerTerminal01Icon,
  Download01Icon,
  FileUploadIcon,
  Folder01Icon,
  FolderOpenIcon,
  Link01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  collectVisibleExternalSymlinks,
  filterFolderReadEntries,
  folderEntryCount,
} from '@shared/files'
import type { ChangeStatus } from '@shared/git'
import {
  collectRootExpandedFolders,
  initialMultiRootExpanded,
  multiRootEntryKey,
  multiRootKey,
  resolveMultiRootOpenFile,
  resolveMultiRootScrollTarget,
  revealMultiRootOpenFile,
} from '@shared/multi-root-tree'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { toast } from '@renderer/components/ui/toast'
import { PaneIcon, PaneSpinner } from '@renderer/features/shell/panel-button'
import { ProjectFolderMark } from '@renderer/features/shell/project-icon'
import { i18n } from '@renderer/lib/i18n'
import { fileManagerName } from '@renderer/lib/platform'
import {
  loadFiles,
  openFile,
  readProjectFolder,
  useFilesStore,
  type FolderRead,
  type ProjectFiles,
} from '@renderer/stores/files'
import { explainFolderLink } from '@renderer/stores/folder-link'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { sameRepoPath } from '@renderer/stores/project-repos'
import {
  canDownloadFromProject,
  canUploadToRemoteProject,
  downloadProjectArchive,
  downloadProjectFile,
  uploadProjectFiles,
} from '@renderer/stores/transfers'
import { ChangeBadge } from './change-badge'
import { columnOf, NO_PATHS, saveColumn } from './column'
import { ExternalSymlinkNotice, ExternalSymlinkRow } from './external-symlinks'
import { TruncatedListNotice } from './truncated-notice'
import { TruncatedName } from './truncated-name'
import { useAnchoredFileHover } from './file-hover-anchor'
import { AnchoredFileHoverPopover } from './file-hover-popover'
import { FileTypeIcon } from './file-type-icon'
import { mentionPaths, useComposerTarget } from './mention-lines'
import type { WorkspaceRoot } from './multi-root'
import { copyPaths, hostFilePath, openTerminalIn, showFileInManager } from './operations'
import { toLocalDesktopPath } from './wsl-local'
import { useShownFileLists } from './use-shown-file-lists'
import {
  folderOf,
  foldersAbove,
  ignoredOnly,
  indexFolders,
  insideAny,
  nameOf,
  treeRows,
  withReads,
  type Folder,
} from './paths'
import { VirtualRows, type RowKey } from './virtual-rows'

const PREVIEW = { preview: true, fromPanel: true }
const KEPT = { fromPanel: true }
const NO_READS: Record<string, FolderRead> = {}

interface RootTreeIndex {
  folders: Map<string, Folder>
  ignored: ReadonlySet<string>
  ignoredUnread: ReadonlySet<string>
  partialUnread: ReadonlySet<string>
  hiddenIgnoredFiles: ReadonlySet<string>
  hiddenIgnoredFolders: ReadonlySet<string>
  hideIgnored: boolean
}

const treeIndexes = new WeakMap<ProjectFiles, { shown?: RootTreeIndex; hidden?: RootTreeIndex }>()

const isUnread = (index: RootTreeIndex, folder: string): boolean =>
  index.ignoredUnread.has(folder) ||
  insideAny(folder, index.ignoredUnread) ||
  index.partialUnread.has(folder) ||
  insideAny(folder, index.partialUnread)

function buildRootIndex(files: ProjectFiles, hideIgnored: boolean): RootTreeIndex {
  let cached = treeIndexes.get(files)
  if (!cached) {
    cached = {}
    treeIndexes.set(files, cached)
  }
  const key = hideIgnored ? 'hidden' : 'shown'
  const known = cached[key]
  if (known) return known
  const ignoring = !hideIgnored && files.ignored.length + files.ignoredFolders.length > 0
  const nonIgnoredFolders =
    files.partialFolders.length > 0 ? [...files.folders, ...files.partialFolders] : files.folders
  const folders = ignoring
    ? indexFolders(
        [...files.paths, ...files.ignored],
        [...nonIgnoredFolders, ...files.ignoredFolders],
        files.externalSymlinks,
      )
    : indexFolders(files.paths, nonIgnoredFolders, files.externalSymlinks)
  const partialUnread = files.partialFolders.length > 0 ? new Set(files.partialFolders) : NO_PATHS
  const index: RootTreeIndex = ignoring
    ? {
        folders,
        ignored: new Set([
          ...files.ignored,
          ...ignoredOnly(folders, files.paths, nonIgnoredFolders, files.externalSymlinks),
        ]),
        ignoredUnread: new Set(files.ignoredFolders),
        partialUnread,
        hiddenIgnoredFiles: NO_PATHS,
        hiddenIgnoredFolders: NO_PATHS,
        hideIgnored: false,
      }
    : {
        folders,
        ignored: NO_PATHS,
        ignoredUnread: NO_PATHS,
        partialUnread,
        hiddenIgnoredFiles:
          hideIgnored && files.ignored.length > 0 ? new Set(files.ignored) : NO_PATHS,
        hiddenIgnoredFolders:
          hideIgnored && files.ignoredFolders.length > 0 ? new Set(files.ignoredFolders) : NO_PATHS,
        hideIgnored,
      }
  cached[key] = index
  return index
}

const openedIndexes = new WeakMap<
  RootTreeIndex,
  { reads: Record<string, FolderRead>; folders: Map<string, Folder> }
>()

function applyReads(index: RootTreeIndex, reads: Record<string, FolderRead>): Map<string, Folder> {
  if (index.ignoredUnread.size === 0 && index.partialUnread.size === 0) return index.folders
  const cached = openedIndexes.get(index)
  if (cached?.reads === reads) return cached.folders
  const opened = Object.entries(reads).flatMap(([folder, read]) =>
    read.status === 'read'
      ? [
          [
            folder,
            filterFolderReadEntries(read, {
              hideIgnored: index.hideIgnored,
              ignored: index.hiddenIgnoredFiles,
              ignoredFolders: index.hiddenIgnoredFolders,
            }),
          ] as const,
        ]
      : [],
  )
  const folders =
    opened.length === 0
      ? index.folders
      : withReads(index.folders, opened, (folder) => isUnread(index, folder))
  openedIndexes.set(index, { reads, folders })
  return folders
}

async function readLazyFolder(
  rootPath: string,
  folder: string,
  /** Explains a link out of the project, for a folder the user just opened. */
  explain?: () => Promise<boolean>,
): Promise<void> {
  const read = await readProjectFolder(rootPath, folder)
  const name = nameOf(folder)
  if (read.status === 'failed') {
    if (read.outside && (await explain?.())) return
    toast(i18n.t('files:tree.readFailed', { name, message: read.error }))
  } else if (read.status === 'read' && read.truncated) {
    const count = folderEntryCount(read)
    toast(i18n.t('files:tree.readTruncated', { name, count }))
  }
}

const rootKey = multiRootKey
const entryKey = multiRootEntryKey

type MultiRow =
  | {
      kind: 'root'
      key: string
      root: WorkspaceRoot
      depth: 0
      loading: boolean
      error: string | null
    }
  | {
      kind: 'entry'
      key: string
      root: WorkspaceRoot
      path: string
      depth: number
      folder: boolean
      externalSymlink?: boolean
      ignored: boolean
      loading: boolean
    }

/**
 * Multi-root Files tree shown when a project has additional external folders (`folders.length > 1`).
 * Top-level rows are collapsible workspace roots; expanding a root browses its folder tree and
 * opens files against that root while keeping tabs inside the current side panel.
 */
export function MultiRootFileTree({
  projectPath,
  roots,
  panel,
  columnKey,
  openPath,
  changes,
  local,
  collapsed,
  onOpenFile,
}: {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  panel: string
  columnKey: string
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
  local: boolean
  collapsed: number
  onOpenFile?: () => void
}) {
  const { t } = useTranslation(['files', 'common', 'composer'])
  const hideIgnored = useFilesStore((s) => s.hideIgnored)
  const byProject = useFilesStore(
    useShallow((s) => {
      const scoped: Record<string, ProjectFiles | undefined> = {}
      for (const root of roots) scoped[root.path] = s.byProject[root.path]
      return scoped
    }),
  )
  const folderReads = useFilesStore(
    useShallow((s) => {
      const scoped: Record<string, Record<string, FolderRead> | undefined> = {}
      for (const root of roots) scoped[root.path] = s.folderReads[root.path]
      return scoped
    }),
  )
  const terminal = useTerminalAllowed(projectPath)
  const composerTarget = useComposerTarget(panel)

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() =>
    initialMultiRootExpanded(columnOf(columnKey).expanded, projectPath, roots),
  )
  const [selected, setSelected] = useState<string | null>(
    () => [...columnOf(columnKey).selected][0] ?? null,
  )
  const [revealed, setRevealed] = useState(() => columnOf(columnKey).revealed)
  const [scrollFolderKey, setScrollFolderKey] = useState<string | null>(null)
  const [revealTarget, setRevealTarget] = useState<{
    kind: 'open' | 'folder' | null
    seq: number
  }>({ kind: null, seq: 0 })
  const openTarget = useMemo(
    () => resolveMultiRootOpenFile(projectPath, openPath, roots),
    [projectPath, openPath, roots],
  )
  const openReveal = revealMultiRootOpenFile(
    { expanded, selected, revealed, scrollFolderKey },
    openPath,
    openTarget,
  )
  let nextExpanded = expanded
  let nextReveal = revealTarget
  if (openReveal.changed) {
    nextExpanded = openReveal.expanded
    setRevealed(openReveal.revealed)
    setScrollFolderKey(openReveal.scrollFolderKey)
    if (openReveal.expanded !== expanded) setExpanded(openReveal.expanded)
    if (openReveal.selected !== selected) setSelected(openReveal.selected)
    nextReveal = openTarget
      ? { kind: 'open', seq: nextReveal.seq + 1 }
      : { kind: null, seq: nextReveal.seq }
  }
  // Reveal requested folder inside the matching workspace root, expanding root and ancestors.
  const revealRequest = useFilesStore((s) => s.revealedFolder[panel])
  const [treeRevealSeq, setTreeRevealSeq] = useState(() => columnOf(columnKey).treeRevealSeq)
  const revealTargetRoot = revealRequest
    ? roots.find((r) => sameRepoPath(r.path, revealRequest.root))
    : undefined
  if (revealRequest && revealTargetRoot && revealRequest.seq > treeRevealSeq) {
    const targetKey = entryKey(revealTargetRoot.path, revealRequest.path)
    setTreeRevealSeq(revealRequest.seq)
    nextExpanded = new Set([
      ...nextExpanded,
      rootKey(revealTargetRoot.path),
      ...foldersAbove(revealRequest.path).map((folder) => entryKey(revealTargetRoot.path, folder)),
      targetKey,
    ])
    setExpanded(nextExpanded)
    setSelected(targetKey)
    setScrollFolderKey(targetKey)
    nextReveal = { kind: 'folder', seq: nextReveal.seq + 1 }
  }
  useEffect(() => {
    if (openTarget && expanded.has(openTarget.rootKey) && !byProject[openTarget.rootPath]) {
      void loadFiles(openTarget.rootPath)
    }
    if (revealTargetRoot && !byProject[revealTargetRoot.path]) {
      void loadFiles(revealTargetRoot.path)
    }
  }, [openTarget, expanded, revealTargetRoot, byProject])
  const [collapseSeen, setCollapseSeen] = useState(collapsed)
  if (collapsed !== collapseSeen) {
    setCollapseSeen(collapsed)
    setExpanded(NO_PATHS)
    setScrollFolderKey(null)
    if (nextReveal.kind === 'folder') nextReveal = { kind: null, seq: nextReveal.seq }
  }
  if (nextReveal !== revealTarget) setRevealTarget(nextReveal)

  const [initialScroll] = useState(() => columnOf(columnKey).scroll)
  useEffect(() => {
    saveColumn(columnKey, {
      expanded,
      revealed,
      treeRevealSeq,
      selected: selected ? new Set([selected]) : NO_PATHS,
      anchor: selected,
    })
  }, [columnKey, expanded, revealed, treeRevealSeq, selected])

  useShownFileLists(roots.flatMap(({ path }) => (expanded.has(rootKey(path)) ? [path] : [])))

  // The folder the user opened last, not yet read; those opened again on their own explain nothing.
  const clicked = useRef<string | null>(null)
  // Load files on demand when a root is expanded, and read ignored folders as they open.
  const pendingReads = useMemo(() => {
    const list: { rootPath: string; folder: string }[] = []
    for (const root of roots) {
      if (!expanded.has(rootKey(root.path))) continue
      const files = byProject[root.path]
      if (!files) continue
      const base = buildRootIndex(files, hideIgnored)
      const reads = folderReads[root.path] ?? NO_READS
      const index = applyReads(base, reads)
      for (const key of expanded) {
        const prefix = rootKey(root.path)
        if (!key.startsWith(prefix) || key.length === prefix.length) continue
        const rel = key.slice(prefix.length)
        if (
          reads[rel] === undefined &&
          index.has(rel) &&
          isUnread(base, rel) &&
          foldersAbove(rel).every((above) => expanded.has(entryKey(root.path, above)))
        ) {
          list.push({ rootPath: root.path, folder: rel })
        }
      }
    }
    return list
  }, [roots, expanded, byProject, hideIgnored, folderReads])

  const pendingKey = useMemo(
    () =>
      pendingReads.length === 0
        ? ''
        : JSON.stringify(
            pendingReads
              .map((item) => [item.rootPath, item.folder] as const)
              .sort(([ra, fa], [rb, fb]) =>
                ra !== rb ? (ra < rb ? -1 : 1) : fa < fb ? -1 : fa > fb ? 1 : 0,
              ),
          ),
    [pendingReads],
  )
  useEffect(() => {
    if (!pendingKey) return
    for (const [rootPath, folder] of JSON.parse(pendingKey) as [string, string][]) {
      const opened = clicked.current === entryKey(rootPath, folder)
      if (opened) clicked.current = null
      void readLazyFolder(
        rootPath,
        folder,
        opened ? () => explainFolderLink(projectPath, rootPath, folder) : undefined,
      )
    }
  }, [projectPath, pendingKey])

  const rows = useMemo<MultiRow[]>(() => {
    const out: MultiRow[] = []
    for (const root of roots) {
      const rKey = rootKey(root.path)
      const files = byProject[root.path]
      const open = expanded.has(rKey)
      out.push({
        kind: 'root',
        key: rKey,
        root,
        depth: 0,
        loading: open && !files,
        error: files?.error ?? null,
      })
      if (!open || !files) continue
      const base = buildRootIndex(files, hideIgnored)
      const reads = folderReads[root.path] ?? NO_READS
      const index = applyReads(base, reads)
      const rootExpanded = collectRootExpandedFolders(expanded, root.path)
      for (const row of treeRows(index, rootExpanded)) {
        out.push({
          kind: 'entry',
          key: row.externalSymlink
            ? `ext:${entryKey(root.path, row.path)}`
            : entryKey(root.path, row.path),
          root,
          path: row.path,
          depth: row.depth + 1,
          folder: row.folder,
          ...(row.externalSymlink && { externalSymlink: true }),
          ignored: base.ignored.has(row.path) || insideAny(row.path, base.ignoredUnread),
          loading: row.folder && reads[row.path]?.status === 'loading',
        })
      }
    }
    return out
  }, [roots, byProject, expanded, hideIgnored, folderReads])

  const visibleExternalSymlinks = useMemo(() => {
    const out: string[] = []
    for (const root of roots) {
      if (!expanded.has(rootKey(root.path))) continue
      const files = byProject[root.path]
      if (!files) continue
      const links = collectVisibleExternalSymlinks({
        externalSymlinks: files.externalSymlinks,
        ignoredFolders: files.ignoredFolders,
        partialFolders: files.partialFolders,
        hideIgnored,
        folderReads: folderReads[root.path] ?? NO_READS,
      })
      for (const link of links) out.push(`${root.label}/${link}`)
    }
    return out
  }, [roots, expanded, byProject, hideIgnored, folderReads])
  const truncatedRoots = useMemo(() => {
    const names: string[] = []
    for (const root of roots) {
      if (byProject[root.path]?.truncated) names.push(root.label)
    }
    return names
  }, [roots, byProject])
  const [externalNoticeOpen, setExternalNoticeOpen] = useState(false)

  const openKey = openTarget?.entryKey ?? null
  const scrollTarget = resolveMultiRootScrollTarget(rows, openKey, scrollFolderKey)
  const scrollKey = nextReveal.kind === null ? null : `${nextReveal.kind}:${nextReveal.seq}`
  const scrollTo =
    nextReveal.kind === 'folder'
      ? scrollTarget.scrollFolderIndex >= 0
        ? scrollTarget.scrollFolderIndex
        : null
      : nextReveal.kind === 'open'
        ? scrollTarget.openIndex >= 0
          ? scrollTarget.openIndex
          : null
        : scrollTarget.scrollTo

  const toggleRoot = (root: WorkspaceRoot, open = !expanded.has(rootKey(root.path))) => {
    setScrollFolderKey(null)
    setRevealTarget((prev) => (prev.kind === 'folder' ? { kind: null, seq: prev.seq } : prev))
    const key = rootKey(root.path)
    if (open && !byProject[root.path]) void loadFiles(root.path)
    setExpanded((current) => {
      const next = new Set(current)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const toggleFolder = (
    root: WorkspaceRoot,
    folder: string,
    open = !expanded.has(entryKey(root.path, folder)),
  ) => {
    setScrollFolderKey(null)
    setRevealTarget((prev) => (prev.kind === 'folder' ? { kind: null, seq: prev.seq } : prev))
    const key = entryKey(root.path, folder)
    const reads = folderReads[root.path] ?? NO_READS
    if (open && reads[folder]?.status === 'failed') {
      void readLazyFolder(root.path, folder, () =>
        explainFolderLink(projectPath, root.path, folder),
      )
    } else if (open && reads[folder] === undefined) clicked.current = key
    setExpanded((current) => {
      const next = new Set(current)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const onRowKey: RowKey = (i, event) => {
    const row = rows[i]
    if (!row) return null
    if (event.key === 'ArrowRight') {
      if (row.kind === 'root') {
        if (!expanded.has(row.key)) {
          toggleRoot(row.root, true)
          return i
        }
        return rows[i + 1]?.depth === 1 ? i + 1 : i
      }
      if (!row.folder) return null
      if (!expanded.has(row.key)) {
        toggleFolder(row.root, row.path, true)
        return i
      }
      return rows[i + 1]?.depth === row.depth + 1 ? i + 1 : i
    }
    if (event.key === 'ArrowLeft') {
      if (row.kind === 'root') {
        if (expanded.has(row.key)) {
          toggleRoot(row.root, false)
          return i
        }
        return i
      }
      if (row.folder && expanded.has(row.key)) {
        toggleFolder(row.root, row.path, false)
        return i
      }
      const parentRel = folderOf(row.path)
      const parentKey = parentRel ? entryKey(row.root.path, parentRel) : rootKey(row.root.path)
      const at = rows.findIndex((other) => other.key === parentKey)
      return at >= 0 ? at : i
    }
    return null
  }

  const [menuRow, setMenuRow] = useState<MultiRow | null>(null)
  const hover = useAnchoredFileHover({ suppressed: menuRow !== null })
  const afterMenu = useRef<(() => void) | null>(null)
  const onContextMenu = (event: MouseEvent) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>('[data-multi-key]')
    const key = element?.dataset.multiKey
    const found = key ? (rows.find((row) => row.key === key) ?? null) : null
    setMenuRow(found)
    if (found) setSelected(found.key)
  }

  const mentionRow = (row: Extract<MultiRow, { kind: 'entry' }>) => {
    if (!composerTarget) return
    const isExternal = !sameRepoPath(row.root.path, projectPath)
    const label = isExternal ? `${row.root.label}/${row.path}` : undefined
    const missed = mentionPaths(composerTarget, row.root.path, [
      { path: row.path, folder: row.folder, ...(label ? { displayPath: label } : {}) },
    ])
    if (missed === 'no-composer') toast(t('tree.noComposer'))
    else if (missed === 'full') toast(t('composer:attachments.limit'))
  }

  const menuRoot = menuRow?.root ?? roots[0]!
  const menuFolder =
    menuRow?.kind === 'entry' ? (menuRow.folder ? menuRow.path : folderOf(menuRow.path)) : ''

  return (
    <ContextMenu
      onOpenChangeComplete={(open) => {
        const action = afterMenu.current
        if (open || !action) return
        afterMenu.current = null
        action()
      }}
    >
      <ContextMenuTrigger className="kp-tree select-none" onContextMenu={onContextMenu}>
        <TruncatedListNotice
          truncated={truncatedRoots.length > 0}
          truncatedRoots={truncatedRoots}
        />
        <VirtualRows
          count={rows.length}
          scrollTo={scrollTo}
          scrollKey={scrollKey}
          className="kp-tree__rows"
          initialScroll={initialScroll}
          onScrollTop={(scroll) => {
            hover.clear()
            saveColumn(columnKey, { scroll })
          }}
          roving
          onRowKey={onRowKey}
          role="tree"
          label={t('panel.title')}
        >
          {(i, tabIndex) => {
            const row = rows[i]!
            if (row.kind === 'root') {
              const open = expanded.has(row.key)
              return (
                <button
                  key={row.key}
                  type="button"
                  tabIndex={tabIndex}
                  role="treeitem"
                  data-kettu-slot="file-tree-row"
                  aria-level={1}
                  aria-selected={selected === row.key}
                  aria-expanded={open}
                  aria-busy={row.loading || undefined}
                  data-multi-key={row.key}
                  data-root-folder={row.root.path}
                  data-chosen={selected === row.key || undefined}
                  onClick={() => {
                    setSelected(row.key)
                    toggleRoot(row.root)
                  }}
                  style={{ paddingLeft: 8 }}
                  className="kp-node kp-node--dir font-medium"
                >
                  <span className="kp-node__chev">
                    <PaneIcon icon={ArrowRight01Icon} size={12} />
                  </span>
                  <span className="shrink-0 text-secondary">
                    {row.root.isPrimary ? (
                      <ProjectFolderMark size={16} />
                    ) : (
                      <PaneIcon icon={Folder01Icon} size={14} />
                    )}
                  </span>
                  <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
                    <TruncatedName text={row.root.name} className="truncate text-primary" />
                    {row.root.hint && (
                      <span className="shrink-0 truncate text-caption font-normal text-disabled">
                        {row.root.hint}
                      </span>
                    )}
                  </span>
                  {row.loading && <PaneSpinner />}
                </button>
              )
            }
            if (row.externalSymlink) {
              return (
                <ExternalSymlinkRow
                  key={row.key}
                  path={row.path}
                  title={row.root.isPrimary ? row.path : `${row.root.label}/${row.path}`}
                  depth={row.depth}
                  tabIndex={tabIndex}
                  ignored={row.ignored}
                  onSelect={() => {
                    hover.clear()
                    setSelected(null)
                    void explainFolderLink(projectPath, row.root.path, row.path).then(
                      (explained) => !explained && setExternalNoticeOpen(true),
                    )
                  }}
                />
              )
            }
            const open = row.folder && expanded.has(row.key)
            const current = row.key === openKey
            const isPrimaryRoot = sameRepoPath(row.root.path, projectPath)
            const change = !row.folder && isPrimaryRoot ? changes.get(row.path) : undefined
            return (
              <button
                key={row.key}
                type="button"
                tabIndex={tabIndex}
                role="treeitem"
                data-kettu-slot="file-tree-row"
                aria-level={row.depth + 1}
                aria-selected={selected === row.key}
                aria-expanded={row.folder ? open : undefined}
                aria-current={current || undefined}
                aria-busy={row.loading || undefined}
                data-multi-key={row.key}
                data-path={row.path}
                data-chosen={selected === row.key || undefined}
                data-ignored={row.ignored || undefined}
                style={{ paddingLeft: 8 + row.depth * 14 }}
                className={row.folder ? 'kp-node kp-node--dir' : 'kp-node'}
                onPointerEnter={
                  row.folder
                    ? undefined
                    : (event) =>
                        hover.enter({
                          key: row.key,
                          element: event.currentTarget,
                          source: { kind: 'project', projectPath: row.root.path, path: row.path },
                          path: row.root.isPrimary ? row.path : `${row.root.label}/${row.path}`,
                          onOpen: () => {
                            openFile(projectPath, row.path, null, {
                              ...PREVIEW,
                              root: row.root.path,
                            })
                            onOpenFile?.()
                          },
                        })
                }
                onPointerLeave={row.folder ? undefined : hover.leave}
                onPointerDown={hover.clear}
                onClick={() => {
                  hover.clear()
                  setSelected(row.key)
                  if (row.folder) toggleFolder(row.root, row.path)
                  else {
                    openFile(projectPath, row.path, null, { ...PREVIEW, root: row.root.path })
                    onOpenFile?.()
                  }
                }}
                onDoubleClick={
                  row.folder
                    ? undefined
                    : () => {
                        openFile(projectPath, row.path, null, { ...KEPT, root: row.root.path })
                        onOpenFile?.()
                      }
                }
              >
                <span className="kp-node__chev">
                  {row.folder && <PaneIcon icon={ArrowRight01Icon} size={12} />}
                </span>
                <FileTypeIcon
                  path={row.path}
                  folder={row.folder}
                  open={open}
                  projectPath={row.root.path}
                  className="size-4"
                />
                <span className="kp-node__name">
                  <TruncatedName text={nameOf(row.path)} />
                </span>
                {row.loading && <PaneSpinner />}
                {change && <ChangeBadge status={change} />}
              </button>
            )
          }}
        </VirtualRows>
        <ExternalSymlinkNotice
          paths={visibleExternalSymlinks}
          open={externalNoticeOpen}
          onOpenChange={setExternalNoticeOpen}
        />
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-56">
        {local && (
          <ContextMenuItem
            onClick={() => {
              const target = toLocalDesktopPath(
                hostFilePath(menuRoot.path, menuRow?.kind === 'entry' ? menuRow.path : ''),
                menuRoot.path,
              )
              if (target) showFileInManager(target)
            }}
          >
            <PaneIcon icon={FolderOpenIcon} size={16} />
            {t('preview.showIn', { name: fileManagerName() })}
          </ContextMenuItem>
        )}
        {canUploadToRemoteProject(menuRoot.path) && (
          <ContextMenuItem onClick={() => void uploadProjectFiles(menuRoot.path, menuFolder)}>
            <PaneIcon icon={FileUploadIcon} size={16} />
            {t('upload.choose')}
          </ContextMenuItem>
        )}
        {canDownloadFromProject(menuRoot.path) && menuRow?.kind === 'entry' && (
          <ContextMenuItem
            onClick={() =>
              menuRow.folder
                ? void downloadProjectArchive(menuRoot.path, [menuRow.path])
                : void downloadProjectFile(menuRoot.path, menuRow.path)
            }
          >
            <PaneIcon icon={Download01Icon} size={16} />
            {menuRow.folder ? t('transfer.downloadZip') : t('transfer.download')}
          </ContextMenuItem>
        )}
        {terminal && (
          <ContextMenuItem onClick={() => openTerminalIn(panel, menuFolder, menuRoot.path)}>
            <PaneIcon icon={ComputerTerminal01Icon} size={16} />
            {t('tree.openTerminal')}
          </ContextMenuItem>
        )}
        {composerTarget && menuRow?.kind === 'entry' && (
          <ContextMenuItem
            onClick={() => {
              const target = menuRow
              afterMenu.current = () => mentionRow(target)
            }}
          >
            <PaneIcon icon={AtIcon} size={16} />
            {t('tree.mention')}
          </ContextMenuItem>
        )}
        {menuRow?.kind === 'entry' && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => copyPaths(menuRoot.path, [menuRow.path], false)}>
              <PaneIcon icon={Link01Icon} size={16} />
              {t('tree.copyPath')}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => copyPaths(menuRoot.path, [menuRow.path], true)}>
              <PaneIcon icon={Link01Icon} size={16} />
              {t('tree.copyRelativePath')}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
      <AnchoredFileHoverPopover hover={hover} side="left" />
    </ContextMenu>
  )
}
