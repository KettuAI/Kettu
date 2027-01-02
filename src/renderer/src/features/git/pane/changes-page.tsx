import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArchiveArrowDownIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  File01Icon,
  FolderOpenIcon,
  GitCompareIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { changeEntryKey, type ChangedFile, type GitStatus } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { EncodingSubmenu } from '@renderer/features/files/encoding-menu'
import {
  copyFilePathText,
  hostFilePath,
  isLocalProject,
  showFileInManager,
} from '@renderer/features/files/operations'
import { FilesDiff } from '@renderer/features/files/files-diff'
import { Glyph } from '@renderer/features/shell/glyph'
import { fileManagerName } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { diffId, openFile, refreshFiles } from '@renderer/stores/files'
import {
  EMPTY_BOX,
  generateCommitMessage,
  loadAmendMessage,
  openGitDialog,
  setCommitAction,
  setLeftOut,
  takeCommitAsk,
  updateCommitBox,
  useGitStore,
} from '@renderer/stores/git'
import { clearPartialForFiles, usePartialSelections } from '@renderer/stores/git-partial-selection'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { useViewStore } from '@renderer/stores/view'
import { conflictsFirst } from '../change-order'
import { handOffText } from '../hand-off'
import { openChangeDiff, repoFileInProject } from '../open-change-diff'
import { GitButton, GitIconButton } from '../parts/button'
import {
  GitFileTree,
  type CheckState,
  type GitFileTreeSection,
  type GitFileTreeSelection,
} from '../parts/file-tree'
import { folderCheckState } from '../parts/file-tree-model'
import { EMPTY_LIST_SELECTION, type ListSelectionState } from '../parts/list-selection'
import { ErrorRow } from '../rows'
import { projectRelative } from '../sync'
import { type Loaded, peekFileDiff, useFileDiff } from '../use-git-data'
import {
  committable,
  leftOutExcept,
  leftOutFiles,
  resolveChangesDisplay,
  toggled,
  toggledMany,
} from './commit-selection'
import { prepareInlineDiff, pruneExpandedPaths, toggleExpandedPath } from './inline-diff-model'
import { useInlineFileDiff } from './use-inline-file-diff'
import { isFileTouchedBySession } from './session-changes'

const NO_PATHS: readonly string[] = []
const EMPTY_OPEN: ReadonlySet<string> = new Set()

// Opening a pinned diff or file from a row keeps a dedicated tab right after the Git tab.
const KEPT = { fromPanel: true }

