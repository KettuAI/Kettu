import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { ChangedFile, GitStatus } from '@shared/git'
import { DiffPreview } from '@renderer/features/files/diff-preview'
import { useUiScale } from '@renderer/lib/ui-scale'
import { diffId, reloadOpenDiff, useFilesStore } from '@renderer/stores/files'
import { sameRepoPath } from '@renderer/stores/project-repos'
import type { DocTab } from '@renderer/stores/view'
import { conflictsFirst } from '../change-order'
import { repoFileInProject } from '../open-change-diff'
import { buildGitFileTree, flattenGitFileTree } from '../parts/file-tree-model'
import { GitSplitDivider } from '../parts/split-divider'
import { projectRelative } from '../sync'
import type { Loaded } from '../use-git-data'
import { ChangesPage } from './changes-page'
import type { ChangesViewPrefs } from './changes-view-prefs'
import { CommitBox, type CommitBoxHandle } from './commit-box'
import { committable, resolveChangesDisplay } from './commit-selection'
import { setMaximizedSplit, SPLIT_BOUNDS, type MaximizedGitPrefs } from './maximized-prefs'

const FOLD_LEFT_WIDTH = 560
const MIN_DIFF_WIDTH = 320

function focusChangesColumn(container: HTMLElement | null, col: 'files' | 'diff'): boolean {
  if (!container) return false
  const region = container.querySelector<HTMLElement>(`[data-git-col="${col}"]`)
  if (!region) return false
  const target =
    col === 'files'
      ? (region.querySelector<HTMLElement>('.kg-row[data-selected] .kg-row__main') ??
        region.querySelector<HTMLElement>('.kg-row__main'))
      : (region.querySelector<HTMLElement>('[data-diff-scroller], .ksd-viewport') ??
        region.querySelector<HTMLElement>('button, [tabindex]') ??
        region)
  target?.focus({ preventScroll: true })
  return !!target
}

export interface MaximizedChangesProps {
  panel: string
  panelProjectPath: string
  sessionId: string | null
  status: GitStatus
  changes: Loaded<ChangedFile[]>
  viewPrefs: ChangesViewPrefs
  maximizedPrefs: MaximizedGitPrefs
  sessionTouchedPaths: ReadonlySet<string>
  selectedFile: ChangedFile | null
  onSelectFile: (file: ChangedFile | null) => void
  commitBoxRef: RefObject<CommitBoxHandle | null>
  focusCommit: () => void
  onHandOff: (text: string) => void
}

/**
 * Maximized Changes view: left column holds the working-tree file list (without line counts) and
 * the docked commit box; right column shows the live side-by-side or unified diff of the selected
 * file, updating immediately as selection moves through the list.
 */
