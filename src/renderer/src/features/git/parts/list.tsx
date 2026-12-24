import type { ComponentProps, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChangeStatus } from '@shared/git'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { cn } from '@renderer/lib/utils'

/**
 * A row's right end: its line counts, whose place the actions take while the row is pointed at.
 * `slots` is how many actions the row can have, so the room is kept before they are drawn.
 */
export function GitRowEnd({
  counts,
  actions,
  slots = 0,
}: {
  counts: ReactNode
  actions?: ReactNode
  slots?: 0 | 1 | 2 | 3
}) {
  return (
    <span className="kg-row__end">
      {slots !== 0 && <span className={cn('kg-row__actions', SLOTS[slots])}>{actions}</span>}
      <span className="kg-row__counts">{counts}</span>
    </span>
  )
}

const SLOTS = {
  1: '[--kg-actions:1]',
  2: '[--kg-actions:2]',
  3: '[--kg-actions:3]',
} as const

/**
 * A changed file's icon, name and optional folder. A new file carries a small word, a deleted one
 * is struck through, and one that only changed has no mark.
 */
export function GitFileLabel({
  path,
  status,
  showFolder = true,
}: {
  path: string
  status: ChangeStatus
  /** Whether to show the trailing parent folder path beside the file name (false inside a tree). */
  showFolder?: boolean
}) {
  const { t } = useTranslation(['git', 'files'])
  const slash = path.replace(/\/$/, '').lastIndexOf('/')
  const name = path.slice(slash + 1)
  // The two folders nearest the file say enough; the row's title has the whole path.
  const folder = !showFolder || slash < 0 ? '' : path.slice(0, slash).split('/').slice(-2).join('/')
  const deleted = status === 'deleted'
  return (
    <>
      <FileTypeIcon path={path} folder={path.endsWith('/')} className="size-4 shrink-0" />
      <span
        className={cn(
          'min-w-0 shrink truncate text-ui text-primary',
          deleted && 'text-tertiary line-through decoration-(--text-placeholder)',
        )}
      >
        {name}
      </span>
      {deleted && <span className="sr-only">{t('files:change.deleted')}</span>}
      {(status === 'added' || status === 'untracked') && (
        <span className="shrink-0 text-caption text-success">{t('git:pane.newFile')}</span>
      )}
      {folder ? (
        <span className="min-w-0 flex-1 truncate text-small text-tertiary">{folder}</span>
      ) : (
        <span className="flex-1" />
      )}
    </>
  )
}

/** The part of a row that opens it: its button, which holds the row's focus. */
export function GitRowMain({ className, ...props }: ComponentProps<'button'>) {
  return <button type="button" className={cn('kg-row__main', className)} {...props} />
}
