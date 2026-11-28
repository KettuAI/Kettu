import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  ArrowRight01Icon,
  CodeIcon,
  FileAddIcon,
  FileUploadIcon,
  Folder01Icon,
  FolderAddIcon,
  MinusSignSquareIcon,
  MoreHorizontalIcon,
  Search01Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { FileSearch } from '@shared/files'
import type { ChangeStatus } from '@shared/git'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { LineCounts } from '@renderer/features/git/rows'
import { chooseFiles } from '@renderer/features/session/composer/attachments'
import { MENTION_LIMIT } from '@renderer/features/session/composer/mentions'
import {
  PaneBody,
  PaneContext,
  PaneEmpty,
  PaneIcon,
  PaneSpinner,
  PanelButton,
} from '@renderer/features/shell/panel-button'
import { errorMessage, host } from '@renderer/lib/host'
import { formatShortcut, isMod, isWeb } from '@renderer/lib/platform'
import {
  diffId,
  openDiff,
  openFile,
  setHideIgnored,
  useFilesStore,
  watchFiles,
} from '@renderer/stores/files'
import { useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { ChangeBadge } from './change-badge'
import { useFileChanges, type FileChanges, type ProjectChange } from './changes'
import { columnOf, saveColumn } from './column'
import { isLocalProject } from './operations'
import { FileTree, type TreeEdit } from './file-tree'
import {
  mergeFileSearchResults,
  rankMultiRootPaths,
  resolveWorkspaceRoots,
  type MergedFileSearch,
  type MultiRootPathMatch,
  type WorkspaceRoot,
} from './multi-root'
import { MultiRootFileTree } from './multi-root-tree'
import { openInEditor } from './open-in-editor'
import { FileTypeIcon } from './file-type-icon'
import { folderOf, nameOf, rankPaths, type PathMatch } from './paths'
import { uploadInto, useUploadDrop, type Incoming } from './upload'
import { ReplacePrompt } from './upload-prompt'
import { VirtualRows } from './virtual-rows'

const SEARCH_DELAY_MS = 250
// A single click in a list opens the preview tab, which the next single click replaces, right
// after the Files tab; a double click opens a tab that stays.
const PREVIEW = { preview: true, fromPanel: true }
const KEPT = { fromPanel: true }
// A change's row: its name, its folder under it.
const CHANGE_ROW = 40

interface FilesPanelProps {
  projectPath: string
  /** The side panel it shows in, whose row the files it opens become tabs of. */
  panel: string
}

/**
 * What the Files tab shows in the side panel: the changes or the project's files, each of which
 * opens in a tab of its own. Its context bar switches between Changes and All files, or holds the
 * filter while one is typed.
 */
export default function FilesPanel(props: FilesPanelProps) {
  // Each side panel has its own column, so another session's pane starts from its own.
  return <FilesPane key={`${props.panel}\0${props.projectPath}`} {...props} />
}

function FilesPane({ projectPath, panel }: FilesPanelProps) {
  const { t } = useTranslation(['files', 'common'])
  const columnKey = `${panel}\0${projectPath}`
  const projects = useProjectsStore((s) => s.projects)
  const roots = useMemo(() => resolveWorkspaceRoots(projectPath, projects), [projectPath, projects])
  const multiRoot = roots.length > 1
  const rootPathsKey = roots.map((r) => r.path).join('\0')
  // The file the panel showed last, which the lists mark.
  const openPath = useViewStore((s) => fileOfKey(s.sideDoc[panel]))
  const isRepo = useGitStore((s) => !!s.status[projectPath]?.repo)
  // Editors open folders on this computer only.
  const local = isLocalProject(projectPath)
  const [query, setQuery] = useState(() => columnOf(columnKey).query)
  const [searching, setSearching] = useState(() => columnOf(columnKey).searching)
  const changes = useFileChanges(projectPath)
  const changed = changes.list?.length ?? 0
  // The changes first when there are any as the pane opens; after that the column stays where it
  // is, and new changes only count on its Changes tab. A folder without git has only its files.
  const [chosenMode, setMode] = useState(() => columnOf(columnKey).mode)
  const opening = changed > 0 ? 'changes' : 'all'
  if (chosenMode === null && isRepo && (changes.list !== null || changes.error !== null)) {
    setMode(opening)
  }
  const mode = !isRepo || searching ? 'all' : (chosenMode ?? opening)
  // A name typed in the tree for a new file or folder or a rename, and Collapse all's count.
  const [edit, setEdit] = useState<TreeEdit | null>(null)
  const [collapsed, setCollapsed] = useState(0)
  const hideIgnored = useFilesStore((s) => s.hideIgnored)
  // A folder with no files yet, as a new scratch session's, has nothing to list or open, so the
  // pane says so once, in its middle, instead of in each half, until a file is being made.
  const primaryBare = useFilesStore((s) => {
    const files = s.byProject[projectPath]
    if (!files || files.error) return false
    const { paths, folders, ignored, ignoredFolders } = files
    return paths.length + folders.length + ignored.length + ignoredFolders.length === 0
  })
  const bare = !multiRoot && primaryBare && edit === null
  const listed = useFilesStore((s) => !!s.byProject[projectPath] && !s.byProject[projectPath].error)
  // New file and New folder go into the project's folder, in the tree, shown for them.
  const startNew = (type: 'file' | 'folder') => {
    stopSearching()
    setMode('all')
    setEdit({ kind: 'new', folder: '', type })
  }
  // Chosen files go into the tree's chosen folder, or the project's when the tree is not shown.
  const uploadRef = useRef<((incoming: Incoming[]) => void) | null>(null)
  const uploadChosen = (files: File[]) => {
    const incoming = files.map((file) => ({ file, folder: false }))
    if (incoming.length === 0) return
    if (uploadRef.current) return uploadRef.current(incoming)
    stopSearching()
    setMode('all')
    void uploadInto(projectPath, panel, '', incoming)
  }
  // An empty folder shows no tree, so a drop anywhere on it goes into the project's folder.
  const emptyDrop = useUploadDrop(
    () => '',
    (folder, incoming) => void uploadInto(projectPath, panel, folder, incoming),
  )

  // The list follows the files while the pane shows; multi-folder projects watch every root.
  useEffect(() => {
    const paths = rootPathsKey ? rootPathsKey.split('\0') : [projectPath]
    const stops = paths.map((path) => watchFiles(path))
    return () => {
      for (const stop of stops) stop()
    }
  }, [projectPath, rootPathsKey])

  useEffect(() => {
    saveColumn(columnKey, { mode: chosenMode, query, searching })
  }, [columnKey, chosenMode, query, searching])

  const stopSearching = (): void => {
    setQuery('')
    setSearching(false)
  }

  const treeList =
    mode === 'changes' ? (
      <ChangesList projectPath={projectPath} panel={panel} changes={changes} />
    ) : (
      <Browser
        projectPath={projectPath}
        roots={roots}
        panel={panel}
        columnKey={columnKey}
        query={query}
        openPath={openPath}
        changes={changes.byPath}
        local={local}
        edit={edit}
        onEdit={setEdit}
        collapsed={collapsed}
        uploadRef={uploadRef}
      />
    )

  return (
    <PaneBody
      data-files-panel={projectPath}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'p') {
          event.preventDefault()
          setSearching(true)
        }
      }}
    >
      <PaneContext
        tools={
          <>
            {listed && (mode === 'all' || bare) && (
              <>
                {!multiRoot && (
                  <>
                    <PanelButton label={t('tree.newFile')} onClick={() => startNew('file')}>
                      <PaneIcon icon={FileAddIcon} />
                    </PanelButton>
                    <PanelButton label={t('tree.newFolder')} onClick={() => startNew('folder')}>
                      <PaneIcon icon={FolderAddIcon} />
                    </PanelButton>
                  </>
                )}
                {!bare && !searching && (
                  <PanelButton
                    label={t('tree.collapseAll')}
                    onClick={() => setCollapsed((count) => count + 1)}
                  >
                    <PaneIcon icon={MinusSignSquareIcon} />
                  </PanelButton>
                )}
              </>
            )}
            {(!bare || local || (isWeb && listed)) && (
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <DropdownMenuTrigger
                        render={
                          <button
                            type="button"
                            aria-label={t('panel.more')}
                            className="kp-tool app-region-no-drag"
                          />
                        }
                      />
                    }
                  >
                    <PaneIcon icon={MoreHorizontalIcon} />
                  </TooltipTrigger>
                  <TooltipContent>{t('panel.more')}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end" className="w-56">
                  {/* The browser's picker opens while the click lasts. */}
                  {isWeb && listed && (
                    <DropdownMenuItem
                      onClick={() => void chooseFiles().then((files) => uploadChosen(files))}
                    >
                      <PaneIcon icon={FileUploadIcon} size={16} />
                      {t('upload.choose')}
                    </DropdownMenuItem>
                  )}
                  {!bare && (
                    <DropdownMenuItem
                      onClick={() => (searching ? stopSearching() : setSearching(true))}
                    >
                      <PaneIcon icon={Search01Icon} size={16} />
                      {t('panel.findFile')}
                      <DropdownMenuShortcut>{formatShortcut('Mod+P')}</DropdownMenuShortcut>
                    </DropdownMenuItem>
                  )}
                  {local && (
                    <DropdownMenuItem
                      onClick={() =>
                        void openInEditor(projectPath).catch((failure: unknown) =>
                          toast(errorMessage(failure)),
                        )
                      }
                    >
                      <PaneIcon icon={CodeIcon} size={16} />
                      {t('panel.openInEditor')}
                    </DropdownMenuItem>
                  )}
                  {isRepo && mode === 'all' && !bare && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuCheckboxItem
                        checked={!hideIgnored}
                        onCheckedChange={(shown) => setHideIgnored(!shown)}
                      >
                        <PaneIcon icon={ViewIcon} size={16} />
                        {t('panel.showIgnored')}
                      </DropdownMenuCheckboxItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        }
      >
        {searching ? (
          <label className="kp-find">
            <PaneIcon icon={Search01Icon} size={14} />
            <input
              value={query}
              autoFocus
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => event.key === 'Escape' && stopSearching()}
              onBlur={() => query === '' && setSearching(false)}
              placeholder={t('panel.filterPlaceholder')}
              aria-label={t('panel.filterLabel')}
              spellCheck={false}
            />
            <kbd>esc</kbd>
          </label>
        ) : isRepo ? (
          <SegmentedControl
            aria-label={t('panel.show')}
            variant="tray"
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              {
                value: 'changes',
                label: t('panel.changes'),
                ...(changed > 0 && { count: changed }),
              },
              { value: 'all', label: t('panel.allFiles') },
            ]}
          />
        ) : (
          <span className="kp-ctx__place">
            <b>{t('panel.title')}</b>
          </span>
        )}
      </PaneContext>
      <div className="kp-body">
        {bare ? (
          <div
            className="kp-tree flex-1"
            data-drop={emptyDrop.over !== null || undefined}
            {...emptyDrop.handlers}
          >
            <PaneEmpty
              icon={<PaneIcon icon={Folder01Icon} size={20} />}
              title={t('panel.emptyTitle')}
              text={t('panel.emptyDescription')}
            />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">{treeList}</div>
        )}
        {mode === 'changes' && !bare && (
          <ChangesFoot projectPath={projectPath} panel={panel} changes={changes} />
        )}
      </div>
      <ReplacePrompt panel={panel} />
    </PaneBody>
  )
}

