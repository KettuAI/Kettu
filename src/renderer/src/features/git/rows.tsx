import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChangedFile, GitStatus } from '@shared/git'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { cn } from '@renderer/lib/utils'
import { openChangeDiff } from './open-change-diff'
import { LineCounts } from './parts/counts'
import { GitFileLabel } from './parts/list'
import { kidKeys } from './popover-keys'
import { useIsShownDiff } from './shown-diff'

/**
 * A row of the popover, bleeding into its padding. The popover's glide fill finds it by
 * `data-git-line`, and follows the pointer and the arrow keys alike.
 */
export const ROW =
  '-mx-1.5 flex w-[calc(100%+--spacing(3))] min-w-0 items-center rounded-(--git-row-radius) px-1.5 text-left outline-none transition-colors duration-(--duration-fast) focus-visible:bg-hover data-[popup-open]:bg-hover in-data-[popup-open]:bg-hover'

/** A row of the pane whose focus is its selection: blue, and gray in a window at the back. */
export const GIT_FOCUS_ROW =
  'focus:bg-(--git-select) in-data-window-unfocused:focus:bg-(--git-select-idle)'

/** A part's label row: its name and count, and an action at the end. */
export function PartHead({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-6 items-center gap-1.75 text-small font-medium text-secondary">
      {children}
    </div>
  )
}

/** The number beside a part's name. */
export function Count({ children }: { children: ReactNode }) {
  return (
    <span className="h-4.25 min-w-4.5 rounded-full bg-selected px-1.25 text-center text-caption leading-4.25 font-medium text-tertiary tabular">
      {children}
    </span>
  )
}

/** A changed file: its icon, name, folder and line counts; it opens its diff in a tab. */
export function ChangeRow({
  status,
  file,
  commit,
  nested = false,
  fromPanel = false,
  panelProjectPath,
  onOpened,
}: {
  status: GitStatus
  file: ChangedFile
  /** The commit it changed in, or null for the working tree. */
  commit: string | null
  nested?: boolean
  /** A row of the Git pane, whose diff opens right after the pane's tab. */
  fromPanel?: boolean
  /** Owning panel project folder when `status.projectPath` is a nested or added repository. */
  panelProjectPath?: string
  onOpened: () => void
}) {
  const { t } = useTranslation('git')
  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  const conflicted = file.status === 'conflicted'
  const shown = useIsShownDiff({
    path: file.path,
    ref: commit,
    ...(panelProjectPath && { repoPath: status.projectPath }),
  })
  const diffOptions = panelProjectPath ? { fromPanel, panelProjectPath } : { fromPanel }
  return (
    <button
      type="button"
      tabIndex={-1}
      data-kettu-slot="git-change-row"
      data-git-row=""
      data-git-line=""
      className={cn(
        ROW,
        'h-(--git-row-height) gap-2',
        nested && 'pl-8',
        fromPanel && GIT_FOCUS_ROW,
        shown && 'bg-(--git-select)',
      )}
      aria-current={shown || undefined}
      title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      aria-label={t('timeline.openDiff', { name })}
      onKeyDown={nested ? kidKeys : undefined}
      onClick={() => {
        openChangeDiff(status, file, commit, { preview: true, ...diffOptions })
        onOpened()
      }}
      onDoubleClick={() => openChangeDiff(status, file, commit, diffOptions)}
    >
      <GitFileLabel path={file.path} status={file.status} />
      {conflicted ? (
        <span className="inline-flex h-4.5 shrink-0 items-center rounded-full bg-danger/11 px-1.75 text-caption font-medium text-danger">
          {t('popover.conflict')}
        </span>
      ) : (
        <LineCounts insertions={file.insertions} deletions={file.deletions} columns />
      )}
    </button>
  )
}

export function LoadingRows({ count = 2 }: { count?: number }) {
  return Array.from({ length: count }, (_, i) => (
    <div key={i} className="flex h-7 items-center gap-2.25">
      <Skeleton className="size-3.75" />
      <Skeleton className="h-3 flex-1" style={{ maxWidth: `${70 - i * 18}%` }} />
    </div>
  ))
}

export function ErrorRow({ message }: { message: string }) {
  return (
    <p className="flex h-7 items-center truncate text-small text-danger" title={message}>
      {message.split('\n')[0]}
    </p>
  )
}
