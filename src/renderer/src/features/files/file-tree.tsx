import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  DragDropProvider,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import {
  ArrowRight01Icon,
  AtIcon,
  BrowserIcon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  FileAddIcon,
  FilePasteIcon,
  FileUploadIcon,
  FolderAddIcon,
  FolderOpenIcon,
  Link01Icon,
  PencilEdit02Icon,
  Scissor01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { filterProjectPaths } from '@shared/file-location'
import {
  collectVisibleExternalSymlinks,
  filterFolderReadEntries,
  folderEntryCount,
  isCurrentTreeEditSession,
  resolveTreeEditTarget,
  type TreeEditSession,
} from '@shared/files'
import type { ChangeStatus } from '@shared/git'
import { resolveSingleRootOpenFile } from '@shared/multi-root-tree'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { toast } from '@renderer/components/ui/toast'
import { chooseFiles } from '@renderer/features/session/composer/attachments'
import { PaneIcon, PaneSpinner } from '@renderer/features/shell/panel-button'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import {
  fileManagerName,
  formatShortcut,
  isMac,
  isMod,
  isWeb,
  isWindows,
} from '@renderer/lib/platform'
import {
  openFile,
  readProjectFolder,
  unsavedUnder,
  useFilesStore,
  type FolderRead,
  type ProjectFiles,
} from '@renderer/stores/files'
import { explainFolderLink } from '@renderer/stores/folder-link'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import {
  canDownloadFromProject,
  canUploadToRemoteProject,
  downloadProjectArchive,
  downloadProjectFile,
  uploadProjectFiles,
} from '@renderer/stores/transfers'
import { panelSession } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { ChangeBadge } from './change-badge'
import { columnOf, NO_PATHS, saveColumn } from './column'
import { DeletePrompt, type Deleting } from './delete-prompt'
import { ExternalSymlinkNotice, ExternalSymlinkRow } from './external-symlinks'
import { TruncatedListNotice } from './truncated-notice'
import { TruncatedName } from './truncated-name'
import { finishFileComposerDrag, moveFileComposerDrag, startFileComposerDrag } from './file-drag'
import { useAnchoredFileHover } from './file-hover-anchor'
import { AnchoredFileHoverPopover } from './file-hover-popover'
import { FileTypeIcon } from './file-type-icon'
import { isHtmlFile, previewHtml, useHtmlPreview } from './html-preview'
import { mentionPaths, useComposerTarget } from './mention-lines'
import {
  clipboardMatchesProject,
  copyEntries,
  copyPaths,
  createEntry,
  deleteEntries,
  folderFor,
  hostFilePath,
  moveEntries,
  openTerminalIn,
  pasteInto,
  putOnClipboard,
  renameEntry,
  showFileInManager,
} from './operations'
import {
  collectKnownFolders,
  folderOf,
  foldersAbove,
  ignoredOnly,
  indexFolders,
  insideAny,
  isWithin,
  joinPath,
  movedPath,
  nameOf,
  outermost,
  treeRows,
  withReads,
  type Folder,
  type TreeRow,
} from './paths'
import { uploadInto, useUploadDrop, type Incoming } from './upload'
import { VirtualRows, type RowKey } from './virtual-rows'
import { toLocalDesktopPath } from './wsl-local'

// A single click in a list opens the preview tab, which the next single click replaces.
const PREVIEW = { preview: true, fromPanel: true }
const KEPT = { fromPanel: true }
// Where the row of a new file or folder's name stands in the list.
const DRAFT = '\0new'

/** A name being typed in the tree: a new file or folder in `folder`, or a row's new name. */
export type TreeEdit = TreeEditSession

type Line = TreeRow & { draft?: boolean }

// A press that moves the mouse starts a drag; a press held in place is still a click.
const pointerDefaults = PointerSensor.defaults.activationConstraints
const sensors = [
  PointerSensor.configure({
    activationConstraints: (event, source) => {
      const constraints =
        typeof pointerDefaults === 'function' ? pointerDefaults(event, source) : pointerDefaults
      return event.pointerType === 'mouse' ? constraints?.slice(1) : constraints
    },
  }),
]

interface TreeIndex {
  folders: Map<string, Folder>
  /** The rows the tree dims: what git ignores, and the folders that hold nothing else. */
  ignored: ReadonlySet<string>
  /** Folders git ignores as a whole, whose insides are read once they are opened. */
  ignoredUnread: ReadonlySet<string>
  /** Folders truncated during listing, whose insides are read once they are opened. */
  partialUnread: ReadonlySet<string>
  /** Ignored files and folders withheld from partial-folder reads while `hideIgnored` is on. */
  hiddenIgnoredFiles: ReadonlySet<string>
  hiddenIgnoredFolders: ReadonlySet<string>
  hideIgnored: boolean
}

// A list's folders and files, worked out once while the list lives, with what git ignores or not.
const treeIndexes = new WeakMap<ProjectFiles, { shown?: TreeIndex; hidden?: TreeIndex }>()
const NO_READS: Record<string, FolderRead> = {}
const EMPTY_PATHS: readonly string[] = []

/** Whether a folder lies in an ignored or partial root, so expanding it loads direct children on demand. */
const isUnread = (index: TreeIndex, folder: string): boolean =>
  index.ignoredUnread.has(folder) ||
  insideAny(folder, index.ignoredUnread) ||
  index.partialUnread.has(folder) ||
  insideAny(folder, index.partialUnread)

// The index with what was read of ignored or partial folders, worked out again only when a read changes.
const openedIndexes = new WeakMap<
  TreeIndex,
  { reads: Record<string, FolderRead>; folders: Map<string, Folder> }
>()

function withOpened(index: TreeIndex, reads: Record<string, FolderRead>): Map<string, Folder> {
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

function treeIndex(files: ProjectFiles, hideIgnored: boolean): TreeIndex {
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
  const index: TreeIndex = ignoring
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

/** Reads an ignored or partial folder the tree opened, telling when it could not be read whole. */
async function readFolder(
  projectPath: string,
  folder: string,
  /** Explains a link out of the project, for a folder the user just opened. */
  explain?: () => Promise<boolean>,
): Promise<void> {
  const read = await readProjectFolder(projectPath, folder)
  const name = nameOf(folder)
  if (read.status === 'failed') {
    if (read.outside && (await explain?.())) return
    toast(i18n.t('files:tree.readFailed', { name, message: read.error }))
  } else if (read.status === 'read' && read.truncated) {
    const count = folderEntryCount(read)
    toast(i18n.t('files:tree.readTruncated', { name, count }))
  }
}

/** Where a new row goes among `rows`: a folder first under its parent, a file after the folders. */
function draftAt(rows: readonly TreeRow[], parent: number, depth: number, file: boolean): number {
  let at = parent + 1
  if (!file) return at
  while (at < rows.length && rows[at]!.depth >= depth) {
    if (rows[at]!.depth === depth && !rows[at]!.folder && !rows[at]!.externalSymlink) return at
    at++
  }
  return at
}

/** The rows with the row of a new file's or folder's name among them, inside its folder. */
function withDraft(rows: TreeRow[], adding: Extract<TreeEdit, { kind: 'new' }> | null): Line[] {
  if (!adding) return rows
  const { folder, type } = adding
  const parent = folder === '' ? -1 : rows.findIndex((row) => row.path === folder)
  if (folder !== '' && parent < 0) return rows
  const depth = parent < 0 ? 0 : rows[parent]!.depth + 1
  const at = draftAt(rows, parent, depth, type === 'file')
  const draft: Line = { path: DRAFT, depth, folder: type === 'folder', draft: true }
  return [...rows.slice(0, at), draft, ...rows.slice(at)]
}

/** What the tree is for a project: its folders and files, open or not, and what one does to them. */
export function FileTree({
  projectPath,
  panel,
  columnKey,
  files,
  openPath,
  changes,
  reviewCounts,
  onlyPaths,
  local,
  edit,
  onEdit,
  collapsed,
  uploadRef,
  onOpenFile,
}: {
  projectPath: string
  /** The side panel the pane shows in, whose session a mention goes to. */
  panel: string
  columnKey: string
  files: ProjectFiles
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
  /** Pending review comment counts per file path, shown as subtle blue count pills. */
  reviewCounts?: ReadonlyMap<string, number>
  /** When set, restricts visible rows to these file paths and their ancestor folders. */
  onlyPaths?: ReadonlySet<string> | null
  /** The project is on this computer, so the file manager reaches it. */
  local: boolean
  edit: TreeEdit | null
  onEdit: (edit: TreeEdit | null) => void
  /** Counts Collapse all, which closes every folder. */
  collapsed: number
  /** Set while the tree shows to what uploads into its chosen row's folder. */
  uploadRef?: RefObject<((incoming: Incoming[]) => void) | null>
  /** Called right after opening a file from the tree (e.g. to dismiss a narrow drawer). */
  onOpenFile?: () => void
}) {
  const { t } = useTranslation(['files', 'common', 'composer'])
  const hideIgnored = useFilesStore((s) => s.hideIgnored)
  const reads = useFilesStore((s) => s.folderReads[projectPath] ?? NO_READS)
  const effectiveFiles = useMemo<ProjectFiles>(() => {
    if (!onlyPaths) return files
    const kept = filterProjectPaths(files.paths, onlyPaths, projectPath)
    const keptIgnored = hideIgnored ? [] : filterProjectPaths(files.ignored, onlyPaths, projectPath)
    const allKept = [...kept, ...keptIgnored]
    return {
      ...files,
      paths: kept,
      folders: [],
      ignored: keptIgnored,
      ignoredFolders: [],
      partialFolders: [],
      externalSymlinks: [],
      known: new Set(allKept),
      knownFolders: collectKnownFolders(allKept),
      truncated: false,
    }
  }, [files, onlyPaths, projectPath, hideIgnored])
  const base = treeIndex(effectiveFiles, hideIgnored)
  const index = withOpened(base, reads)
  const isFolder = (path: string) => index.has(path)
  const dimmed = (path: string) => base.ignored.has(path) || insideAny(path, base.ignoredUnread)
  const visibleExternalSymlinks = useMemo(
    () =>
      collectVisibleExternalSymlinks({
        externalSymlinks: effectiveFiles.externalSymlinks,
        ignoredFolders: effectiveFiles.ignoredFolders,
        partialFolders: effectiveFiles.partialFolders,
        hideIgnored,
        folderReads: reads,
      }),
    [
      effectiveFiles.externalSymlinks,
      effectiveFiles.ignoredFolders,
      effectiveFiles.partialFolders,
      hideIgnored,
      reads,
    ],
  )
  const [externalNoticeOpen, setExternalNoticeOpen] = useState(false)
  const [expanded, setExpanded] = useState(() => columnOf(columnKey).expanded)
  const [selected, setSelected] = useState(() => columnOf(columnKey).selected)
  const [anchor, setAnchor] = useState(() => columnOf(columnKey).anchor)
  // A file opened from the conversation shows in the tree, its folders opened, and chosen.
  const [revealed, setRevealed] = useState(() => columnOf(columnKey).revealed)
  const [scrollFolder, setScrollFolder] = useState<string | null>(null)
  const [revealTarget, setRevealTarget] = useState<{
    kind: 'open' | 'folder' | 'focus' | null
    seq: number
  }>({ kind: null, seq: 0 })
  const openRelativePath = useMemo(
    () => resolveSingleRootOpenFile(projectPath, openPath),
    [projectPath, openPath],
  )
  let nextExpanded = expanded
  let nextReveal = revealTarget
  if (openPath !== revealed) {
    setRevealed(openPath)
    setScrollFolder(null)
    // An agent's own file or a file from another workspace root is in no folder of this tree.
    if (openRelativePath) {
      nextExpanded = new Set([...nextExpanded, ...foldersAbove(openRelativePath)])
      setExpanded(nextExpanded)
      setSelected(new Set([openRelativePath]))
      setAnchor(openRelativePath)
      nextReveal = { kind: 'open', seq: nextReveal.seq + 1 }
    } else if (nextReveal.kind === 'open' || nextReveal.kind === 'folder') {
      nextReveal = { kind: null, seq: nextReveal.seq }
    }
  }
  // 响应文件夹定位请求：展开祖先目录与目标目录本身，高亮选中并滚动到该行。
  const revealRequest = useFilesStore((s) => s.revealedFolder[panel])
  const [treeRevealSeq, setTreeRevealSeq] = useState(() => columnOf(columnKey).treeRevealSeq)
  if (revealRequest && revealRequest.root === projectPath && revealRequest.seq > treeRevealSeq) {
    setTreeRevealSeq(revealRequest.seq)
    nextExpanded = new Set([
      ...nextExpanded,
      ...foldersAbove(revealRequest.path),
      revealRequest.path,
    ])
    setExpanded(nextExpanded)
    setSelected(new Set([revealRequest.path]))
    setAnchor(revealRequest.path)
    setScrollFolder(revealRequest.path)
    nextReveal = { kind: 'folder', seq: nextReveal.seq + 1 }
  }
  const [collapseSeen, setCollapseSeen] = useState(collapsed)
  if (collapsed !== collapseSeen) {
    setCollapseSeen(collapsed)
    nextExpanded = NO_PATHS
    setExpanded(NO_PATHS)
    setScrollFolder(null)
    if (nextReveal.kind === 'folder') nextReveal = { kind: null, seq: nextReveal.seq }
  }
  // A new name is typed inside its folder, which opens for it.
  const [editSeen, setEditSeen] = useState(edit)
  if (edit !== editSeen) {
    setEditSeen(edit)
    if (edit?.kind === 'new' && edit.folder !== '') {
      nextExpanded = new Set([...nextExpanded, ...foldersAbove(`${edit.folder}/`)])
      setExpanded(nextExpanded)
    }
  }
  if (nextReveal !== revealTarget) setRevealTarget(nextReveal)
  const [initialScroll] = useState(() => columnOf(columnKey).scroll)
  useEffect(
    () => saveColumn(columnKey, { expanded, revealed, treeRevealSeq, selected, anchor }),
    [columnKey, expanded, revealed, treeRevealSeq, selected, anchor],
  )
  // The folder the user opened last, not yet read; those opened again on their own explain nothing.
  const clicked = useRef<string | null>(null)
  // An ignored or partial folder is read when it shows open, its folders above it open too.
  const toReadKey = useMemo(() => {
    const toRead: string[] = []
    for (const folder of expanded) {
      if (
        reads[folder] === undefined &&
        index.has(folder) &&
        isUnread(base, folder) &&
        foldersAbove(folder).every((above) => expanded.has(above))
      ) {
        toRead.push(folder)
      }
    }
    toRead.sort()
    return toRead.join('\0')
  }, [expanded, reads, index, base])
  useEffect(() => {
    if (toReadKey === '') return
    for (const folder of toReadKey.split('\0')) {
      const opened = clicked.current === folder
      if (opened) clicked.current = null
      void readFolder(
        projectPath,
        folder,
        opened ? () => explainFolderLink(projectPath, projectPath, folder) : undefined,
      )
    }
  }, [projectPath, toReadKey])
  const webHostId = useWebHostStore((s) => (isWeb ? (s.host?.id ?? null) : null))
  // Another computer's project names its host in its path.
  const targetHostId = isWeb && hostOfPath(projectPath) === null ? webHostId : undefined
  const clipboard = useFilesStore((s) =>
    clipboardMatchesProject(s.clipboard, projectPath, targetHostId) ? s.clipboard : null,
  )
  const cutPaths = useMemo(() => (clipboard?.cut ? clipboard.paths : EMPTY_PATHS), [clipboard])
  const terminal = useTerminalAllowed(projectPath)
  const sessionId = panelSession(panel)
  const composerTarget = useComposerTarget(panel)
  const previews = useHtmlPreview(sessionId, projectPath)

  const adding = edit?.kind === 'new' ? edit : null
  const rows = useMemo(
    () => withDraft(treeRows(index, expanded), adding),
    [index, expanded, adding],
  )
  const openIndex = openRelativePath ? rows.findIndex((r) => r.path === openRelativePath) : -1
  const scrollFolderIndex =
    scrollFolder === null ? -1 : rows.findIndex((r) => r.path === scrollFolder)

  // The row to focus once the list shows it, after a name was typed or files moved.
  const box = useRef<HTMLDivElement>(null)
  const [focusPath, setFocusPath] = useState<string | null>(null)
  const requestFocusPath = (path: string) => {
    setFocusPath(path)
    setRevealTarget((prev) => ({ kind: 'focus', seq: prev.seq + 1 }))
  }
  useEffect(() => {
    if (focusPath === null) return
    const row = box.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(focusPath)}"]`)
    if (!row) return
    row.focus()
    setFocusPath(null)
  }, [focusPath, rows])
  const focusIndex = focusPath === null ? -1 : rows.findIndex((r) => r.path === focusPath)
  const activeRevealKind =
    nextReveal.kind === 'focus' && focusPath === null ? null : nextReveal.kind
  const scrollKey = activeRevealKind === null ? null : `${activeRevealKind}:${nextReveal.seq}`
  const scrollTo =
    activeRevealKind === 'focus'
      ? focusIndex >= 0
        ? focusIndex
        : null
      : activeRevealKind === 'folder'
        ? scrollFolderIndex >= 0
          ? scrollFolderIndex
          : null
        : activeRevealKind === 'open'
          ? openIndex >= 0
            ? openIndex
            : null
          : openIndex < 0
            ? null
            : openIndex

  const toggle = (folder: string, open = !expanded.has(folder)) => {
    if (open === expanded.has(folder)) return
    // A folder that could not be read is read again each time it opens.
    if (open && reads[folder]?.status === 'failed') {
      void readFolder(projectPath, folder, () =>
        explainFolderLink(projectPath, projectPath, folder),
      )
    } else if (open && reads[folder] === undefined) clicked.current = folder
    const next = new Set(expanded)
    if (open) next.add(folder)
    else next.delete(folder)
    setExpanded(next)
  }

  const choose = (paths: readonly string[], from: string | null = paths[0] ?? null) => {
    setSelected(new Set(paths))
    setAnchor(from)
  }

  /** The chosen paths in the order the tree shows them. */
  const chosen = (): string[] => {
    const shown = rows.filter((row) => selected.has(row.path)).map((row) => row.path)
    return [...shown, ...[...selected].filter((path) => !shown.includes(path))]
  }

  /** What an action on `path` acts on: the chosen rows when it is one of them, else itself. */
  const targetsOf = (path: string | null): string[] =>
    path === null ? [] : selected.has(path) ? chosen() : [path]

  const rangeTo = (path: string): string[] => {
    const from = anchor === null ? -1 : rows.findIndex((row) => row.path === anchor)
    const to = rows.findIndex((row) => row.path === path)
    if (from < 0 || to < 0) return [path]
    const [low, high] = from <= to ? [from, to] : [to, from]
    return rows
      .slice(low, high + 1)
      .flatMap((row) => (row.draft || row.externalSymlink ? [] : [row.path]))
  }

  const onRowClick = (row: Line, event: MouseEvent) => {
    setScrollFolder(null)
    setRevealTarget((prev) => (prev.kind === 'folder' ? { kind: null, seq: prev.seq } : prev))
    if (isMod(event)) {
      const next = new Set(selected)
      if (next.has(row.path)) next.delete(row.path)
      else next.add(row.path)
      setSelected(next)
      setAnchor(row.path)
      return
    }
    if (event.shiftKey) {
      setSelected(new Set(rangeTo(row.path)))
      return
    }
    choose([row.path])
    if (row.folder) toggle(row.path)
    else openFile(projectPath, row.path, null, PREVIEW)
  }

  // The arrow keys move the choice with the focus, and with Shift reach from the anchor.
  const moving = useRef<{ shift: boolean } | null>(null)
  const onRowFocus = (row: Line) => {
    const move = moving.current
    moving.current = null
    if (!move || row.draft) return
    if (row.externalSymlink) {
      if (!move.shift) setSelected(NO_PATHS)
      return
    }
    if (move.shift) setSelected(new Set(rangeTo(row.path)))
    else choose([row.path])
  }

  // ArrowRight opens a folder, then goes into it; ArrowLeft closes it, then goes to its parent.
  const onRowKey: RowKey = (i, event) => {
    const row = rows[i]
    if (!row) return null
    if (event.key === 'ArrowRight') {
      if (!row.folder) return null
      if (!expanded.has(row.path)) {
        toggle(row.path, true)
        return i
      }
      return rows[i + 1]?.depth === row.depth + 1 ? i + 1 : i
    }
    if (event.key === 'ArrowLeft') {
      if (row.folder && expanded.has(row.path)) {
        toggle(row.path, false)
        return i
      }
      const parent = folderOf(row.path)
      const at = parent ? rows.findIndex((r) => r.path === parent) : -1
      return at >= 0 ? at : i
    }
    return null
  }

  const [deleting, setDeleting] = useState<Deleting | null>(null)
  const trashWithoutConfirm = async (outer: string[]) => {
    const outcome = await deleteEntries(projectPath, outer, false, targetHostId)
    if (outcome === 'no-trash') {
      setDeleting({ paths: outer, permanently: true, unsaved: [] })
      return
    }
    if (outcome !== 'done') return
    setSelected(NO_PATHS)
    const trash = t(
      isMac ? 'tree.trash.mac' : isWindows ? 'tree.trash.windows' : 'tree.trash.linux',
    )
    toast(
      outer.length === 1
        ? t('tree.movedToTrashOne', { name: nameOf(outer[0]!), trash })
        : t('tree.movedToTrashMany', { count: outer.length, trash }),
      undefined,
      { icon: Delete02Icon },
    )
  }
  const askDelete = (paths: string[]) => {
    if (paths.length === 0) return
    const outer = outermost(paths)
    const unsaved = unsavedUnder(projectPath, outer)
    if (unsaved.length > 0) {
      setDeleting({ paths: outer, permanently: false, unsaved })
      return
    }
    void trashWithoutConfirm(outer)
  }
  const answerDelete = async (confirmed: boolean) => {
    const asked = deleting
    setDeleting(null)
    if (!confirmed || !asked) return
    const outcome = await deleteEntries(projectPath, asked.paths, asked.permanently, targetHostId)
    if (outcome === 'no-trash') setDeleting({ ...asked, permanently: true })
    else if (outcome === 'done') setSelected(NO_PATHS)
  }

  /**
   * Expands the folders above the paths, chooses them and focuses the first. Open folders that
   * `moves` took elsewhere stay open there.
   */
  const showPaths = (paths: string[], moves: readonly { from: string; to: string }[] = []) => {
    if (paths.length === 0) return
    const open = [...expanded].map((folder) => {
      const move = moves.find(({ from }) => isWithin(folder, from))
      return move ? movedPath(folder, move.from, move.to) : folder
    })
    setExpanded(new Set([...open, ...paths.flatMap((path) => foldersAbove(path))]))
    choose(paths)
    requestFocusPath(paths[0]!)
  }

  /** What went where when `paths` moved into `folder` and arrived as `arrived`. */
  const movesOf = (paths: readonly string[], folder: string, arrived: readonly string[]) =>
    outermost(paths).flatMap((from) => {
      const to = joinPath(folder, nameOf(from))
      return arrived.includes(to) ? [{ from, to }] : []
    })

  const paste = async (folder: string) => {
    if (!clipboard) return
    const arrived = await pasteInto(projectPath, folder, targetHostId)
    showPaths(arrived, clipboard.cut ? movesOf(clipboard.paths, folder, arrived) : [])
  }

  /** Uploads into `folder`, then opens the folders above what arrived and chooses it. */
  const upload = (folder: string, incoming: Incoming[]) =>
    void uploadInto(projectPath, panel, folder, incoming).then((arrived) => {
      if (arrived.length === 0) return
      setExpanded((open) => new Set([...open, ...arrived.flatMap((path) => foldersAbove(path))]))
      choose(arrived)
      // A long upload leaves the focus where the user went meanwhile.
      const active = document.activeElement
      if (!active || active === document.body || box.current?.contains(active)) {
        requestFocusPath(arrived[0]!)
      }
    })

  /** The folder of the chosen row, the one clicked last when several are; the project's when none. */
  const chosenFolder = (): string => {
    const path =
      anchor !== null && selected.has(anchor)
        ? anchor
        : selected.size === 1
          ? [...selected][0]!
          : null
    return folderFor(path, path !== null && isFolder(path))
  }
  useEffect(() => {
    if (!uploadRef) return
    uploadRef.current = (incoming) => upload(chosenFolder(), incoming)
    return () => {
      uploadRef.current = null
    }
  })

  // Files dragged in from the file manager go into the folder under the pointer.
  const folderAt = (target: EventTarget | null): string => {
    const path =
      target instanceof Element
        ? target.closest<HTMLElement>('[data-path]')?.dataset.path
        : undefined
    if (path === undefined || path === DRAFT) return ''
    return isFolder(path) ? path : folderOf(path)
  }
  const fileDrop = useUploadDrop(folderAt, upload)

  const reveal = (path: string) => {
    const target = toLocalDesktopPath(hostFilePath(projectPath, path), projectPath)
    if (target) showFileInManager(target)
  }

  const mention = (paths: string[]) => {
    if (!composerTarget) return
    const missed = mentionPaths(
      composerTarget,
      projectPath,
      paths.map((path) => ({ path, folder: isFolder(path) })),
    )
    if (missed === 'no-composer') toast(t('tree.noComposer'))
    else if (missed === 'full') toast(t('composer:attachments.limit'))
  }

  const editRef = useRef(edit)
  const projectPathRef = useRef(projectPath)
  const treeMountedRef = useRef(true)
  useLayoutEffect(() => {
    editRef.current = edit
    projectPathRef.current = projectPath
  })
  useEffect(() => {
    treeMountedRef.current = true
    return () => {
      treeMountedRef.current = false
    }
  }, [])

  const startRename = (path: string) => onEdit({ kind: 'rename', path })

  const finishEdit = async (typed: string | null): Promise<string | null> => {
    const current = edit
    const startedProject = projectPath
    if (!current || typed === null) {
      onEdit(null)
      box.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus()
      return null
    }
    const target = resolveTreeEditTarget(typed, current)
    const isStillCurrent = () =>
      isCurrentTreeEditSession({
        mounted: treeMountedRef.current,
        startedProjectPath: startedProject,
        currentProjectPath: projectPathRef.current,
        startedEdit: current,
        currentEdit: editRef.current,
      })
    if (current.kind === 'new') {
      if (target.kind !== 'path') {
        onEdit(null)
        return null
      }
      let tooLong = false
      const ok = await createEntry(startedProject, target.path, current.type, {
        onNameTooLong: () => {
          tooLong = true
        },
      })
      if (!isStillCurrent()) return null
      if (tooLong) return t('tree.nameTooLong')
      onEdit(null)
      if (ok) {
        showPaths([target.path])
        if (current.type === 'file') onOpenFile?.()
      }
      return null
    }
    if (target.kind !== 'path') {
      onEdit(null)
      requestFocusPath(current.path)
      return null
    }
    let tooLong = false
    const ok = await renameEntry(startedProject, current.path, target.path, targetHostId, {
      onNameTooLong: () => {
        tooLong = true
      },
    })
    if (!isStillCurrent()) return null
    if (tooLong) return t('tree.nameTooLong')
    onEdit(null)
    if (ok) {
      showPaths([target.path], [{ from: current.path, to: target.path }])
    } else requestFocusPath(current.path)
    return null
  }

  /** Why a typed name cannot be used, as the field says while it is typed. */
  const nameProblem = (typed: string): string | null => {
    if (!edit) return null
    const target = resolveTreeEditTarget(typed, edit)
    if (target.kind === 'invalid') return t('tree.nameInvalid')
    if (target.kind !== 'path') return null
    const own = edit.kind === 'rename' ? edit.path : null
    // Only a change of case names the row itself, which the host renames.
    if (own !== null && target.path.toLowerCase() === own.toLowerCase()) return null
    const parentEntry = index.get(folderOf(target.path))
    const taken =
      files.known.has(target.path) ||
      index.has(target.path) ||
      !!parentEntry?.files.includes(target.path) ||
      !!parentEntry?.externalSymlinks?.includes(target.path)
    if (taken) {
      return t('tree.nameTaken', { name: nameOf(target.path) })
    }
    return null
  }

  const focusedPath = (): string | null => {
    const active = document.activeElement
    if (!(active instanceof HTMLElement) || !box.current?.contains(active)) return null
    const path = active.closest<HTMLElement>('[data-path]')?.dataset.path
    return path === undefined || path === DRAFT ? null : path
  }

  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    const navigation = ['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']
    moving.current =
      navigation.includes(event.key) && !event.altKey && !event.metaKey && !event.ctrlKey
        ? { shift: event.shiftKey }
        : null
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.target instanceof HTMLInputElement) return
    const focused = focusedPath()
    const targets = targetsOf(focused)
    const mod = isMod(event)
    const plainMod = mod && !event.altKey && !event.shiftKey
    const run = (action: () => void) => {
      event.preventDefault()
      event.stopPropagation()
      action()
    }
    if (event.key === 'F2' && !mod && targets.length === 1)
      return run(() => startRename(targets[0]!))
    if ((event.key === 'Delete' && !mod) || (event.key === 'Backspace' && plainMod)) {
      if (targets.length > 0) run(() => askDelete(targets))
      return
    }
    if (plainMod && event.code === 'KeyA') {
      return run(() =>
        choose(
          rows.flatMap((row) => (row.draft || row.externalSymlink ? [] : [row.path])),
          anchor,
        ),
      )
    }
    if (plainMod && (event.code === 'KeyC' || event.code === 'KeyX') && targets.length > 0) {
      return run(() => putOnClipboard(projectPath, targets, event.code === 'KeyX', targetHostId))
    }
    if (plainMod && event.code === 'KeyV' && clipboard) {
      return run(() => void paste(folderFor(focused, focused !== null && isFolder(focused))))
    }
    if (mod && event.altKey && event.code === 'KeyC' && targets.length > 0) {
      return run(() => copyPaths(projectPath, targets, event.shiftKey))
    }
    if (mod && event.altKey && !event.shiftKey && event.code === 'KeyR' && local) {
      return run(() => reveal(targets[0] ?? ''))
    }
    if (event.key === 'Escape' && clipboard?.cut) {
      return run(() => useFilesStore.setState({ clipboard: null }))
    }
  }

  // The context menu's row, or null for the tree's empty room; an action waiting for it to close.
  const [menuPath, setMenuPath] = useState<string | null>(null)
  const afterMenu = useRef<(() => void) | null>(null)
  // Whether the item chosen last moves the focus itself, so the closing menu leaves it alone; the
  // menu unmounts after it ran, so this lasts until the menu opens again.
  const keepsFocus = useRef(false)
  const queue = (action: () => void) => {
    afterMenu.current = action
    keepsFocus.current = true
  }
  const onContextMenu = (event: MouseEvent) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-path]')
    const path = row?.dataset.path ?? null
    if (path === DRAFT || edit !== null) return
    keepsFocus.current = false
    setMenuPath(path)
    if (path !== null && !selected.has(path)) choose([path])
  }

  // Drag and drop: the rows dragged, and the folder they would go into ('' for the project's).
  const [dragged, setDragged] = useState<string[] | null>(null)
  const [dropFolder, setDropFolder] = useState<string | null>(null)
  const hover = useAnchoredFileHover({
    suppressed: edit !== null || dragged !== null || menuPath !== null,
  })
  const inTree = (point: { x: number; y: number }) => {
    const rect = box.current?.getBoundingClientRect()
    return (
      !!rect &&
      point.x >= rect.left &&
      point.x <= rect.right &&
      point.y >= rect.top &&
      point.y <= rect.bottom
    )
  }
  const folderUnder = (event: DragMoveEvent | DragEndEvent): string | null => {
    const target = event.operation.target?.data as { folder?: string } | undefined
    if (target?.folder !== undefined) return target.folder
    return inTree(event.operation.position.current) ? '' : null
  }
  /** Whether the dragged rows may go into `folder`: never a folder into itself. */
  const canDrop = (paths: readonly string[], folder: string) =>
    !paths.some((path) => isFolder(path) && isWithin(folder, path))
  const onDragStart = (event: DragStartEvent) => {
    const path = (event.operation.source?.data as { path?: string } | undefined)?.path
    if (path === undefined) return
    const paths = selected.has(path) ? chosen() : [path]
    if (!selected.has(path)) choose([path])
    const top = outermost(paths)
    setDragged(top)
    startFileComposerDrag(
      {
        sessionId: composerTarget?.draft ?? sessionId,
        projectPath,
        entries: top.map((entry) => ({ path: entry, folder: isFolder(entry) })),
      },
      event.operation.position.current,
    )
  }
  const onDragMove = (event: DragMoveEvent) => {
    const point = event.to ?? event.operation.position.current
    const over = moveFileComposerDrag(point)
    if (over) {
      setDropFolder(null)
      return
    }
    const folder = folderUnder(event)
    setDropFolder(folder !== null && dragged && canDrop(dragged, folder) ? folder : null)
  }
  const onDragEnd = (event: DragEndEvent) => {
    const paths = dragged
    const droppedInComposer = finishFileComposerDrag(
      event.canceled,
      event.operation.position.current,
      (targetSessionId, targetProjectPath, entries) => {
        const missed = mentionPaths(targetSessionId, targetProjectPath, entries)
        if (missed === 'no-composer') toast(t('tree.noComposer'))
        else if (missed === 'full') toast(t('composer:attachments.limit'))
      },
    )
    const folder = droppedInComposer ? null : folderUnder(event)
    setDragged(null)
    setDropFolder(null)
    if (droppedInComposer) return
    if (event.canceled || !paths || folder === null || !canDrop(paths, folder)) return
    const copy = !!(event.nativeEvent as globalThis.MouseEvent | undefined)?.altKey
    if (copy) void copyEntries(projectPath, paths, folder).then((copies) => showPaths(copies))
    else {
      void moveEntries(projectPath, paths, folder, targetHostId).then((arrived) =>
        showPaths(arrived, movesOf(paths, folder, arrived)),
      )
    }
  }

  // Where rows dragged in the tree, or files dragged in from outside, would go.
  const dropping = dropFolder ?? fileDrop.over
  const menuTargets = targetsOf(menuPath)
  const menuFolder = folderFor(menuPath, menuPath !== null && isFolder(menuPath))
  // An HTML file of the session's folder, whose page the menu offers to preview.
  const menuFile = menuTargets.length === 1 ? menuTargets[0]! : null
  const menuSingleFile = menuFile !== null && !isFolder(menuFile) ? menuFile : null
  const canRemoteDownload = canDownloadFromProject(projectPath)
  const canRemoteUpload = canUploadToRemoteProject(projectPath)
  const menuPage =
    previews && menuFile !== null && !isFolder(menuFile) && isHtmlFile(menuFile) ? menuFile : null
  const shortcut = (keys: string) => (
    <ContextMenuShortcut>{formatShortcut(keys)}</ContextMenuShortcut>
  )

  return (
    <DragDropProvider
      sensors={sensors}
      onDragStart={onDragStart}
      onDragMove={onDragMove}
      onDragEnd={onDragEnd}
    >
      <ContextMenu
        disabled={edit !== null}
        // A field to type a name in waits for the menu to close, which holds the focus till then.
        onOpenChangeComplete={(open) => {
          const action = afterMenu.current
          if (open || !action) return
          afterMenu.current = null
          action()
        }}
      >
        <ContextMenuTrigger
          ref={box}
          className="kp-tree select-none"
          data-drop={dropping === '' || undefined}
          onContextMenu={onContextMenu}
          onKeyDownCapture={onKeyDownCapture}
          onKeyDown={onKeyDown}
          {...fileDrop.handlers}
        >
          <TruncatedListNotice truncated={effectiveFiles.truncated} />
          {rows.length === 0 ? (
            <p className="kp-tree__note">{t('browser.empty')}</p>
          ) : (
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
                const editing =
                  row.draft || (edit?.kind === 'rename' && edit.path === row.path) ? edit : null
                if (editing) {
                  return (
                    <NameRow
                      key={
                        editing.kind === 'new'
                          ? `${row.path}\0${editing.folder}\0${editing.type}`
                          : row.path
                      }
                      row={row}
                      initial={editing.kind === 'rename' ? nameOf(row.path) : ''}
                      label={
                        editing.kind === 'rename'
                          ? t('tree.renameLabel', { name: nameOf(row.path) })
                          : t(row.folder ? 'tree.newFolderLabel' : 'tree.newFileLabel')
                      }
                      problem={nameProblem}
                      onFinish={finishEdit}
                    />
                  )
                }
                if (row.externalSymlink) {
                  return (
                    <ExternalSymlinkRow
                      key={`ext:${row.path}`}
                      path={row.path}
                      depth={row.depth}
                      tabIndex={tabIndex}
                      ignored={dimmed(row.path)}
                      onSelect={() => {
                        hover.clear()
                        setSelected(NO_PATHS)
                        void explainFolderLink(projectPath, projectPath, row.path).then(
                          (explained) => !explained && setExternalNoticeOpen(true),
                        )
                      }}
                      onFocus={() => onRowFocus(row)}
                    />
                  )
                }
                return (
                  <TreeItem
                    key={row.path}
                    row={row}
                    tabIndex={tabIndex}
                    open={expanded.has(row.path)}
                    ignored={dimmed(row.path)}
                    loading={row.folder && reads[row.path]?.status === 'loading'}
                    current={row.path === openRelativePath}
                    chosen={selected.has(row.path)}
                    cut={cutPaths.some((path) => isWithin(row.path, path))}
                    drop={dropping !== null && dropping !== '' && isWithin(row.path, dropping)}
                    change={row.folder ? undefined : changes.get(row.path)}
                    reviewCount={row.folder ? 0 : (reviewCounts?.get(row.path) ?? 0)}
                    onClick={(event) => {
                      hover.clear()
                      onRowClick(row, event)
                      if (!row.folder && !event.shiftKey && !isMod(event)) onOpenFile?.()
                    }}
                    onDoubleClick={
                      row.folder
                        ? undefined
                        : () => {
                            hover.clear()
                            openFile(projectPath, row.path, null, KEPT)
                            onOpenFile?.()
                          }
                    }
                    onPointerEnter={
                      row.folder
                        ? undefined
                        : (event) =>
                            hover.enter({
                              key: `${projectPath}\0${row.path}`,
                              element: event.currentTarget,
                              source: { kind: 'project', projectPath, path: row.path },
                              path: row.path,
                              onOpen: () => {
                                openFile(projectPath, row.path, null, PREVIEW)
                                onOpenFile?.()
                              },
                            })
                    }
                    onPointerLeave={row.folder ? undefined : hover.leave}
                    onPointerDown={hover.clear}
                    onFocus={() => onRowFocus(row)}
                  />
                )
              }}
            </VirtualRows>
          )}
          <ExternalSymlinkNotice
            paths={visibleExternalSymlinks}
            open={externalNoticeOpen}
            onOpenChange={setExternalNoticeOpen}
          />
        </ContextMenuTrigger>
        {/* The menu leaves the focus alone for what takes it once it closes. */}
        <ContextMenuContent className="min-w-56" finalFocus={() => !keepsFocus.current}>
          {menuPage !== null && sessionId && (
            <>
              <ContextMenuItem onClick={() => void previewHtml(sessionId, menuPage)}>
                <PaneIcon icon={BrowserIcon} size={16} />
                {t('htmlPreview.preview')}
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          )}
          <ContextMenuItem
            onClick={() => queue(() => onEdit({ kind: 'new', folder: menuFolder, type: 'file' }))}
          >
            <PaneIcon icon={FileAddIcon} size={16} />
            {t('tree.newFile')}
          </ContextMenuItem>
          <ContextMenuItem
            onClick={() => queue(() => onEdit({ kind: 'new', folder: menuFolder, type: 'folder' }))}
          >
            <PaneIcon icon={FolderAddIcon} size={16} />
            {t('tree.newFolder')}
          </ContextMenuItem>
          {/* The browser's picker opens while the click lasts, so it is not queued. */}
          {isWeb && (
            <ContextMenuItem
              onClick={() =>
                void chooseFiles().then((chosen) =>
                  upload(
                    menuFolder,
                    chosen.map((file) => ({ file, folder: false })),
                  ),
                )
              }
            >
              <PaneIcon icon={FileUploadIcon} size={16} />
              {t('upload.choose')}
            </ContextMenuItem>
          )}
          {canRemoteUpload && (
            <ContextMenuItem onClick={() => void uploadProjectFiles(projectPath, menuFolder)}>
              <PaneIcon icon={FileUploadIcon} size={16} />
              {t('upload.choose')}
            </ContextMenuItem>
          )}
          {canRemoteDownload && menuTargets.length > 0 && (
            <ContextMenuItem
              onClick={() =>
                menuSingleFile !== null
                  ? void downloadProjectFile(projectPath, menuSingleFile)
                  : void downloadProjectArchive(projectPath, menuTargets)
              }
            >
              <PaneIcon icon={Download01Icon} size={16} />
              {menuSingleFile !== null ? t('transfer.download') : t('transfer.downloadZip')}
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          {local && (
            <ContextMenuItem onClick={() => reveal(menuTargets[0] ?? '')}>
              <PaneIcon icon={FolderOpenIcon} size={16} />
              {t('preview.showIn', { name: fileManagerName() })}
              {shortcut('Alt+Mod+R')}
            </ContextMenuItem>
          )}
          {terminal && (
            <ContextMenuItem onClick={() => openTerminalIn(panel, menuFolder)}>
              <PaneIcon icon={ComputerTerminal01Icon} size={16} />
              {t('tree.openTerminal')}
            </ContextMenuItem>
          )}
          {composerTarget && menuTargets.length > 0 && (
            <ContextMenuItem onClick={() => queue(() => mention(menuTargets))}>
              <PaneIcon icon={AtIcon} size={16} />
              {t('tree.mention')}
            </ContextMenuItem>
          )}
          {menuTargets.length > 0 && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                onClick={() => putOnClipboard(projectPath, menuTargets, true, targetHostId)}
              >
                <PaneIcon icon={Scissor01Icon} size={16} />
                {t('tree.cut')}
                {shortcut('Mod+X')}
              </ContextMenuItem>
              <ContextMenuItem
                onClick={() => putOnClipboard(projectPath, menuTargets, false, targetHostId)}
              >
                <PaneIcon icon={Copy01Icon} size={16} />
                {t('tree.copy')}
                {shortcut('Mod+C')}
              </ContextMenuItem>
            </>
          )}
          {clipboard && (
            <>
              {menuTargets.length === 0 && <ContextMenuSeparator />}
              <ContextMenuItem onClick={() => void paste(menuFolder)}>
                <PaneIcon icon={FilePasteIcon} size={16} />
                {t('tree.paste')}
                {shortcut('Mod+V')}
              </ContextMenuItem>
            </>
          )}
          {menuTargets.length > 0 && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onClick={() => copyPaths(projectPath, menuTargets, false)}>
                <PaneIcon icon={Link01Icon} size={16} />
                {t('tree.copyPath')}
                {shortcut('Alt+Mod+C')}
              </ContextMenuItem>
              <ContextMenuItem onClick={() => copyPaths(projectPath, menuTargets, true)}>
                <PaneIcon icon={Link01Icon} size={16} />
                {t('tree.copyRelativePath')}
                {shortcut('Shift+Alt+Mod+C')}
              </ContextMenuItem>
              <ContextMenuSeparator />
              {menuTargets.length === 1 && (
                <ContextMenuItem onClick={() => queue(() => startRename(menuTargets[0]!))}>
                  <PaneIcon icon={PencilEdit02Icon} size={16} />
                  {t('tree.rename')}
                  <ContextMenuShortcut>F2</ContextMenuShortcut>
                </ContextMenuItem>
              )}
              <ContextMenuItem
                variant="destructive"
                onClick={() => queue(() => askDelete(menuTargets))}
              >
                <PaneIcon icon={Delete02Icon} size={16} />
                {t('tree.delete')}
                {shortcut(isMac ? 'Mod+Backspace' : 'Delete')}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      <AnchoredFileHoverPopover hover={hover} side="left" />
      {/* Suppress dnd-kit's built-in DOM feedback; global FileDragOverlay renders the physics pill. */}
      <DragOverlay dropAnimation={null}>{null}</DragOverlay>
      <DeletePrompt deleting={deleting} onAnswer={(confirmed) => void answerDelete(confirmed)} />
    </DragDropProvider>
  )
}