/** The file a tab's key names, when it is a file's. */
const fileOfKey = (key: string | undefined): string | undefined =>
  key?.startsWith('file:') ? key.slice('file:'.length) : undefined

/** The listed change the panel's tab shows or showed last: its diff, or the file itself. */
function useShownChange(panel: string, list: ProjectChange[] | null): ProjectChange | undefined {
  const key = useViewStore((s) => s.sideDoc[panel])
  return list?.find(
    (change) =>
      key === `diff:${diffId({ path: change.file.path, ref: null })}` ||
      key === `file:${change.path}`,
  )
}

/** Opens the working tree's change to a listed file in a diff tab. */
function showChange(projectPath: string, change: ProjectChange, kept: boolean): void {
  openDiff(
    projectPath,
    {
      path: change.file.path,
      oldPath: change.file.oldPath,
      ref: null,
      projectFile: change.file.status === 'deleted' ? null : change.path,
    },
    kept ? KEPT : PREVIEW,
  )
}

/** The uncommitted changes, one row each: the file's name with its folder under it. */
function ChangesList({
  projectPath,
  panel,
  changes,
}: {
  projectPath: string
  panel: string
  changes: FileChanges
}) {
  const { t } = useTranslation('files')
  const list = changes.list
  const shown = useShownChange(panel, list)

  if (!list) {
    return changes.error ? <Message tone="error">{changes.error}</Message> : <LoadingRows />
  }
  if (list.length === 0) {
    return <PaneEmpty title={t('changes.emptyTitle')} text={t('changes.emptyDescription')} />
  }
  return (
    <VirtualRows count={list.length} rowHeight={CHANGE_ROW} className="kp-tree" roving>
      {(i, tabIndex) => {
        const change = list[i]!
        return (
          <ChangeRow
            key={change.path}
            change={change}
            selected={change === shown}
            tabIndex={tabIndex}
            onOpen={() => showChange(projectPath, change, false)}
            onKeep={() => showChange(projectPath, change, true)}
          />
        )
      }}
    </VirtualRows>
  )
}