/** The working tree's changed files, shown as a folder tree (default), flat list, or by session. */
export function ChangesPage({
  panel,
  panelProjectPath,
  sessionId,
  status,
  changes,
  flat,
  groupBySession,
  sessionTouchedPaths,
  focusCommit,
  showLineCounts = true,
  selectedFilePath,
  revealFile,
  onSelectFile,
  onPreviewFile,
  onHandOff,
}: {
  /** The side panel the pane shows in, whose row the diffs open in. */
  panel: string
  /** Owning panel project folder when `status.projectPath` is a nested or added repository. */
  panelProjectPath?: string
  sessionId: string | null
  status: GitStatus
  changes: Loaded<ChangedFile[]>
  flat: boolean
  groupBySession: boolean
  sessionTouchedPaths: ReadonlySet<string>
  /** Focuses the commit message input when an opener asks for the commit box. */
  focusCommit: () => void
  /** Hides per-file +/- line counts when a live diff pane sits beside the list. */
  showLineCounts?: boolean
  /** Controlled selected file path when paired with an embedded diff pane. */
  selectedFilePath?: string | null
  /** Explicit choice, distinct from the maximized view's default first file. */
  revealFile?: ChangedFile | null
  /** Reports the most recently picked file so the header's compare button or embedded diff opens it. */
  onSelectFile?: (file: ChangedFile | null) => void
  /** Overrides single-click preview opening (used by maximized split Changes view). */
  onPreviewFile?: (file: ChangedFile) => void
  /** Puts a sentence in the session's composer. */
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation(['git', 'files'])
  const { projectPath } = status
  const ownerFolder = panelProjectPath ?? projectPath
  const isSubRepo = !sameRepoPath(projectPath, ownerFolder)
  const repoRoot = status.repo?.root ?? projectPath
  const { data, error } = changes
  const leftOut = useGitStore((s) => s.leftOut[projectPath] ?? NO_PATHS)
  const partialMap = usePartialSelections(projectPath)
  const ask = useGitStore((s) => s.commitAsk[projectPath])
  const running = useGitStore((s) => s.running[projectPath] ?? null)
  // The change the panel's diff tab shows or showed last, whose row is marked.
  const shown = useViewStore((s) => s.sideDoc[panel])
  const blocked = !!status.operation || status.changes.conflicted > 0
  const [expandedState, setExpandedState] = useState<{
    projectPath: string
    paths: ReadonlySet<string>
  }>(() => ({ projectPath, paths: EMPTY_OPEN }))
  const autoTickRef = useRef<{ key: string; enabled: boolean }>({ key: '', enabled: false })

  // An opener, such as the changes card or branch popover, picks the files, prepares the chosen
  // action (drafting a message or loading HEAD's message for amend), and focuses the box.
  useEffect(() => {
    if (!data || error !== null || !ask) return
    const taken = takeCommitAsk(projectPath)
    if (!taken) return
    const nextLeftOut = leftOutExcept(data, taken.only)
    setLeftOut(projectPath, nextLeftOut)
    if (taken.only !== null) {
      const excluded = leftOutFiles(data, nextLeftOut)
      clearPartialForFiles(
        projectPath,
        data.filter((file) => excluded.has(file)).map((file) => file.path),
      )
    }
    setCommitAction(projectPath, taken.action)
    autoTickRef.current = { key: `${sessionId ?? ''}\0${projectPath}`, enabled: groupBySession }
    if (taken.action === 'amend') {
      if (status.head.oid) {
        void loadAmendMessage(projectPath, status.head.oid, { force: true, quiet: true })
      }
    } else {
      const currentBox = useGitStore.getState().box[projectPath] ?? EMPTY_BOX
      if (currentBox.amendHead !== null && !currentBox.edited) {
        updateCommitBox(projectPath, { message: '', amendHead: null, problem: null })
      }
      const afterClear = useGitStore.getState().box[projectPath] ?? EMPTY_BOX
      const excluded = leftOutFiles(data, nextLeftOut)
      const tickedPaths = [
        ...new Set(
          committable(data)
            .filter((file) => !excluded.has(file))
            .map((file) => file.path),
        ),
      ]
      if (tickedPaths.length > 0 && (!afterClear.edited || afterClear.message.trim() === '')) {
        void generateCommitMessage(projectPath, tickedPaths, {
          quiet: true,
          onConflict: () => refreshFiles(projectPath),
        })
      }
    }
    requestAnimationFrame(() => focusCommit())
  }, [data, error, ask, projectPath, sessionId, groupBySession, status.head.oid, focusCommit])

  const files = useMemo(() => conflictsFirst(data ?? []), [data])
  const filesRef = useRef(files)
  useLayoutEffect(() => {
    filesRef.current = files
  }, [files])

  const leftOutSet = useMemo(() => leftOutFiles(files, leftOut), [files, leftOut])
  const duplicatePaths = useMemo<ReadonlySet<string>>(() => {
    const seen = new Set<string>()
    const dupes = new Set<string>()
    for (const file of files) {
      if (seen.has(file.path)) dupes.add(file.path)
      else seen.add(file.path)
    }
    return dupes
  }, [files])
  const conflicted = useMemo(() => files.filter((file) => file.status === 'conflicted'), [files])
  const clean = useMemo(() => committable(files), [files])
  const hasConflicts = conflicted.length > 0 || status.changes.conflicted > 0

  const { thisSessionFiles, otherFiles } = useMemo(() => {
    if (!groupBySession) return { thisSessionFiles: [] as ChangedFile[], otherFiles: clean }
    const mine: ChangedFile[] = []
    const rest: ChangedFile[] = []
    for (const file of clean) {
      if (isFileTouchedBySession(file, sessionTouchedPaths, repoRoot)) mine.push(file)
      else rest.push(file)
    }
    return { thisSessionFiles: mine, otherFiles: rest }
  }, [groupBySession, clean, sessionTouchedPaths, repoRoot])

  // When "Group by session" is enabled, initially tick only this session's files (unless an explicit
  // commitAsk is pending or this session touched nothing). Re-runs if the user toggles grouping on.
  useEffect(() => {
    if (!groupBySession) {
      autoTickRef.current = { key: '', enabled: false }
      return
    }
    if (!data || error !== null || ask || hasConflicts) return
    if (thisSessionFiles.length === 0 || otherFiles.length === 0) return
    const scopeKey = `${sessionId ?? ''}\0${projectPath}`
    const justToggledOn = !autoTickRef.current.enabled
    const newScope = autoTickRef.current.key !== scopeKey
    if (!justToggledOn && !newScope) return
    autoTickRef.current = { key: scopeKey, enabled: true }
    const currentLeftOut = useGitStore.getState().leftOut[projectPath] ?? NO_PATHS
    if (justToggledOn || currentLeftOut.length === 0) {
      const nextLeftOut = leftOutExcept(
        files,
        thisSessionFiles.map((file) => file.path),
      )
      setLeftOut(projectPath, nextLeftOut)
      clearPartialForFiles(
        projectPath,
        otherFiles.map((file) => file.path),
      )
    }
  }, [
    groupBySession,
    data,
    error,
    ask,
    hasConflicts,
    thisSessionFiles,
    otherFiles,
    sessionId,
    projectPath,
    files,
  ])

  const expandedPaths = useMemo(() => {
    const current = expandedState.projectPath === projectPath ? expandedState.paths : EMPTY_OPEN
    return pruneExpandedPaths(current, files)
  }, [expandedState, projectPath, files])

  const diffPrefix = useMemo(
    () => `diff:${diffId({ path: '', ref: null, ...(isSubRepo && { repoPath: projectPath }) })}`,
    [isSubRepo, projectPath],
  )
  const shownPath =
    selectedFilePath !== undefined
      ? selectedFilePath
      : shown && shown.startsWith(diffPrefix)
        ? shown.slice(diffPrefix.length)
        : null
  const rowPanelProjectPath = isSubRepo ? ownerFolder : undefined
  // Multi-selection state for rows; resets when an external diff tab / F7 stepper navigates to
  // a different file.
  const [selectionHolder, setSelectionHolder] = useState<{
    projectPath: string
    state: ListSelectionState
    prevShown: string | null
    expectedShown: string | null
  }>(() => ({
    projectPath,
    state: EMPTY_LIST_SELECTION,
    prevShown: shownPath,
    expectedShown: shownPath,
  }))
  const selectionMatchesShown =
    selectionHolder.projectPath === projectPath &&
    (selectedFilePath !== undefined
      ? shownPath === selectionHolder.expectedShown
      : shownPath === selectionHolder.prevShown || shownPath === selectionHolder.expectedShown)
  const treeSelectionState = selectionMatchesShown ? selectionHolder.state : EMPTY_LIST_SELECTION

  const handleSelectionStateChange = useCallback(
    (next: ListSelectionState, activeFile: ChangedFile | null) => {
      // Only the narrow pane clears its preview on a single folder selection.
      const clearsPreview = !onPreviewFile && !activeFile && next.selected.size <= 1
      const expectedShown =
        selectedFilePath !== undefined
          ? (activeFile?.path ?? (clearsPreview ? null : shownPath))
          : next.selected.size === 1 && activeFile
            ? activeFile.path
            : shownPath
      setSelectionHolder({
        projectPath,
        state: next,
        prevShown: shownPath,
        expectedShown,
      })
      if (activeFile || next.selected.size <= 1) {
        onSelectFile?.(activeFile)
      }
    },
    [projectPath, selectedFilePath, shownPath, onSelectFile, onPreviewFile],
  )

  const handleTick = useCallback(
    (file: ChangedFile, on: boolean) => {
      clearPartialForFiles(projectPath, [file.path])
      const current = useGitStore.getState().leftOut[projectPath] ?? NO_PATHS
      setLeftOut(projectPath, toggled(filesRef.current, current, file, on))
    },
    [projectPath],
  )

  const handleTickFolder = useCallback(
    (folderFiles: readonly ChangedFile[], on: boolean) => {
      clearPartialForFiles(
        projectPath,
        folderFiles.map((file) => file.path),
      )
      const current = useGitStore.getState().leftOut[projectPath] ?? NO_PATHS
      setLeftOut(projectPath, toggledMany(filesRef.current, current, folderFiles, on))
    },
    [projectPath],
  )

  const handleToggleInline = useCallback(
    (file: ChangedFile) => {
      const key = changeEntryKey(file)
      setExpandedState((prev) => {
        const base =
          prev.projectPath === projectPath
            ? pruneExpandedPaths(prev.paths, filesRef.current)
            : EMPTY_OPEN
        return { projectPath, paths: toggleExpandedPath(base, key) }
      })
    },
    [projectPath],
  )

  const handleOpenFile = useCallback(
    (file: ChangedFile, options: { preview: boolean }) => {
      if (options.preview && onPreviewFile) {
        onPreviewFile(file)
        return
      }
      openChangeDiff(status, file, null, {
        ...KEPT,
        preview: options.preview,
        ...(rowPanelProjectPath ? { panelProjectPath: rowPanelProjectPath } : {}),
      })
    },
    [onPreviewFile, status, rowPanelProjectPath],
  )

  const display = resolveChangesDisplay(changes)
  const discardBlocked = blocked || (display.kind === 'list' && display.listActionsPaused)

  const discardFile = useCallback(
    (file: ChangedFile) => {
      openGitDialog(status.projectPath, {
        kind: 'discard',
        entries: [{ path: file.path, status: file.status }],
        ...(duplicatePaths.has(file.path) ? {} : { paths: [file.path] }),
      })
    },
    [status.projectPath, duplicatePaths],
  )

  const discardMany = useCallback(
    (selectedFiles: readonly ChangedFile[]) => {
      const cleanSelected = committable(selectedFiles)
      if (cleanSelected.length === 0) return
      const entries = cleanSelected.map((file) => ({ path: file.path, status: file.status }))
      const hasAmbiguous = cleanSelected.some((file) => duplicatePaths.has(file.path))
      openGitDialog(status.projectPath, {
        kind: 'discard',
        entries,
        ...(hasAmbiguous ? {} : { paths: cleanSelected.map((file) => file.path) }),
      })
    },
    [status.projectPath, duplicatePaths],
  )

  const stashMany = useCallback(
    (selectedFiles: readonly ChangedFile[]) => {
      const cleanSelected = committable(selectedFiles)
      if (cleanSelected.length === 0) return
      const pathSet = new Set<string>()
      for (const file of cleanSelected) {
        pathSet.add(file.path)
        if (file.oldPath) pathSet.add(file.oldPath)
      }
      openGitDialog(status.projectPath, {
        kind: 'saveStash',
        files,
        changesError: changes.error,
        paths: [...pathSet],
        selectedFiles: cleanSelected,
      })
    },
    [status.projectPath, files, changes.error],
  )

  const projectFileOf = useCallback(
    (file: ChangedFile): string | null => {
      if (file.status === 'deleted') return null
      return rowPanelProjectPath
        ? repoFileInProject(repoRoot, rowPanelProjectPath, file.path)
        : projectRelative(repoRoot, status.projectPath, file.path)
    },
    [repoRoot, rowPanelProjectPath, status.projectPath],
  )

  const openProjectFile = useCallback(
    (file: ChangedFile) => {
      const rel = projectFileOf(file)
      if (rel !== null) openFile(ownerFolder, rel, null, KEPT)
    },
    [projectFileOf, ownerFolder],
  )

  const selection = useMemo<GitFileTreeSelection | undefined>(() => {
    if (hasConflicts) return undefined
    return {
      stateOf: (file): CheckState =>
        leftOutSet.has(file) ? 'off' : partialMap[file.path] ? 'mixed' : 'on',
      onToggleFile: handleTick,
      onToggleFolder: handleTickFolder,
    }
  }, [hasConflicts, leftOutSet, partialMap, handleTick, handleTickFolder])

  const sections = useMemo<readonly GitFileTreeSection[]>(() => {
    if (conflicted.length > 0) {
      const list: GitFileTreeSection[] = [
        {
          id: 'conflicts',
          title: t('pane.changes.conflicts'),
          count: conflicted.length,
          headerAction: (
            <GitButton
              primary
              inRow
              label={t('next.action.handOffConflicts')}
              onClick={() => {
                const text = handOffText('handOffConflicts', status, null, files, t)
                if (text) onHandOff(text)
              }}
            />
          ),
          files: conflicted,
          mode: 'flat',
          selectable: false,
          showCounts: false,
        },
      ]
      if (clean.length > 0) {
        list.push({
          id: 'other-conflict',
          title: t('pane.changes.otherChanges'),
          files: clean,
          mode: 'flat',
          selectable: false,
          showCounts: showLineCounts,
        })
      }
      return list
    }

    if (groupBySession) {
      const viewMode = flat ? 'flat' : 'tree'
      const list: GitFileTreeSection[] = []
      if (thisSessionFiles.length > 0) {
        list.push({
          id: 'session',
          title: t('pane.changes.thisSession'),
          files: thisSessionFiles,
          mode: viewMode,
          selectable: true,
          showCounts: showLineCounts,
        })
      }
      if (otherFiles.length > 0) {
        list.push({
          id: 'other',
          title: t('pane.changes.otherChanges'),
          files: otherFiles,
          mode: viewMode,
          selectable: true,
          showCounts: showLineCounts,
        })
      }
      return list
    }

    return [
      {
        id: 'changes',
        files: clean,
        mode: flat ? 'flat' : 'tree',
        selectable: !hasConflicts,
        showCounts: showLineCounts,
      },
    ]
  }, [
    conflicted,
    clean,
    groupBySession,
    flat,
    thisSessionFiles,
    otherFiles,
    hasConflicts,
    showLineCounts,
    status,
    files,
    onHandOff,
    t,
  ])

  const renderFileActions = useCallback(
    (file: ChangedFile) => {
      const isConflicted = file.status === 'conflicted'
      return (
        <>
          {!isConflicted && (
            <GitIconButton
              inRow
              icon={Delete02Icon}
              label={t('pane.changes.discardFile')}
              disabled={discardBlocked}
              reason={t('pane.changes.discardBlocked')}
              onClick={() => discardFile(file)}
            />
          )}
          <GitIconButton
            inRow
            icon={GitCompareIcon}
            label={t('pane.changes.openDiff')}
            onClick={() => handleOpenFile(file, { preview: false })}
          />
        </>
      )
    },
    [t, discardBlocked, discardFile, handleOpenFile],
  )

  const renderFileContextMenu = useCallback(
    (file: ChangedFile) => {
      const isConflicted = file.status === 'conflicted'
      const entryKey = changeEntryKey(file)
      const expanded = expandedPaths.has(entryKey)
      const inProject = projectFileOf(file)
      const localRevealable = isLocalProject(repoRoot) && file.status !== 'deleted'
      const fullHostPath = hostFilePath(repoRoot, file.path)
      const encoding = peekFileDiff(status.projectPath, file)?.encoding
      return (
        <>
          <DropdownMenuItem onClick={() => handleOpenFile(file, { preview: false })}>
            <Glyph icon={GitCompareIcon} size={14} />
            <span className="min-w-0 flex-1 truncate">{t('pane.changes.openDiff')}</span>
            <DropdownMenuShortcut>↩</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => handleToggleInline(file)}>
            <Glyph icon={ArrowRight01Icon} size={14} className={cn(expanded && 'rotate-90')} />
            {t(expanded ? 'pane.changes.collapseInline' : 'pane.changes.expandInline')}
          </DropdownMenuItem>
          {inProject !== null && (
            <DropdownMenuItem onClick={() => openProjectFile(file)}>
              <Glyph icon={File01Icon} size={14} />
              {t('pane.changes.openInFiles')}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => copyFilePathText(fullHostPath)}>
            <Glyph icon={Copy01Icon} size={14} />
            {t('files:tree.copyPath')}
          </DropdownMenuItem>
          {localRevealable && (
            <DropdownMenuItem
              onClick={() =>
                showFileInManager(fullHostPath, {
                  projectPath: repoRoot,
                  relativePath: file.path,
                })
              }
            >
              <Glyph icon={FolderOpenIcon} size={14} />
              {t('files:preview.showIn', { name: fileManagerName() })}
            </DropdownMenuItem>
          )}
          {encoding && (
            <EncodingSubmenu
              target={{ projectPath: status.projectPath, path: file.path, repository: true }}
              shown={encoding}
            />
          )}
          {!isConflicted && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={discardBlocked}
                onClick={() => discardFile(file)}
              >
                <Glyph icon={Delete02Icon} size={14} />
                {t('pane.changes.discardFileEllipsis')}
              </DropdownMenuItem>
            </>
          )}
        </>
      )
    },
    [
      expandedPaths,
      projectFileOf,
      repoRoot,
      status.projectPath,
      handleOpenFile,
      handleToggleInline,
      openProjectFile,
      discardBlocked,
      discardFile,
      t,
    ],
  )

  const renderMultiContextMenu = useCallback(
    (selectedFiles: readonly ChangedFile[]) => {
      const count = selectedFiles.length
      const cleanSelected = committable(selectedFiles)
      const tickable = !hasConflicts ? cleanSelected : []
      const allTicked =
        tickable.length > 0 &&
        folderCheckState(tickable, (file) => (leftOutSet.has(file) ? 'off' : 'on')) === 'on'
      const canStash =
        !blocked && status.head.oid !== null && cleanSelected.length > 0 && running === null
      const canDiscard = !discardBlocked && cleanSelected.length > 0
      const allPaths = selectedFiles.map((file) => hostFilePath(repoRoot, file.path)).join('\n')

      return (
        <>
          {tickable.length > 0 && (
            <DropdownMenuItem onClick={() => handleTickFolder(tickable, !allTicked)}>
              <Glyph icon={allTicked ? Cancel01Icon : Tick02Icon} size={14} />
              {t(allTicked ? 'pane.changes.untickMany' : 'pane.changes.tickMany', {
                count: tickable.length,
              })}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => copyFilePathText(allPaths)}>
            <Glyph icon={Copy01Icon} size={14} />
            {t('pane.changes.copyPaths', { count })}
          </DropdownMenuItem>
          {cleanSelected.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!canStash} onClick={() => stashMany(cleanSelected)}>
                <Glyph icon={ArchiveArrowDownIcon} size={14} />
                {t('pane.changes.stashManyEllipsis', { count: cleanSelected.length })}
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                disabled={!canDiscard}
                onClick={() => discardMany(cleanSelected)}
              >
                <Glyph icon={Delete02Icon} size={14} />
                {t('pane.changes.discardManyEllipsis', { count: cleanSelected.length })}
              </DropdownMenuItem>
            </>
          )}
        </>
      )
    },
    [
      hasConflicts,
      leftOutSet,
      blocked,
      status.head.oid,
      running,
      discardBlocked,
      repoRoot,
      handleTickFolder,
      stashMany,
      discardMany,
      t,
    ],
  )

  const renderInlineDiff = useCallback(
    (file: ChangedFile, panelId: string) => {
      const name = file.path.slice(file.path.lastIndexOf('/') + 1)
      const inProject = projectFileOf(file)
      return (
        <InlineDiff
          id={panelId}
          name={name}
          status={status}
          file={file}
          onOpenTab={() => handleOpenFile(file, { preview: false })}
          onOpenFile={inProject !== null ? () => openProjectFile(file) : undefined}
        />
      )
    },
    [projectFileOf, status, handleOpenFile, openProjectFile],
  )

  if (display.kind === 'loading') {
    return <Loading />
  }
  if (display.kind === 'error') {
    return (
      <div className="px-2.5 pt-2">
        <ErrorRow message={display.error} />
      </div>
    )
  }
  if (display.kind === 'empty') {
    return (
      <div className="grid flex-1 place-items-center px-6 py-10 text-center">
        <p className="text-ui font-medium text-secondary">{t('pane.changes.emptyTitle')}</p>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {display.error !== null && (
        <div className="shrink-0 px-2.5 pt-1.5">
          <ErrorRow message={display.error} />
        </div>
      )}
      <GitFileTree
        sections={sections}
        selection={selection}
        multiSelect
        selectionState={treeSelectionState}
        onSelectionStateChange={handleSelectionStateChange}
        selectedFilePath={shownPath}
        revealFile={revealFile}
        showLineCounts={showLineCounts}
        onOpenFile={handleOpenFile}
        onToggleInline={handleToggleInline}
        expandedInlineKeys={expandedPaths}
        renderInlineDiff={renderInlineDiff}
        renderFileActions={onPreviewFile ? undefined : renderFileActions}
        fileActionSlots={onPreviewFile ? 0 : 2}
        renderFileContextMenu={renderFileContextMenu}
        renderMultiContextMenu={renderMultiContextMenu}
        resetKey={projectPath}
        aria-label={t('pane.tab.changes')}
      />
    </div>
  )
}

