import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Copy01Icon, File01Icon, FolderOpenIcon, GitCompareIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BranchGraphCommit, ChangedFile, CommitDetails, GitStatus } from '@shared/git'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import {
  copyFilePathText,
  hostFilePath,
  isLocalProject,
  showFileInManager,
} from '@renderer/features/files/operations'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { openFile } from '@renderer/stores/files'
import { openChangeDiff, repoFileInProject } from '../open-change-diff'
import { GitButton } from '../parts/button'
import { GitContextMenu } from '../parts/context-menu'
import { focusListRowIfFree, pointAnchor, type PointAnchor } from '../parts/context-menu-anchor'
import { LineCounts } from '../parts/counts'
import { GitFileLabel, GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'
import { ErrorRow } from '../rows'
import { useIsShownDiff } from '../shown-diff'
import { projectRelative } from '../sync'
import { loadCommit } from '../use-git-data'
import { CommitAuthors } from './commit-authors'
import { commitsPeople } from './commit-authors-model'

const KEPT = { fromPanel: true }
const MAX_AGGREGATED_COMMITS = 50
const LOAD_CONCURRENCY = 4
const LOAD_DEBOUNCE_MS = 80

export interface AggregatedCommitFile extends ChangedFile {
  /** Commit OID used as the right side (`ref`) when previewing or opening this file's diff. */
  refOid: string
  /** Optional base commit OID when multiple selected commits touched this file. */
  baseRef: string | null
}

function aggregateCommitFiles(detailsList: readonly CommitDetails[]): AggregatedCommitFile[] {
  // Walk oldest to newest so net status reflects the cumulative sequence of edits.
  const ordered = [...detailsList].reverse()
  const byPath = new Map<
    string,
    {
      file: ChangedFile
      first: CommitDetails
      last: CommitDetails
      touches: number
    }
  >()

  for (const detail of ordered) {
    for (const file of detail.files) {
      const existing = byPath.get(file.path)
      if (!existing) {
        byPath.set(file.path, {
          file: { ...file },
          first: detail,
          last: detail,
          touches: 1,
        })
        continue
      }
      existing.touches += 1
      existing.last = detail
      existing.file.insertions =
        existing.file.insertions === null || file.insertions === null
          ? null
          : existing.file.insertions + file.insertions
      existing.file.deletions =
        existing.file.deletions === null || file.deletions === null
          ? null
          : existing.file.deletions + file.deletions
      if (file.status === 'deleted') {
        existing.file.status = 'deleted'
      } else if (existing.file.status === 'deleted') {
        existing.file.status = 'modified'
      } else if (existing.file.status !== 'added') {
        existing.file.status = file.status
      }
    }
  }

  return [...byPath.values()]
    .map(({ file, first, last, touches }) => ({
      ...file,
      refOid: last.oid,
      baseRef: touches > 1 ? (first.parents?.[0] ?? null) : null,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

interface MultiCommitLoadState {
  key: string
  files: AggregatedCommitFile[] | null
  error: string | null
  truncated: boolean
}

const EMPTY_STATE: MultiCommitLoadState = {
  key: '',
  files: null,
  error: null,
  truncated: false,
}

function useSelectedCommitsFiles(
  projectPath: string,
  commits: readonly BranchGraphCommit[],
): {
  files: AggregatedCommitFile[] | null
  loading: boolean
  error: string | null
  truncated: boolean
  retry: () => void
} {
  const capped = useMemo(() => commits.slice(0, MAX_AGGREGATED_COMMITS), [commits])
  const truncated = commits.length > MAX_AGGREGATED_COMMITS
  const key = useMemo(
    () => `${projectPath}\0${capped.map((commit) => commit.oid).join(',')}`,
    [capped, projectPath],
  )
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<MultiCommitLoadState>(EMPTY_STATE)
  const retry = useCallback(() => setAttempt((n) => n + 1), [])

  useEffect(() => {
    if (capped.length === 0) return
    let live = true
    const timer = setTimeout(() => {
      const oids = capped.map((commit) => commit.oid)
      const results = new Array<CommitDetails>(oids.length)
      let cursor = 0

      const worker = async (): Promise<void> => {
        while (live && cursor < oids.length) {
          const index = cursor++
          results[index] = await loadCommit(projectPath, oids[index]!)
        }
      }

      const workers = Array.from({ length: Math.min(LOAD_CONCURRENCY, oids.length) }, () =>
        worker(),
      )
      void Promise.all(workers).then(
        () => {
          if (!live) return
          setState({
            key,
            files: aggregateCommitFiles(results),
            error: null,
            truncated,
          })
        },
        (error: unknown) => {
          if (!live) return
          setState({
            key,
            files: null,
            error: errorMessage(error),
            truncated,
          })
        },
      )
    }, LOAD_DEBOUNCE_MS)

    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [attempt, capped, key, projectPath, truncated])

  const matched = state.key === key ? state : EMPTY_STATE
  return {
    files: matched.files,
    loading: matched.files === null && matched.error === null,
    error: matched.error,
    truncated,
    retry,
  }
}

export interface HistoryMultiCommitDetailsProps {
  projectPath: string
  panelProjectPath?: string
  status: GitStatus | undefined
  /** Selected commits in topological/graph order (newest first). */
  commits: readonly BranchGraphCommit[]
  /** `'panel'` fits inside maximized `HistoryDetailsPanel`; `'dock'` docks at the bottom of narrow History. */
  variant?: 'panel' | 'dock'
  selectedFilePath?: string | null
  onSelectFile?: (file: AggregatedCommitFile) => void
  onFilesLoaded?: (files: readonly AggregatedCommitFile[] | null) => void
  className?: string
}

/**
 * Details view when several commits are selected in History: shows how many commits are selected,
 * every author/co-author who contributed to them, and every file they touch.
 */
export const HistoryMultiCommitDetails = memo(function HistoryMultiCommitDetails({
  projectPath,
  panelProjectPath,
  status,
  commits,
  variant = 'panel',
  selectedFilePath = null,
  onSelectFile,
  onFilesLoaded,
  className,
}: HistoryMultiCommitDetailsProps) {
  const { t } = useTranslation(['git', 'files'])
  const { files, loading, error, truncated, retry } = useSelectedCommitsFiles(projectPath, commits)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [fileMenu, setFileMenu] = useState<{
    file: AggregatedCommitFile
    anchor: PointAnchor
  } | null>(null)
  const [fileMenuOpen, setFileMenuOpen] = useState(false)
  const repoRoot = status?.repo?.root ?? projectPath
  const ownerFolder = panelProjectPath ?? projectPath

  useEffect(() => {
    onFilesLoaded?.(files)
  }, [files, onFilesLoaded])

  const setRoot = useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el
    const detach = gitRowsGlide(el)
    return () => {
      rootRef.current = null
      detach?.()
    }
  }, [])

  const people = useMemo(() => commitsPeople(commits), [commits])
  const isGitHubRepo = Boolean(
    status?.remote?.github || (status?.push?.kind === 'remote' && status.push.github),
  )
  const newest = commits[0]
  const oldest = commits[commits.length - 1]
  const rangeLabel =
    oldest && newest && oldest.oid !== newest.oid
      ? `${oldest.shortOid} … ${newest.shortOid}`
      : (newest?.shortOid ?? '')

  const handleOpenFile = useCallback(
    (file: AggregatedCommitFile, options?: { preview?: boolean }) => {
      if (onSelectFile && options?.preview !== false) {
        onSelectFile(file)
        return
      }
      if (!status?.repo) return
      openChangeDiff(status, file, file.refOid, {
        ...KEPT,
        preview: options?.preview ?? true,
        ...(file.baseRef ? { baseRef: file.baseRef } : {}),
        ...(panelProjectPath ? { panelProjectPath } : {}),
      })
    },
    [onSelectFile, panelProjectPath, status],
  )

  const projectFileOf = useCallback(
    (file: ChangedFile): string | null => {
      if (file.status === 'deleted') return null
      return panelProjectPath
        ? repoFileInProject(repoRoot, panelProjectPath, file.path)
        : projectRelative(repoRoot, projectPath, file.path)
    },
    [panelProjectPath, projectPath, repoRoot],
  )

  const handleFileContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>, file: AggregatedCommitFile) => {
      event.preventDefault()
      event.stopPropagation()
      setFileMenu({ file, anchor: pointAnchor(event.clientX, event.clientY) })
      setFileMenuOpen(true)
    },
    [],
  )

  return (
    <div
      ref={setRoot}
      data-history-multi-details={commits.length}
      data-menu-open={fileMenuOpen ? '' : undefined}
      onKeyDown={moveInGitList}
      className={cn(
        'kg-list flex min-w-0 flex-col select-text',
        variant === 'dock' && 'min-h-0 overflow-y-auto overscroll-contain',
        className,
      )}
    >
      <div className={cn(variant === 'dock' ? 'px-3 py-2' : 'px-3.5 py-3')}>
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1 truncate text-control leading-snug font-semibold text-primary tabular">
            {t('pane.history.multi.selectedCount', { count: commits.length })}
          </div>
          {rangeLabel && (
            <span className="shrink-0 font-mono text-code-sm text-tertiary tabular">
              {rangeLabel}
            </span>
          )}
        </div>
        {people.length > 0 && (
          <div className="mt-1.5 flex h-6 min-w-0 items-center gap-2 text-small text-tertiary">
            <CommitAuthors
              people={people}
              size={20}
              mode="details"
              projectPath={projectPath}
              isGitHubRepo={isGitHubRepo}
              ringSurface="bar"
              focusable
              className="min-w-0 flex-1"
            />
            {files !== null && (
              <span className="shrink-0 text-caption whitespace-nowrap text-tertiary tabular">
                {t('pane.history.multi.filesCount', { count: files.length })}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="border-t border-(--git-line) px-1.5 py-1">
        {loading ? (
          <div className="flex flex-col gap-1 px-2 py-1" aria-busy="true">
            <Skeleton className="h-(--git-row-height) w-full rounded-(--git-row-radius)" />
            <Skeleton className="h-(--git-row-height) w-4/5 rounded-(--git-row-radius)" />
          </div>
        ) : error !== null ? (
          <div className="flex items-center gap-2 px-2 py-1">
            <div className="min-w-0 flex-1">
              <ErrorRow message={error} />
            </div>
            <GitButton inRow label={t('pane.changes.retry')} onClick={retry} />
          </div>
        ) : !files || files.length === 0 ? (
          <p className="px-2 py-1 text-small text-tertiary">
            {t('pane.history.multi.noChangedFiles')}
          </p>
        ) : (
          <div className="flex flex-col">
            {truncated && (
              <p className="px-2 pb-1 text-caption text-tertiary">
                {t('pane.history.multi.truncated', { count: MAX_AGGREGATED_COMMITS })}
              </p>
            )}
            {files.map((file) => (
              <MultiCommitFileRow
                key={file.path}
                file={file}
                repoPath={panelProjectPath ? (status?.projectPath ?? projectPath) : undefined}
                explicitSelected={selectedFilePath === file.path}
                usePanelSelection={selectedFilePath !== null || onSelectFile !== undefined}
                onOpen={() => handleOpenFile(file)}
                onContextMenu={handleFileContextMenu}
              />
            ))}
          </div>
        )}
      </div>

      {fileMenu && (
        <GitContextMenu
          open={fileMenuOpen}
          anchor={fileMenu.anchor}
          finalFocus={() =>
            focusListRowIfFree(() =>
              rootRef.current?.querySelector<HTMLElement>(
                `[data-history-file="${CSS.escape(fileMenu.file.path)}"] .kg-row__main`,
              ),
            )
          }
          onOpenChange={setFileMenuOpen}
          onClosed={() => setFileMenu(null)}
        >
          <DropdownMenuItem onClick={() => handleOpenFile(fileMenu.file, { preview: false })}>
            <Glyph icon={GitCompareIcon} size={14} />
            <span className="min-w-0 flex-1 truncate">{t('pane.changes.openDiff')}</span>
            <DropdownMenuShortcut>↩</DropdownMenuShortcut>
          </DropdownMenuItem>
          {(() => {
            const rel = projectFileOf(fileMenu.file)
            return rel !== null ? (
              <DropdownMenuItem onClick={() => openFile(ownerFolder, rel, null, KEPT)}>
                <Glyph icon={File01Icon} size={14} />
                <span className="min-w-0 flex-1 truncate">{t('pane.changes.openInFiles')}</span>
              </DropdownMenuItem>
            ) : null
          })()}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={() => copyFilePathText(hostFilePath(repoRoot, fileMenu.file.path))}
          >
            <Glyph icon={Copy01Icon} size={14} />
            <span className="min-w-0 flex-1 truncate">{t('files:tree.copyPath')}</span>
          </DropdownMenuItem>
          {isLocalProject(repoRoot) && fileMenu.file.status !== 'deleted' && (
            <DropdownMenuItem
              onClick={() =>
                showFileInManager(hostFilePath(repoRoot, fileMenu.file.path), {
                  projectPath: repoRoot,
                  relativePath: fileMenu.file.path,
                })
              }
            >
              <Glyph icon={FolderOpenIcon} size={14} />
              <span className="min-w-0 flex-1 truncate">
                {t('files:preview.showIn', { name: fileManagerName() })}
              </span>
            </DropdownMenuItem>
          )}
        </GitContextMenu>
      )}
    </div>
  )
})

const MultiCommitFileRow = memo(function MultiCommitFileRow({
  file,
  repoPath,
  explicitSelected,
  usePanelSelection,
  onOpen,
  onContextMenu,
}: {
  file: AggregatedCommitFile
  repoPath?: string
  explicitSelected: boolean
  usePanelSelection: boolean
  onOpen: () => void
  onContextMenu: (event: MouseEvent<HTMLElement>, file: AggregatedCommitFile) => void
}) {
  const { t } = useTranslation('git')
  const shown = useIsShownDiff({
    path: file.path,
    ref: file.refOid,
    ...(file.baseRef ? { baseRef: file.baseRef } : {}),
    ...(repoPath ? { repoPath } : {}),
  })
  const selected = usePanelSelection ? explicitSelected : shown
  return (
    <div
      data-history-file={file.path}
      aria-current={selected || undefined}
      data-selected={selected || undefined}
      onContextMenu={(event) => onContextMenu(event, file)}
      className="kg-row"
    >
      <GitRowMain
        aria-label={t('timeline.openDiff', { name: file.path })}
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        onClick={onOpen}
      >
        <GitFileLabel path={file.path} status={file.status} />
      </GitRowMain>
      <LineCounts insertions={file.insertions} deletions={file.deletions} columns />
    </div>
  )
})