function ChangeRow({
  change,
  selected,
  tabIndex,
  onOpen,
  onKeep,
}: {
  change: ProjectChange
  selected: boolean
  tabIndex: number | undefined
  onOpen: () => void
  onKeep: () => void
}) {
  const folder = folderOf(change.path)
  return (
    <button
      type="button"
      tabIndex={tabIndex}
      className="kp-node kp-node--change"
      aria-current={selected || undefined}
      title={change.file.oldPath ? `${change.file.oldPath} → ${change.path}` : change.path}
      onClick={onOpen}
      onDoubleClick={onKeep}
    >
      <FileTypeIcon path={change.path} className="size-4" />
      <span className="kp-node__name">
        <span>{nameOf(change.path)}</span>
        {folder && <small>{folder}</small>}
      </span>
      <ChangeBadge status={change.file.status} />
    </button>
  )
}

/** Under the changes: how many and how large, with Discard for the shown one and Commit… */
function ChangesFoot({
  projectPath,
  panel,
  changes,
}: {
  projectPath: string
  panel: string
  changes: FileChanges
}) {
  const { t } = useTranslation('files')
  const selected = useShownChange(panel, changes.list)
  const totals = useGitStore((s) => s.status[projectPath]?.changes ?? null)
  const blocked = useGitStore(
    (s) =>
      !!s.status[projectPath]?.operation || (s.status[projectPath]?.changes.conflicted ?? 0) > 0,
  )
  const list = changes.list
  if (!list || list.length === 0) return null
  return (
    <div className="kp-files__foot">
      <span className="inline-flex items-center gap-1.5 tabular">
        {t('changes.files', { count: list.length })}
        {totals && (
          <>
            <span aria-hidden>·</span>
            <LineCounts insertions={totals.insertions} deletions={totals.deletions} />
          </>
        )}
      </span>
      <span className="kp-files__acts">
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex" />}>
            <button
              type="button"
              className="kp-btn kp-btn--sm"
              disabled={!selected || selected.file.status === 'conflicted' || blocked}
              onClick={() =>
                selected &&
                openGitDialog(projectPath, { kind: 'discard', paths: [selected.file.path] })
              }
            >
              {t('changes.discard')}
            </button>
          </TooltipTrigger>
          <TooltipContent>
            {selected
              ? t('changes.discardFile', { name: nameOf(selected.path) })
              : t('changes.discardPick')}
          </TooltipContent>
        </Tooltip>
        <button
          type="button"
          className="kp-btn kp-btn--sm kp-btn--solid"
          disabled={blocked}
          onClick={() =>
            openGitPane(projectPath, {
              tab: 'changes',
              commit: { only: list.map((c) => c.file.path), andPush: false },
            })
          }
        >
          {t('changes.commit')}
        </button>
      </span>
    </div>
  )
}