function Loading() {
  return (
    <div className="flex flex-col px-3.5 pt-1" aria-busy="true">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="flex h-(--git-row-height) items-center gap-2">
          <Skeleton className="size-4" />
          <Skeleton className="h-3 flex-1" style={{ maxWidth: `${72 - i * 9}%` }} />
        </div>
      ))}
    </div>
  )
}

function findVerticalScrollAncestor(el: HTMLElement): HTMLElement | null {
  let parent = el.parentElement
  while (parent) {
    if (parent.hasAttribute('data-tree-scroll')) return parent
    const { overflowY } = getComputedStyle(parent)
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      parent.scrollHeight > parent.clientHeight
    ) {
      return parent
    }
    parent = parent.parentElement
  }
  return null
}

function wheelDeltaPx(event: WheelEvent, pageHeight: number): number {
  if (event.deltaMode === 1) return event.deltaY * 16
  if (event.deltaMode === 2) return event.deltaY * pageHeight
  return event.deltaY
}

/** Lazily loaded, height-capped scrollable inline diff preview shown directly below a file row. */
function InlineDiff({
  id,
  name,
  status,
  file,
  onOpenTab,
  onOpenFile,
}: {
  id: string
  name: string
  status: GitStatus
  file: ChangedFile
  onOpenTab: () => void
  onOpenFile?: () => void
}) {
  const { t } = useTranslation('git')
  const { data, error, retry } = useFileDiff(status.projectPath, file, true)
  const view = useMemo(() => prepareInlineDiff(file, data, error), [file, data, error])
  const fileDiff = useInlineFileDiff(file, view, data?.newText === null)

  // Hand vertical wheel scrolling off to the outer file tree once the inline diff hits its top
  // or bottom bound (or fits without scrolling), so users can scroll to neighboring files without
  // collapsing the diff or lifting a continuous trackpad gesture.
  const attachInlineDiffWheel = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    const onWheel = (event: WheelEvent): void => {
      if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
      const innerMax = Math.max(0, el.scrollHeight - el.clientHeight)
      const canScrollInner =
        innerMax > 1 &&
        ((event.deltaY < 0 && el.scrollTop > 0.5) ||
          (event.deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1))
      if (canScrollInner) return
      const outer = findVerticalScrollAncestor(el)
      if (!outer) return
      const outerMax = Math.max(0, outer.scrollHeight - outer.clientHeight)
      const canScrollOuter =
        outerMax > 0 &&
        ((event.deltaY < 0 && outer.scrollTop > 0) ||
          (event.deltaY > 0 && outer.scrollTop < outerMax - 0.5))
      if (!canScrollOuter) return
      event.preventDefault()
      const deltaPx = wheelDeltaPx(event, outer.clientHeight)
      outer.scrollTop = Math.max(0, Math.min(outerMax, outer.scrollTop + deltaPx))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  let body
  if (view.kind === 'loading') {
    body = (
      <div className="flex flex-col gap-1.5 px-3 py-3" aria-busy="true">
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-3 w-3/4" />
      </div>
    )
  } else if (view.kind === 'error') {
    body = (
      <div className="flex flex-col gap-2 px-3 py-2.5">
        <ErrorRow message={view.error} />
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="outline" size="xs" onClick={retry}>
            {t('pane.changes.retry')}
          </Button>
          <Button variant="quiet" size="xs" onClick={onOpenTab}>
            {t('pane.changes.openFullDiff')}
          </Button>
        </div>
      </div>
    )
  } else if (view.kind !== 'diff' || !fileDiff) {
    const message =
      view.kind === 'binary'
        ? t('pane.changes.binary')
        : view.kind === 'too-large'
          ? view.reason === 'diff-too-large'
            ? view.canOpenFullDiff
              ? t('pane.changes.tooLarge')
              : t('pane.changes.tooLargeDiff')
            : view.reason === 'long-lines'
              ? view.canOpenFullDiff
                ? t('pane.changes.tooLargeLongLinesInline')
                : t('pane.changes.tooLargeLongLines')
              : t('pane.changes.tooLargeFile')
          : view.kind === 'renamed-only'
            ? t('pane.changes.renamedOnly', { oldPath: view.oldPath })
            : view.kind === 'empty-added'
              ? t('pane.changes.emptyAdded')
              : view.kind === 'empty-deleted'
                ? t('pane.changes.emptyDeleted')
                : t('pane.changes.same')
    const showOpenFile = view.kind === 'too-large' && !view.canOpenFullDiff
    body = (
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
        <p className="min-w-0 text-small text-tertiary [overflow-wrap:anywhere]">{message}</p>
        {showOpenFile ? (
          onOpenFile && (
            <Button variant="quiet" size="xs" onClick={onOpenFile} className="shrink-0">
              {t('pane.changes.openInFiles')}
            </Button>
          )
        ) : (
          <Button variant="quiet" size="xs" onClick={onOpenTab} className="shrink-0">
            {t('pane.changes.openFullDiff')}
          </Button>
        )}
      </div>
    )
  } else {
    body = (
      <>
        {file.oldPath && file.oldPath !== file.path && (
          <div
            className="truncate border-b border-subtle bg-subtle/60 px-3 py-1 font-mono text-code-sm text-tertiary"
            title={`${file.oldPath} → ${file.path}`}
          >
            {file.oldPath} → {file.path}
          </div>
        )}
        {error && (
          <div className="flex items-center justify-between gap-2 border-b border-subtle bg-danger/8 px-3 py-1">
            <span className="min-w-0 truncate text-small text-danger" title={error}>
              {error.split('\n')[0]}
            </span>
            <Button variant="quiet" size="xs" onClick={retry} className="shrink-0">
              {t('pane.changes.retry')}
            </Button>
          </div>
        )}
        <div
          ref={attachInlineDiffWheel}
          data-inline-diff-scroll=""
          className="max-h-88 overflow-auto"
        >
          <FilesDiff
            fileDiff={fileDiff}
            diffStyle="unified"
            selectable={false}
            twoNumbers={false}
            className="kg-preview-diff"
          />
        </div>
        {(view.partial || view.truncated) && (
          <div className="flex items-center justify-between gap-2 border-t border-subtle bg-subtle/60 px-3 py-1.5 text-small text-tertiary">
            <span className="min-w-0 truncate">
              {view.partial
                ? view.truncated && view.totalLines !== null
                  ? t('pane.changes.partialPatchTruncated', {
                      shown: view.shownLines,
                      total: view.totalLines,
                    })
                  : t('pane.changes.partialPatch')
                : view.totalLines !== null
                  ? t('pane.changes.truncated', {
                      shown: view.shownLines,
                      total: view.totalLines,
                    })
                  : t('pane.changes.truncatedGeneric')}
            </span>
            <Button variant="quiet" size="xs" onClick={onOpenTab} className="shrink-0">
              {view.partial ? t('pane.changes.openInTab') : t('pane.changes.openFullDiff')}
            </Button>
          </div>
        )}
      </>
    )
  }

  return (
    <div
      id={id}
      role="region"
      aria-label={t('pane.changes.inlineDiffRegion', { name })}
      data-inline-diff={file.path}
      className="-mx-1.5 overflow-hidden border-y border-(--git-line)"
    >
      {body}
    </div>
  )
}