/** A folder's or file's row, which can be dragged, and dropped on into its folder. */
function TreeItem({
  row,
  tabIndex,
  open,
  ignored,
  loading,
  current,
  chosen,
  cut,
  drop,
  change,
  reviewCount,
  onClick,
  onDoubleClick,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  onFocus,
}: {
  row: Line
  tabIndex: number | undefined
  open: boolean
  /** Git ignores it, so it shows dimmed. */
  ignored: boolean
  /** An ignored folder being read for the first time. */
  loading: boolean
  current: boolean
  chosen: boolean
  cut: boolean
  drop: boolean
  change: ChangeStatus | undefined
  reviewCount: number
  onClick: (event: MouseEvent) => void
  onDoubleClick: (() => void) | undefined
  onPointerEnter?: (event: MouseEvent<HTMLButtonElement>) => void
  onPointerLeave?: () => void
  onPointerDown?: () => void
  onFocus: () => void
}) {
  const dragData = useMemo(() => ({ path: row.path }), [row.path])
  const dropFolder = row.folder ? row.path : folderOf(row.path)
  const dropData = useMemo(() => ({ folder: dropFolder }), [dropFolder])
  const { ref: dragRef } = useDraggable({ id: `file:${row.path}`, data: dragData })
  const { ref: targetRef } = useDroppable({ id: `into:${row.path}`, data: dropData })
  const setRefs = useCallback(
    (element: HTMLButtonElement | null) => {
      dragRef(element)
      targetRef(element)
    },
    [dragRef, targetRef],
  )
  return (
    <button
      ref={setRefs}
      type="button"
      tabIndex={tabIndex}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      onFocus={onFocus}
      role="treeitem"
      data-kettu-slot="file-tree-row"
      aria-level={row.depth + 1}
      aria-selected={chosen}
      aria-expanded={row.folder ? open : undefined}
      aria-current={current || undefined}
      data-path={row.path}
      data-chosen={chosen || undefined}
      data-cut={cut || undefined}
      data-drop={drop || undefined}
      data-ignored={ignored || undefined}
      aria-busy={loading || undefined}
      style={{ paddingLeft: 8 + row.depth * 14 }}
      className={row.folder ? 'kp-node kp-node--dir' : 'kp-node'}
    >
      <Chevron folder={row.folder} />
      <FileTypeIcon path={row.path} folder={row.folder} open={open} className="size-4" />
      <span className="kp-node__name">
        <TruncatedName text={nameOf(row.path)} />
      </span>
      {loading && <PaneSpinner />}
      {reviewCount > 0 && <span className="kp-node__reviews">{reviewCount}</span>}
      {change && <ChangeBadge status={change} />}
    </button>
  )
}