/** The tree, the filter's matches or the search's lines, by what is typed. */
function Browser({
  projectPath,
  roots,
  panel,
  columnKey,
  query,
  openPath,
  changes,
  local,
  edit,
  onEdit,
  collapsed,
  uploadRef,
}: {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  panel: string
  columnKey: string
  query: string
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
  local: boolean
  edit: TreeEdit | null
  onEdit: (edit: TreeEdit | null) => void
  collapsed: number
  uploadRef: RefObject<((incoming: Incoming[]) => void) | null>
}) {
  const multiRoot = roots.length > 1
  const files = useFilesStore((s) => s.byProject[projectPath])
  if (!multiRoot) {
    if (!files) return <LoadingRows />
    if (files.error && files.paths.length === 0) {
      return <Message tone="error">{files.error}</Message>
    }
  }
  if (query.startsWith('?')) {
    return <SearchResults projectPath={projectPath} roots={roots} query={query.slice(1).trim()} />
  }
  if (query.trim()) {
    if (multiRoot) {
      return (
        <MultiRootFilteredList
          projectPath={projectPath}
          roots={roots}
          query={query}
          openPath={openPath}
          changes={changes}
        />
      )
    }
    return (
      <FilteredList
        projectPath={projectPath}
        paths={files!.paths}
        query={query}
        openPath={openPath}
        changes={changes}
      />
    )
  }
  if (multiRoot) {
    return (
      <MultiRootFileTree
        projectPath={projectPath}
        roots={roots}
        panel={panel}
        columnKey={columnKey}
        openPath={openPath}
        changes={changes}
        local={local}
        collapsed={collapsed}
      />
    )
  }
  return (
    <FileTree
      projectPath={projectPath}
      panel={panel}
      columnKey={columnKey}
      files={files!}
      openPath={openPath}
      changes={changes}
      local={local}
      edit={edit}
      onEdit={onEdit}
      collapsed={collapsed}
      uploadRef={uploadRef}
    />
  )
}

