import { cn } from '@renderer/lib/utils'

/**
 * "+48 -6", in mono: a side with no lines says nothing. In a list `columns` keeps each side in a
 * column of its own, so the numbers line up from row to row.
 */
export function LineCounts({
  insertions,
  deletions,
  columns = false,
  className,
}: {
  insertions: number | null
  deletions: number | null
  columns?: boolean
  className?: string
}) {
  if (!insertions && !deletions) return null
  return (
    <span
      className={cn(
        'inline-flex shrink-0 gap-1.5 font-mono text-code-sm tabular',
        columns && 'text-right',
        className,
      )}
    >
      {!!insertions && <span className="text-success">+{insertions}</span>}
      {(!!deletions || columns) && (
        <span className={cn('text-danger', columns && 'min-w-[4ch]')}>
          {!!deletions && `-${deletions}`}
        </span>
      )}
    </span>
  )
}
