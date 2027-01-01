import { Alert02Icon, Tick02Icon, ViewIcon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { ReferencePullFile } from '@shared/git-thread'
import { cn } from '@renderer/lib/utils'
import { GitButton, GitIconButton } from '../parts/button'
import { LineCounts } from '../parts/counts'
import type { ViewedMark } from './reference-pull-data'

/** The count of files, how many are viewed, and the lines they change. */
export function FilesCount({
  files,
  total,
  viewed,
}: {
  files: readonly ReferencePullFile[]
  total: number
  viewed: number
}) {
  const { t } = useTranslation('git')
  const additions = files.reduce((sum, file) => sum + file.additions, 0)
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0)
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs text-tertiary">
      <span className="shrink-0 font-medium text-secondary tabular-nums">
        {t('thread.files.files', { count: total })}
      </span>
      {files.length > 0 && (
        <span
          className={cn('min-w-0 truncate tabular-nums', viewed === files.length && 'text-success')}
        >
          {t('thread.files.viewedProgress', { viewed, total: files.length })}
        </span>
      )}
      <LineCounts insertions={additions} deletions={deletions} />
    </span>
  )
}

const MARK_ICON = { viewed: Tick02Icon, changed: Alert02Icon, none: ViewIcon } as const

function markLabel(mark: ViewedMark, t: TFunction<'git'>): string {
  return mark === 'viewed'
    ? t('thread.files.markUnviewed')
    : mark === 'changed'
      ? t('thread.files.changedSince')
      : t('thread.files.markViewed')
}

/**
 * The button that marks a file viewed or not. Shift-click marks every file from the last one
 * marked to this one alike.
 */
export function ViewedToggle({
  mark,
  onToggle,
  wide = false,
}: {
  mark: ViewedMark
  onToggle: (viewed: boolean, range: boolean) => void
  /** Says the state in words beside its icon, as a file's own header has room to. */
  wide?: boolean
}) {
  const { t } = useTranslation('git')
  const icon = MARK_ICON[mark ?? 'none']
  const tone = mark === 'viewed' ? 'text-success' : mark === 'changed' ? 'text-warning' : undefined
  const toggle = (event: { shiftKey: boolean }) => onToggle(mark !== 'viewed', event.shiftKey)
  if (wide) {
    return (
      <GitButton
        inRow
        icon={icon}
        label={
          mark === 'viewed'
            ? t('thread.files.viewed')
            : mark === 'changed'
              ? t('thread.files.changed')
              : t('thread.files.markViewed')
        }
        tip={markLabel(mark, t)}
        aria-pressed={mark === 'viewed'}
        className={tone}
        onClick={toggle}
      />
    )
  }
  return (
    <GitIconButton
      icon={icon}
      label={markLabel(mark, t)}
      inRow
      className={cn('kg-ref-viewed', tone)}
      data-mark={mark ?? undefined}
      onClick={toggle}
    />
  )
}