function MultiRootFilteredList({
  projectPath,
  roots,
  query,
  openPath,
  changes,
}: {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  query: string
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
}) {
  const { t } = useTranslation('files')
  const byProject = useFilesStore((s) => s.byProject)
  const typed = useDeferredValue(query)
  const { matches, total } = useMemo(
    () =>
      rankMultiRootPaths(
        typed,
        roots.map((root) => ({ root, paths: byProject[root.path]?.paths ?? [] })),
        MENTION_LIMIT,
      ),
    [typed, roots, byProject],
  )
  const anyLoaded = roots.some((root) => byProject[root.path] !== undefined)
  if (!anyLoaded) return <LoadingRows />
  if (total === 0) return <Message>{t('browser.noMatch', { query: typed.trim() })}</Message>
  const more = total - matches.length
  return (
    <div className="kp-tree">
      <VirtualRows count={matches.length} className="flex-1" roving>
        {(i, tabIndex) => {
          const match = matches[i]!
          const isCurrentRoot = match.root.path === projectPath
          const tabId = isCurrentRoot ? match.path : `${match.root.path}\0${match.path}`
          return (
            <FileRow
              key={`${match.root.path}\0${match.path}`}
              projectPath={projectPath}
              root={match.root}
              match={match}
              selected={tabId === openPath}
              change={isCurrentRoot ? changes.get(match.path) : undefined}
              tabIndex={tabIndex}
            />
          )
        }}
      </VirtualRows>
      {more > 0 && <p className="kp-tree__more">{t('browser.moreMatches', { count: more })}</p>}
    </div>
  )
}

function FilteredList({
  projectPath,
  paths,
  query,
  openPath,
  changes,
}: {
  projectPath: string
  paths: string[]
  query: string
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
}) {
  const { t } = useTranslation('files')
  // As in the composer's mentions: the best few by the same matcher, trailing the typing on a
  // long list rather than holding it up.
  const typed = useDeferredValue(query)
  const { matches, total } = useMemo(() => rankPaths(typed, paths, MENTION_LIMIT), [typed, paths])
  if (total === 0) return <Message>{t('browser.noMatch', { query: typed.trim() })}</Message>
  const more = total - matches.length
  return (
    <div className="kp-tree">
      <VirtualRows count={matches.length} className="flex-1" roving>
        {(i, tabIndex) => (
          <FileRow
            key={matches[i]!.path}
            projectPath={projectPath}
            match={matches[i]!}
            selected={matches[i]!.path === openPath}
            change={changes.get(matches[i]!.path)}
            tabIndex={tabIndex}
          />
        )}
      </VirtualRows>
      {more > 0 && <p className="kp-tree__more">{t('browser.moreMatches', { count: more })}</p>}
    </div>
  )
}