export function MaximizedChanges({
  panel,
  panelProjectPath,
  sessionId,
  status,
  changes,
  viewPrefs,
  maximizedPrefs,
  sessionTouchedPaths,
  selectedFile,
  onSelectFile,
  commitBoxRef,
  focusCommit,
  onHandOff,
}: MaximizedChangesProps) {
  const { t } = useTranslation('git')
  const scale = useUiScale()
  const rootRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(1120)

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = () => {
      const next = el.clientWidth
      if (next > 0) setWidth((prev) => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const display = resolveChangesDisplay(changes)
  const orderedFiles = useMemo(() => {
    const list = conflictsFirst(changes.data ?? [])
    if (viewPrefs.flat || list.some((file) => file.status === 'conflicted')) return list
    return flattenGitFileTree(buildGitFileTree(list))
  }, [changes.data, viewPrefs.flat])

  const activeFile = useMemo<ChangedFile | null>(() => {
    if (orderedFiles.length === 0) return null
    if (selectedFile) {
      const match =
        orderedFiles.find(
          (file) => file.path === selectedFile.path && file.status === selectedFile.status,
        ) ?? orderedFiles.find((file) => file.path === selectedFile.path)
      if (match) return match
    }
    return orderedFiles[0] ?? null
  }, [orderedFiles, selectedFile])

  const handleSelectFile = useCallback(
    (file: ChangedFile | null) => {
      if (file) onSelectFile(file)
    },
    [onSelectFile],
  )

  const logicalWidth = width / (scale > 0 ? scale : 1)
  const foldLeft = logicalWidth < FOLD_LEFT_WIDTH
  const maxLeftForViewport = Math.max(
    SPLIT_BOUNDS.changesLeft.min,
    Math.min(SPLIT_BOUNDS.changesLeft.max, Math.floor(logicalWidth - MIN_DIFF_WIDTH)),
  )
  const effectiveLeft = Math.min(maximizedPrefs.splits.changesLeft, maxLeftForViewport)

  useLayoutEffect(() => {
    rootRef.current?.style.setProperty('--kg-c-left', `${effectiveLeft * scale}px`)
  }, [effectiveLeft, scale])

  const liveResizeLeft = useCallback(
    (next: number) => {
      rootRef.current?.style.setProperty('--kg-c-left', `${next * scale}px`)
    },
    [scale],
  )
  const commitLeft = useCallback((next: number) => setMaximizedSplit('changesLeft', next), [])

  const files = changes.data
  const tickable = files ? committable(files).length : 0
  const hasConflicts =
    status.changes.conflicted > 0 || (files?.some((file) => file.status === 'conflicted') ?? false)

  const isSubRepo = !sameRepoPath(status.projectPath, panelProjectPath)
  const diffProject = isSubRepo ? panelProjectPath : status.projectPath
  const repoRoot = status.repo?.root ?? status.projectPath

  const diffTab = useMemo<Extract<DocTab, { kind: 'diff' }> | null>(() => {
    if (!activeFile) return null
    const projectFile =
      activeFile.status === 'deleted'
        ? null
        : isSubRepo
          ? repoFileInProject(repoRoot, diffProject, activeFile.path)
          : projectRelative(repoRoot, diffProject, activeFile.path)
    const repoPath = isSubRepo ? status.projectPath : undefined
    return {
      kind: 'diff',
      id: diffId({ path: activeFile.path, ref: null, repoPath }),
      path: activeFile.path,
      oldPath: activeFile.oldPath,
      ref: null,
      projectFile,
      preview: true,
      ...(repoPath ? { repoPath } : {}),
    }
  }, [activeFile, diffProject, isSubRepo, repoRoot, status.projectPath])

  const refreshTick = useFilesStore(
    (s) =>
      (s.refreshTick[status.projectPath] ?? 0) +
      (isSubRepo ? (s.refreshTick[diffProject] ?? 0) : 0),
  )
  const lastReloadSignalRef = useRef<string | null>(null)
  const diffTabRef = useRef(diffTab)
  useLayoutEffect(() => {
    diffTabRef.current = diffTab
  }, [diffTab])
  useEffect(() => {
    const tab = diffTabRef.current
    if (!tab) return
    const signal = `${diffProject}\0${tab.id}\0${status.head.oid ?? ''}\0${refreshTick}`
    if (lastReloadSignalRef.current === null) {
      lastReloadSignalRef.current = signal
      return
    }
    if (lastReloadSignalRef.current === signal) return
    const prevTabPrefix = lastReloadSignalRef.current.split('\0').slice(0, 2).join('\0')
    lastReloadSignalRef.current = signal
    // Only reload when the same open diff stays mounted across a commit, conflict, or disk refresh.
    if (prevTabPrefix === `${diffProject}\0${tab.id}`) {
      void reloadOpenDiff(diffProject, tab)
    }
  }, [diffProject, diffTab?.id, status.head.oid, refreshTick])

  const handleContainerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      const target = event.target instanceof Element ? event.target : null
      if (!target) return
      const inCommitBox = !!target.closest('[data-git-commit-box]')
      const colEl = target.closest<HTMLElement>('[data-git-col]')
      const col = colEl?.dataset.gitCol as 'files' | 'diff' | undefined
      if (!col) return

      if (col === 'files' && !inCommitBox && !event.shiftKey) {
        // Skip remaining tree rows and jump straight to CommitBox (or Diff when there is no box).
        if (commitBoxRef.current) {
          event.preventDefault()
          commitBoxRef.current.focus()
        } else {
          event.preventDefault()
          focusChangesColumn(rootRef.current, 'diff')
        }
        return
      }
      if (col === 'diff' && event.shiftKey) {
        event.preventDefault()
        focusChangesColumn(rootRef.current, 'files')
      }
    },
    [commitBoxRef],
  )

  if (display.kind === 'empty' || display.kind === 'loading' || display.kind === 'error') {
    return (
      <div
        ref={rootRef}
        data-git-maximized-changes=""
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-(--bg-app)"
      >
        <ChangesPage
          key={status.projectPath}
          panel={panel}
          panelProjectPath={panelProjectPath}
          sessionId={sessionId}
          status={status}
          changes={changes}
          flat={viewPrefs.flat}
          groupBySession={viewPrefs.groupBySession}
          sessionTouchedPaths={sessionTouchedPaths}
          focusCommit={focusCommit}
          showLineCounts={false}
          selectedFilePath={activeFile?.path ?? null}
          onSelectFile={handleSelectFile}
          onPreviewFile={handleSelectFile}
          onHandOff={onHandOff}
        />
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      data-git-maximized-changes=""
      style={{ '--kg-c-left': `${effectiveLeft * scale}px` } as CSSProperties}
      onKeyDown={handleContainerKeyDown}
      className="flex min-h-0 flex-1 overflow-hidden"
    >
      {!foldLeft && (
        <>
          <div
            data-git-col="files"
            className="kg-max-changes-left flex min-h-0 shrink-0 flex-col overflow-hidden"
          >
            <ChangesPage
              key={status.projectPath}
              panel={panel}
              panelProjectPath={panelProjectPath}
              sessionId={sessionId}
              status={status}
              changes={changes}
              flat={viewPrefs.flat}
              groupBySession={viewPrefs.groupBySession}
              sessionTouchedPaths={sessionTouchedPaths}
              focusCommit={focusCommit}
              showLineCounts={false}
              selectedFilePath={activeFile?.path ?? null}
              onSelectFile={handleSelectFile}
              onPreviewFile={handleSelectFile}
              onHandOff={onHandOff}
            />
            {!hasConflicts && tickable > 0 && (
              <CommitBox
                key={`commit:${status.projectPath}`}
                ref={commitBoxRef}
                status={status}
                files={files}
                changesError={changes.error}
                panel={panel}
              />
            )}
          </div>
          <GitSplitDivider
            orientation="vertical"
            edge="prev"
            size={effectiveLeft}
            min={SPLIT_BOUNDS.changesLeft.min}
            max={maxLeftForViewport}
            defaultSize={SPLIT_BOUNDS.changesLeft.defaultSize}
            scale={scale}
            onLiveResize={liveResizeLeft}
            onCommit={commitLeft}
            aria-label={t('pane.maximized.resizeFiles')}
          />
        </>
      )}

      <div
        data-git-col="diff"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-(--bg-app)"
      >
        {diffTab ? (
          <DiffPreview
            key={`${diffProject}\0${diffTab.repoPath ?? ''}\0${diffTab.path}`}
            projectPath={diffProject}
            panel={panel}
            tab={diffTab}
            onNavigateFile={handleSelectFile}
          />
        ) : (
          <div className="grid flex-1 place-items-center px-6 py-10 text-center">
            <span className="text-small text-tertiary">{t('pane.changes.emptyTitle')}</span>
          </div>
        )}
      </div>
    </div>
  )
}