function Chevron({ folder }: { folder: boolean }) {
  return (
    <span className="kp-node__chev">
      {folder && <PaneIcon icon={ArrowRight01Icon} size={12} />}
    </span>
  )
}

/**
 * A row whose name is typed: a new file's or folder's, or a row's new name. Enter or leaving the
 * field takes the name, unless it cannot be used; Esc drops it.
 */
function NameRow({
  row,
  initial,
  label,
  problem,
  onFinish,
}: {
  row: Line
  initial: string
  label: string
  problem: (typed: string) => string | null
  onFinish: (typed: string | null) => Promise<string | null>
}) {
  const [value, setValue] = useState(initial)
  const [serverProblem, setServerProblem] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const valueRef = useRef(initial)
  const didInitialSelect = useRef(false)
  const mounted = useRef(true)
  const busy = useRef(false)
  const closed = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const shown = problem(value) ?? serverProblem
  const finish = (typed: string | null) => {
    if (closed.current || busy.current) return
    if (typed === null) {
      closed.current = true
      void onFinish(null)
      return
    }
    busy.current = true
    void onFinish(typed).then(
      (inlineError) => {
        busy.current = false
        if (!mounted.current) return
        if (inlineError) {
          if (valueRef.current === typed) setServerProblem(inlineError)
          inputRef.current?.focus()
        } else {
          closed.current = true
        }
      },
      () => {
        busy.current = false
        closed.current = true
      },
    )
  }
  return (
    <div
      className="kp-node kp-node--edit"
      data-path={row.path}
      style={{ paddingLeft: 8 + row.depth * 14 }}
    >
      <Chevron folder={row.folder} />
      <FileTypeIcon
        path={value || (row.folder ? 'folder' : 'file')}
        folder={row.folder}
        className="size-4"
      />
      <input
        ref={inputRef}
        className="kp-node__input"
        aria-label={label}
        aria-invalid={shown !== null || undefined}
        value={value}
        spellCheck={false}
        autoFocus
        onFocus={(event) => {
          if (didInitialSelect.current) return
          didInitialSelect.current = true
          // A file's name is chosen up to its extension, as a file manager does.
          const dot = row.folder ? -1 : initial.lastIndexOf('.')
          event.currentTarget.setSelectionRange(0, dot > 0 ? dot : initial.length)
        }}
        onChange={(event) => {
          const next = event.target.value
          valueRef.current = next
          setValue(next)
          if (serverProblem !== null) setServerProblem(null)
        }}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') {
            event.preventDefault()
            if (shown === null) finish(value)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            finish(null)
          }
        }}
        onBlur={() => finish(shown === null ? value : null)}
      />
      {shown && <Problem>{shown}</Problem>}
    </div>
  )
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <span role="alert" className="kp-node__problem">
      {children}
    </span>
  )
}