/** A file in a list: its name with the matched characters marked, then its folder. */
function FileRow({
  projectPath,
  root,
  match,
  selected,
  change,
  tabIndex,
}: {
  projectPath: string
  /** Set in multi-folder projects to tag the row's owning folder and open against that root. */
  root?: WorkspaceRoot
  match: PathMatch | MultiRootPathMatch
  selected: boolean
  change: ChangeStatus | undefined
  tabIndex: number | undefined
}) {
  const { path, positions } = match
  const nameStart = path.lastIndexOf('/') + 1
  const marked = new Set(positions)
  const folder = folderOf(path)
  const targetRoot = root?.path
  const title = root ? `${root.label}/${path}` : path
  return (
    <Row
      selected={selected}
      title={title}
      tabIndex={tabIndex}
      onClick={() =>
        openFile(projectPath, path, null, { ...PREVIEW, ...(targetRoot && { root: targetRoot }) })
      }
      onDoubleClick={() =>
        openFile(projectPath, path, null, { ...KEPT, ...(targetRoot && { root: targetRoot }) })
      }
    >
      <FileTypeIcon path={path} className="size-4" />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="max-w-full shrink-0 truncate text-primary">
          {[...path.slice(nameStart)].map((char, i) =>
            marked.has(nameStart + i) ? <mark key={i}>{char}</mark> : char,
          )}
        </span>
        {/* The folder gives way first, so a narrow tree still shows the name. */}
        {folder && <span className="min-w-0 truncate text-caption text-disabled">{folder}</span>}
      </span>
      {root && <span className="shrink-0 pl-2 text-caption text-disabled">{root.label}</span>}
      {change && <ChangeBadge status={change} />}
    </Row>
  )
}

type SearchState =
  | { status: 'idle' }
  | { status: 'searching'; query: string }
  | { status: 'done'; query: string; result: MergedFileSearch; partialError?: boolean }
  | { status: 'failed'; query: string; error: string }

