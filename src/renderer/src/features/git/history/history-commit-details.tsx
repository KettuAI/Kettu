import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { BranchGraphCommit, ChangedFile, GitStatus } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { copyOrTell } from '@renderer/lib/clipboard'
import { fullTime } from '@renderer/lib/format'
import { rowGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { CommitAuthorAvatar } from '../commit-author-avatar-view'
import { openChangeDiff } from '../open-change-diff'
import { ErrorRow, LineCounts } from '../rows'
import { retryCommit, useCommit } from '../use-git-data'
import { useHistoryLabels } from './history-copy'

const DETAILS_FILES_GLIDE = rowGlide('[data-history-file]', '[data-selected]')
const KEPT = { fromPanel: true }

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
 * files with their line counts. Unfolds inline below a History row or renders as a standalone
 * detail panel in wider layouts.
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
  const labels = useHistoryLabels()
  const details = useCommit(projectPath, commit.oid, true)
  const rootRef = useRef<HTMLDivElement>(null)
  const filesRef = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useLayoutEffect(() => DETAILS_FILES_GLIDE(filesRef.current), [details.data?.files.length])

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
    (file: ChangedFile) => {
      if (onSelectFile) {
        onSelectFile(file)
        return
      }
      if (!status?.repo) return
      openChangeDiff(
        status,
        file,
        commit.oid,
        panelProjectPath ? { ...KEPT, panelProjectPath } : KEPT,
      )
    },
    [commit.oid, onSelectFile, panelProjectPath, status],
  )

  const subject = details.data?.subject ?? commit.subject
  const body = details.data?.body ?? ''
  const authorName = details.data?.authorName ?? commit.authorName
  const authorEmail = details.data?.authorEmail ?? commit.authorEmail
  const authoredAt = details.data?.authoredAt ?? commit.authoredAt
  const showFullSubject = variant === 'panel' || subject.length > 48

  return (
    <div
      ref={rootRef}
      data-history-details={commit.oid}
      style={variant === 'inline' ? { ...style, paddingLeft: graphWidth } : style}
      className={cn(
        variant === 'inline'
          ? 'w-full pr-2 pb-1.5 select-text'
          : 'flex min-w-0 flex-col select-text',
        className,
      )}
    >
      <div className={cn(variant === 'inline' ? 'pt-0.5' : 'px-3.5 py-3')}>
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

        <div className="mt-1 flex h-6 min-w-0 items-center gap-2 text-small text-tertiary">
          {authorSlot ?? (
            <span
              className="inline-flex min-w-0 items-center gap-1.5"
              title={authorEmail ? `${authorName} <${authorEmail}>` : authorName}
            >
              <CommitAuthorAvatar name={authorName} email={authorEmail} size={20} />
              <span className="min-w-0 truncate">{authorName}</span>
            </span>
          )}
          <span className="flex-1" />
          {variant === 'panel' && (
            <span className="shrink-0 text-caption tabular">{fullTime(authoredAt)}</span>
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-history-copy-id={commit.oid}
                  onClick={handleCopyId}
                  className="shrink-0 rounded-sm px-1 font-mono text-code-sm text-tertiary tabular transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring"
                />
              }
            >
              {commit.shortOid}
            </TooltipTrigger>
            <TooltipContent>{copied ? labels.copied : labels.copyCommitId}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      <div className={cn(variant === 'inline' ? 'mt-0.5' : 'border-t border-subtle px-1.5 py-1')}>
        {!details.data ? (
          details.error ? (
            <div className="flex items-center gap-2 py-1">
              <div className="min-w-0 flex-1">
                <ErrorRow message={details.error} />
              </div>
              <Button
                variant="quiet"
                size="xs"
                onClick={() => retryCommit(projectPath, commit.oid)}
              >
                {labels.retry}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-1 py-1" aria-busy="true">
              <Skeleton className="h-[calc(26px*var(--ui-scale))] w-full rounded-[5px]" />
              <Skeleton className="h-[calc(26px*var(--ui-scale))] w-4/5 rounded-[5px]" />
            </div>
          )
        ) : details.data.files.length === 0 ? (
          <p className="py-1 text-small text-tertiary">{labels.noChangedFiles}</p>
        ) : (
          <div
            ref={filesRef}
            className="relative isolate flex flex-col [--glide-fill-bg:var(--bg-hover)]"
          >
            {details.data.files.map((file) => (
              <HistoryCommitFileRow
                key={`${file.oldPath ?? ''}\0${file.path}`}
                file={file}
                selected={selectedFilePath === file.path}
                newLabel={labels.newFile}
                ariaLabel={labels.openDiff(file.path)}
                onClick={() => handleOpenFile(file)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
})

const HistoryCommitFileRow = memo(function HistoryCommitFileRow({
  file,
  selected,
  newLabel,
  ariaLabel,
  onClick,
}: {
  file: ChangedFile
  selected: boolean
  newLabel: string
  ariaLabel: string
  onClick: () => void
}) {
  const slash = file.path.replace(/\/$/, '').lastIndexOf('/')
  const name = file.path.slice(slash + 1)
  const folder = slash < 0 ? '' : file.path.slice(0, slash).split('/').slice(-2).join('/')
  const deleted = file.status === 'deleted'
  const added = file.status === 'added' || file.status === 'untracked'

  return (
    <button
      type="button"
      data-history-file={file.path}
      data-selected={selected || undefined}
      aria-label={ariaLabel}
      title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      onClick={onClick}
      className={cn(
        'flex h-[calc(26px*var(--ui-scale))] w-full min-w-0 items-center gap-2 rounded-[5px] px-2 text-left outline-none select-none focus-visible:bg-hover',
        selected && 'bg-selected',
      )}
    >
      <FileTypeIcon path={file.path} folder={file.path.endsWith('/')} className="size-4 shrink-0" />
      <span
        className={cn(
          'min-w-0 shrink truncate text-ui text-primary',
          deleted && 'text-tertiary line-through',
        )}
      >
        {name}
      </span>
      {added && <span className="shrink-0 text-caption text-success">{newLabel}</span>}
      {folder && <span className="min-w-0 flex-1 truncate text-small text-tertiary">{folder}</span>}
      {!folder && <span className="flex-1" />}
      <LineCounts insertions={file.insertions} deletions={file.deletions} />
    </button>
  )
})
