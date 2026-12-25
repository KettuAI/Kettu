import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  ArrowLeftRightIcon,
  Copy01Icon,
  File01Icon,
  FolderOpenIcon,
  GitCompareIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BranchGraphCommit, ChangedFile, GitStatus } from '@shared/git'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import {
  copyFilePathText,
  hostFilePath,
  isLocalProject,
  showFileInManager,
} from '@renderer/features/files/operations'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { fullTime } from '@renderer/lib/format'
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
import { retryCommit, useCommit } from '../use-git-data'
import { CommitAuthors } from './commit-authors'
import { commitPeople } from './commit-authors-model'

const KEPT = { fromPanel: true }

function compactCommitTime(timestampMs: number): string {
  const date = new Date(timestampMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  const mdhm = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return date.getFullYear() === new Date().getFullYear() ? mdhm : `${date.getFullYear()}-${mdhm}`
}

export interface HistoryCommitDetailsProps {
  projectPath: string
  panelProjectPath?: string
  status: GitStatus | undefined
  commit: BranchGraphCommit
  /** Indentation in CSS pixels matching `HistoryGraphColumn` (used in `'inline'` variant). */
  graphWidth?: number
  /** Inline unfolding below a commit row, or standalone side detail panel for wider views. */
  variant?: 'inline' | 'panel'
  /** Optional custom author display (e.g. stacked co-author avatars). */
  authorSlot?: ReactNode
  /** Optional file selection override (used by split detail views with inline preview). */
  onSelectFile?: (file: ChangedFile) => void
  /** Currently selected file path when `variant="panel"` highlights one file. */
  selectedFilePath?: string | null
  /** Reports measured box height in CSS pixels whenever content loads or resizes. */
  onHeightChange?: (height: number) => void
  style?: React.CSSProperties
  className?: string
}

/**
 * Reusable commit details view: full message, author, clickable short commit id, and changed
 * files rendered with shared `.kg-row` / `GitFileLabel` / `LineCounts`. Unfolds inline below a
 * History row or renders as a standalone detail panel in wider layouts.
 */
export const HistoryCommitDetails = memo(function HistoryCommitDetails({
  projectPath,
  panelProjectPath,
  status,
  commit,
  graphWidth = 0,
  variant = 'inline',
  authorSlot,
  onSelectFile,
  selectedFilePath = null,
  onHeightChange,
  style,
  className,
}: HistoryCommitDetailsProps) {
  const { t } = useTranslation(['git', 'files'])
  const details = useCommit(projectPath, commit.oid, true)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [fileMenu, setFileMenu] = useState<{ file: ChangedFile; anchor: PointAnchor } | null>(null)
  const [fileMenuOpen, setFileMenuOpen] = useState(false)
  const repoRoot = status?.repo?.root ?? projectPath
  const ownerFolder = panelProjectPath ?? projectPath

  // Owns its own nested `.kg-list` hover glide so file rows glide independently and hovering
  // commit text fades out the parent commit list's glide fill cleanly.
  const setRoot = useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el
    const detach = gitRowsGlide(el)
    return () => {
      rootRef.current = null
      detach?.()
    }
  }, [])

  useEffect(() => {
    return () => {
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current)
    }
  }, [])

  // Keep the virtualized list's expanded height synced with async details loading and text wrap.
  useLayoutEffect(() => {
    if (!onHeightChange) return
    const el = rootRef.current
    if (!el) return
    const measure = () => {
      onHeightChange(Math.ceil(el.getBoundingClientRect().height))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [onHeightChange, commit.oid, details.data, details.error])

  const handleCopyId = useCallback(() => {
    void copyOrTell(commit.oid, () => {
      setCopied(true)
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => setCopied(false), 1500)
    })
  }, [commit.oid])

  const handleOpenFile = useCallback(
    (file: ChangedFile, options?: { preview?: boolean; toWorkingTree?: boolean }) => {
      if (onSelectFile && !options?.toWorkingTree) {
        onSelectFile(file)
        return
      }
      if (!status?.repo) return
      openChangeDiff(status, file, commit.oid, {
        ...KEPT,
        preview: options?.preview ?? true,
        ...(options?.toWorkingTree ? { toWorkingTree: true } : {}),
        ...(panelProjectPath && { panelProjectPath }),
      })
    },
    [commit.oid, onSelectFile, panelProjectPath, status],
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

  const handleFileContextMenu = useCallback((event: MouseEvent<HTMLElement>, file: ChangedFile) => {
    event.preventDefault()
    event.stopPropagation()
    setFileMenu({ file, anchor: pointAnchor(event.clientX, event.clientY) })
    setFileMenuOpen(true)
  }, [])

  const subject = details.data?.subject ?? commit.subject
  const body = details.data?.body ?? ''
  const authorName = details.data?.authorName ?? commit.authorName
  const authorEmail = details.data?.authorEmail ?? commit.authorEmail
  const coAuthors = details.data?.coAuthors ?? commit.coAuthors
  const people = useMemo(
    () => commitPeople({ authorName, authorEmail, coAuthors }),
    [authorEmail, authorName, coAuthors],
  )
  const isGitHubRepo = Boolean(
    status?.remote?.github || (status?.push?.kind === 'remote' && status.push.github),
  )
  const authoredAt = details.data?.authoredAt ?? commit.authoredAt
  const showFullSubject = variant === 'panel' || subject.length > 48

  return (
    <div
      ref={setRoot}
      data-history-details={commit.oid}
      data-menu-open={fileMenuOpen ? '' : undefined}
      onKeyDown={moveInGitList}
      style={variant === 'inline' ? { ...style, paddingInlineStart: graphWidth } : style}
      className={cn(
        'kg-list select-text',
        variant === 'inline' ? 'w-full pb-1.5' : 'flex min-w-0 flex-col',
        className,
      )}
    >
      <div className={cn(variant === 'inline' ? 'px-2 pt-0.5' : 'px-3.5 py-3')}>
        {showFullSubject && (
          <div
            data-selectable=""
            className={cn(
              'text-primary [overflow-wrap:anywhere]',
              variant === 'panel'
                ? 'text-control leading-snug font-semibold'
                : 'text-small leading-relaxed font-medium',
            )}
          >
            {subject}
          </div>
        )}
        {body && (
          <p
            data-selectable=""
            className={cn(
              'text-small leading-relaxed whitespace-pre-wrap text-secondary [overflow-wrap:anywhere]',
              showFullSubject && 'mt-1',
            )}
          >
            {body}
          </p>
        )}

        <div
          className={cn(
            'flex h-6 min-w-0 items-center gap-2 text-small text-tertiary',
            variant === 'panel' ? 'mt-2' : 'mt-0.5',
          )}
        >
          {authorSlot ? (
            <>
              {authorSlot}
              <span className="flex-1" />
            </>
          ) : (
            <CommitAuthors
              people={people}
              size={20}
              mode="details"
              projectPath={projectPath}
              commitOid={commit.oid}
              onRemote={commit.onRemote}
              isGitHubRepo={isGitHubRepo}
              ringSurface={variant === 'panel' ? 'bar' : 'surface'}
              focusable
              className="min-w-0 flex-1"
            />
          )}
          {variant === 'panel' && (
            <span
              className="shrink-0 text-caption whitespace-nowrap tabular"
              title={fullTime(authoredAt)}
            >
              {compactCommitTime(authoredAt)}
            </span>
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-history-copy-id={commit.oid}
                  onClick={handleCopyId}
                  className="-mr-1 shrink-0 rounded-sm px-1 font-mono text-code-sm text-tertiary tabular transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring"
                />
              }
            >
              {commit.shortOid}
            </TooltipTrigger>
            <TooltipContent>{copied ? t('timeline.copied') : t('timeline.copyId')}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      <div
        className={cn(variant === 'inline' ? 'mt-0.5' : 'border-t border-(--git-line) px-1.5 py-1')}
      >
        {!details.data ? (
          details.error ? (
            <div className="flex items-center gap-2 px-2 py-1">
              <div className="min-w-0 flex-1">
                <ErrorRow message={details.error} />
              </div>
              <GitButton
                inRow
                label={t('pane.changes.retry')}
                onClick={() => retryCommit(projectPath, commit.oid)}
              />
            </div>
          ) : (
            <div className="flex flex-col gap-1 px-2 py-1" aria-busy="true">
              <Skeleton className="h-(--git-row-height) w-full rounded-(--git-row-radius)" />
              <Skeleton className="h-(--git-row-height) w-4/5 rounded-(--git-row-radius)" />
            </div>
          )
        ) : details.data.files.length === 0 ? (
          <p className="px-2 py-1 text-small text-tertiary">{t('pane.history.noChangedFiles')}</p>
        ) : (
          <div className="flex flex-col">
            {details.data.files.map((file) => (
              <HistoryCommitFileRow
                key={`${file.oldPath ?? ''}\0${file.path}`}
                file={file}
                commitOid={commit.oid}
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
          {status?.repo && (
            <DropdownMenuItem
              onClick={() => handleOpenFile(fileMenu.file, { preview: false, toWorkingTree: true })}
            >
              <Glyph icon={ArrowLeftRightIcon} size={14} />
              <span className="min-w-0 flex-1 truncate">
                {t('pane.history.menu.compareWorkingTree')}
              </span>
            </DropdownMenuItem>
          )}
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

const HistoryCommitFileRow = memo(function HistoryCommitFileRow({
  file,
  commitOid,
  repoPath,
  explicitSelected,
  usePanelSelection,
  onOpen,
  onContextMenu,
}: {
  file: ChangedFile
  commitOid: string
  repoPath?: string
  explicitSelected: boolean
  usePanelSelection: boolean
  onOpen: () => void
  onContextMenu: (event: MouseEvent<HTMLElement>, file: ChangedFile) => void
}) {
  const { t } = useTranslation('git')
  const shown = useIsShownDiff({
    path: file.path,
    ref: commitOid,
    ...(repoPath && { repoPath }),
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