function SearchResults({
  projectPath,
  roots,
  query,
}: {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  query: string
}) {
  const { t } = useTranslation('files')
  const [state, setState] = useState<SearchState>({ status: 'idle' })
  const multiRoot = roots.length > 1
  const rootsKey = roots.map((r) => r.path).join('\0')

  useEffect(() => {
    if (!query) return
    let current = true
    const timer = setTimeout(() => {
      setState({ status: 'searching', query })
      if (!multiRoot) {
        const primary = roots[0]!
        host('files.search', { projectPath, query })
          .then((result) => {
            if (!current) return
            setState({
              status: 'done',
              query,
              result: mergeFileSearchResults([{ root: primary, result }]),
            })
          })
          .catch((error: unknown) => {
            if (current) setState({ status: 'failed', query, error: errorMessage(error) })
          })
        return
      }
      Promise.allSettled(
        roots.map(async (root) => ({
          root,
          result: await host('files.search', { projectPath: root.path, query }),
        })),
      ).then((settled) => {
        if (!current) return
        const succeeded: { root: WorkspaceRoot; result: FileSearch }[] = []
        let firstError: unknown = null
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') succeeded.push(outcome.value)
          else firstError ??= outcome.reason
        }
        if (succeeded.length === 0) {
          setState({ status: 'failed', query, error: errorMessage(firstError) })
          return
        }
        setState({
          status: 'done',
          query,
          result: mergeFileSearchResults(succeeded),
          partialError: firstError !== null,
        })
      })
    }, SEARCH_DELAY_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath, rootsKey, query])

  const rows = useMemo(() => {
    if (state.status !== 'done') return []
    const out: (
      | { kind: 'file'; root: WorkspaceRoot; path: string }
      | { kind: 'line'; root: WorkspaceRoot; path: string; line: number; text: string }
    )[] = []
    let last = ''
    for (const match of state.result.matches) {
      const fileKey = `${match.root.path}\0${match.path}`
      if (fileKey !== last) out.push({ kind: 'file', root: match.root, path: match.path })
      last = fileKey
      out.push({ kind: 'line', ...match })
    }
    return out
  }, [state])

  if (!query) return <Message>{t('browser.searchHint')}</Message>
  if (state.status === 'failed') return <Message tone="error">{state.error}</Message>
  if (state.status !== 'done' || state.query !== query) {
    return (
      <Message>
        <PaneSpinner />
        {t('browser.searching')}
      </Message>
    )
  }
  if (rows.length === 0) return <Message>{t('browser.noLine', { query })}</Message>
  return (
    <div className="kp-tree">
      <VirtualRows count={rows.length} className="flex-1">
        {(i) => {
          const row = rows[i]!
          if (row.kind === 'file') {
            const title = multiRoot ? `${row.root.label}/${row.path}` : row.path
            return (
              <div key={`f:${row.root.path}\0${row.path}`} title={title} className="kp-node__group">
                <FileTypeIcon path={row.path} className="size-4" />
                <span className="min-w-0 flex-1 truncate">{row.path}</span>
                {multiRoot && (
                  <span className="shrink-0 pl-2 text-caption font-normal text-disabled">
                    {row.root.label}
                  </span>
                )}
              </div>
            )
          }
          return (
            <Row
              key={`l:${row.root.path}\0${row.path}:${row.line}`}
              title={row.text}
              onClick={() =>
                openFile(projectPath, row.path, row.line, { ...PREVIEW, root: row.root.path })
              }
              onDoubleClick={() =>
                openFile(projectPath, row.path, row.line, { ...KEPT, root: row.root.path })
              }
            >
              <span className="kp-node__line">{row.line}</span>
              <span className="kp-mono truncate text-caption text-secondary">
                <Highlight text={row.text.trim()} query={query} />
              </span>
            </Row>
          )
        }}
      </VirtualRows>
      {state.result.truncated && (
        <p className="kp-tree__more">
          {t('browser.truncated', { count: state.result.matches.length })}
        </p>
      )}
      {state.partialError && <p className="kp-tree__more">{t('browser.partialSearchError')}</p>}
    </div>
  )
}

function Highlight({ text, query }: { text: string; query: string }) {
  const at = text.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-xs bg-mark text-primary">{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  )
}

function Row({
  depth = 0,
  folder = false,
  selected = false,
  title,
  tabIndex,
  treeItem = false,
  onClick,
  onDoubleClick,
  children,
  ...aria
}: {
  depth?: number
  /** A folder's row leads with its chevron; a file's keeps the chevron's room. */
  folder?: boolean
  selected?: boolean
  title: string
  /** Its list's Tab stop, or -1 for the other rows of a list that is one. */
  tabIndex?: number
  /** A row of the tree, which names its level. */
  treeItem?: boolean
  onClick: () => void
  onDoubleClick?: () => void
  children: ReactNode
  'aria-expanded'?: boolean
}) {
  return (
    <button
      type="button"
      title={title}
      tabIndex={tabIndex}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      {...aria}
      {...(treeItem && { role: 'treeitem', 'aria-level': depth + 1, 'aria-selected': selected })}
      style={{ paddingLeft: 8 + depth * 14 }}
      aria-current={selected || undefined}
      className={folder ? 'kp-node kp-node--dir' : 'kp-node'}
    >
      <span className="kp-node__chev">
        {folder && <PaneIcon icon={ArrowRight01Icon} size={12} />}
      </span>
      {children}
    </button>
  )
}

function Message({ tone, children }: { tone?: 'error'; children: ReactNode }) {
  return (
    <p className="kp-tree__note" data-tone={tone}>
      {children}
    </p>
  )
}

function LoadingRows() {
  return (
    <div className="flex flex-col gap-2.5 px-2 py-3">
      {[60, 45, 70, 50, 35].map((w) => (
        <Skeleton key={w} className="h-3" style={{ width: `${w}%` }} />
      ))}
    </div>
  )
}
