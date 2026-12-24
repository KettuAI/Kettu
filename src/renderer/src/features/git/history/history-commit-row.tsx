import { memo, useCallback, useMemo, type MouseEvent, type ReactNode } from 'react'
import type { BranchGraphCommit } from '@shared/git'
import { HISTORY_WIP_OID, type HistoryScope } from '@shared/git-history-graph'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { HistoryRefBadges } from './history-ref-badges'

export interface HistoryCommitRowProps {
  commit: BranchGraphCommit
  rowIndex: number
  totalCount: number
  /** Left padding matching the rendered width of `HistoryGraphColumn`. */
  graphWidth: number
  scope: HistoryScope
  remotes?: readonly string[]
  selected: boolean
  expanded?: boolean
  /** True while search is active and this commit is not a match. */
  dimmed?: boolean
  /** True when this row is the currently focused search hit. */
  activeMatch?: boolean
  language: string
  /** Optional author/co-author avatar slot used by wider rows and commit tables. */
  authorSlot?: ReactNode
  /** Optional extra trailing columns (e.g. hash or diffstat in table views). */
  trailingSlot?: ReactNode
  /** Places ref badges after the subject (narrow pane) or before it (table view). */
  refPlacement?: 'after-subject' | 'before-subject'
  /** Rounded compact row in the side pane, or full-bleed row in table views. */
  variant?: 'list' | 'table'
  /** Inline style (typically virtualized vertical transform). */
  style?: React.CSSProperties
  registerRowRef?: (oid: string, el: HTMLButtonElement | null) => void
  onSelect: (oid: string) => void
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>, commit: BranchGraphCommit) => void
}

const HistoryCommitTime = memo(function HistoryCommitTime({
  authoredAt,
  language,
}: {
  authoredAt: number
  language: string
}) {
  const relative = useClock((now) => {
    void language
    return mediumAgo(authoredAt, now)
  })
  const exact = useMemo(() => {
    void language
    return fullTime(authoredAt)
  }, [authoredAt, language])

  return (
    <span
      className="shrink-0 text-right text-caption whitespace-nowrap text-tertiary tabular"
      title={exact}
    >
      {relative}
    </span>
  )
})

/**
 * Reusable 26 px Git History commit row designed to work in both the narrow side pane (graph,
 * subject, labels, time) and wider views with an author avatar slot and context menu actions.
 */
export const HistoryCommitRow = memo(function HistoryCommitRow({
  commit,
  rowIndex,
  totalCount,
  graphWidth,
  scope,
  remotes,
  selected,
  expanded = false,
  dimmed = false,
  activeMatch = false,
  language,
  authorSlot,
  trailingSlot,
  refPlacement = 'after-subject',
  variant = 'list',
  style,
  registerRowRef,
  onSelect,
  onContextMenu,
}: HistoryCommitRowProps) {
  const setRef = useCallback(
    (el: HTMLButtonElement | null) => registerRowRef?.(commit.oid, el),
    [commit.oid, registerRowRef],
  )
  const handleClick = useCallback(() => onSelect(commit.oid), [commit.oid, onSelect])
  const handleContextMenu = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      onContextMenu?.(event, commit)
    },
    [commit, onContextMenu],
  )

  const badges =
    commit.refs.length > 0 ? (
      <HistoryRefBadges
        refs={commit.refs}
        scope={scope}
        shortOid={commit.shortOid}
        remotes={remotes}
        maxVisible={variant === 'table' ? 3 : 2}
      />
    ) : null

  return (
    <button
      ref={setRef}
      type="button"
      role="option"
      aria-selected={selected}
      aria-expanded={expanded}
      aria-setsize={totalCount}
      aria-posinset={rowIndex + 1}
      data-history-row={commit.oid}
      data-selected={selected || undefined}
      data-search-dim={dimmed || undefined}
      data-search-match={activeMatch || undefined}
      onClick={handleClick}
      onContextMenu={onContextMenu ? handleContextMenu : undefined}
      style={{ ...style, paddingLeft: graphWidth }}
      className={cn(
        'flex h-[calc(26px*var(--ui-scale))] w-full min-w-0 items-center gap-2 pr-2 text-left outline-none select-none transition-opacity duration-(--duration-fast) motion-reduce:transition-none',
        variant === 'list' ? 'rounded-[5px]' : 'rounded-none',
        selected && 'bg-selected group-focus-within/history:bg-control-on-tint',
        dimmed && 'opacity-35',
        !selected && 'focus-visible:bg-hover',
      )}
    >
      {refPlacement === 'before-subject' && badges}
      <span className="min-w-0 flex-1 truncate text-control text-primary" title={commit.subject}>
        {commit.subject}
      </span>
      {refPlacement === 'after-subject' && badges}
      {authorSlot}
      {trailingSlot ?? <HistoryCommitTime authoredAt={commit.authoredAt} language={language} />}
    </button>
  )
})

export interface HistoryWipRowProps {
  label: string
  graphWidth: number
  totalCount: number
  dimmed?: boolean
  variant?: 'list' | 'table'
  style?: React.CSSProperties
  registerRowRef?: (oid: string, el: HTMLButtonElement | null) => void
  onOpenChanges: () => void
}

/** First row of History when uncommitted working-tree changes exist; clicking opens Changes. */
export const HistoryWipRow = memo(function HistoryWipRow({
  label,
  graphWidth,
  totalCount,
  dimmed = false,
  variant = 'list',
  style,
  registerRowRef,
  onOpenChanges,
}: HistoryWipRowProps) {
  const setRef = useCallback(
    (el: HTMLButtonElement | null) => registerRowRef?.(HISTORY_WIP_OID, el),
    [registerRowRef],
  )
  return (
    <button
      ref={setRef}
      type="button"
      role="option"
      aria-selected={false}
      aria-setsize={totalCount}
      aria-posinset={1}
      data-history-row={HISTORY_WIP_OID}
      data-history-wip=""
      data-search-dim={dimmed || undefined}
      onClick={onOpenChanges}
      style={{ ...style, paddingLeft: graphWidth }}
      className={cn(
        'flex h-[calc(26px*var(--ui-scale))] w-full min-w-0 items-center gap-2 pr-2 text-left outline-none select-none transition-opacity duration-(--duration-fast) motion-reduce:transition-none focus-visible:bg-hover',
        variant === 'list' ? 'rounded-[5px]' : 'rounded-none',
        dimmed && 'opacity-35',
      )}
    >
      <span className="min-w-0 flex-1 truncate text-control text-primary">{label}</span>
    </button>
  )
})
