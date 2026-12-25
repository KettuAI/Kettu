import { memo, useCallback, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BranchGraphCommit } from '@shared/git'
import {
  HISTORY_WIP_OID,
  selectVisibleHistoryRefs,
  type HistoryScope,
} from '@shared/git-history-graph'
import { commitTableTime, fullTime } from '@renderer/lib/format'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { GitIconButton } from '../parts/button'
import { GitRowEnd, GitRowMain } from '../parts/list'
import { commitPeople, formatCommitAuthorsList } from './commit-authors-model'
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
  /** True when the immediately preceding visible row is also selected (joins into one blue band). */
  selectedPrev?: boolean
  /** True when the immediately following visible row is also selected (joins into one blue band). */
  selectedNext?: boolean
  expanded?: boolean
  /** True in All Branches scope when this commit is outside HEAD's ancestry. */
  offBranch?: boolean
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
  /** Flex order of the subject cell in table variant when columns are reordered. */
  subjectOrder?: number
  /** Marks alternating even rows in virtualized tables without relying on DOM nth-of-type. */
  striped?: boolean
  /** Optional roving tabIndex for keyboard column navigation in tables. */
  tabIndex?: number
  /** True while this row's context or More menu is open so its row action stays revealed. */
  actionsOpen?: boolean
  /** Accessible label for the row's More button. */
  moreLabel?: string
  /** Inline style (typically virtualized vertical transform). */
  style?: React.CSSProperties
  registerRowRef?: (oid: string, el: HTMLButtonElement | null) => void
  onSelect: (oid: string, event?: MouseEvent<HTMLButtonElement>) => void
  onContextMenu?: (event: MouseEvent<HTMLElement>, commit: BranchGraphCommit) => void
  onOpenMenu?: (anchor: HTMLElement, commit: BranchGraphCommit) => void
}

const HistoryCommitTime = memo(function HistoryCommitTime({
  authoredAt,
  language,
  className,
}: {
  authoredAt: number
  language: string
  className?: string
}) {
  const relative = useClock((now) => {
    void language
    return commitTableTime(authoredAt, now, { clock: false })
  })
  const exact = useMemo(() => {
    void language
    return fullTime(authoredAt)
  }, [authoredAt, language])

  return (
    <span
      className={cn(
        'shrink-0 text-right text-caption whitespace-nowrap text-tertiary tabular',
        className,
      )}
      title={exact}
    >
      {relative}
    </span>
  )
})

/**
 * Reusable 26 px Git History commit row built on the shared `.kg-row` / `GitRowMain` primitives.
 * Works in both the narrow side pane (graph, subject, labels, time) and wider table views with
 * an author avatar slot and context menu actions.
 */
export const HistoryCommitRow = memo(function HistoryCommitRow({
  commit,
  rowIndex,
  totalCount,
  graphWidth,
  scope,
  remotes,
  selected,
  selectedPrev = false,
  selectedNext = false,
  expanded = false,
  offBranch = false,
  dimmed = false,
  activeMatch = false,
  language,
  authorSlot,
  trailingSlot,
  refPlacement = 'after-subject',
  variant = 'list',
  subjectOrder = 0,
  striped = false,
  tabIndex,
  actionsOpen = false,
  moreLabel = 'More',
  style,
  registerRowRef,
  onSelect,
  onContextMenu,
  onOpenMenu,
}: HistoryCommitRowProps) {
  const { t } = useTranslation('git')
  const [actionsMounted, setActionsMounted] = useState(selected || actionsOpen)
  if ((selected || actionsOpen) && !actionsMounted) setActionsMounted(true)

  const armActions = useCallback(() => {
    setActionsMounted(true)
  }, [])
  const setRef = useCallback(
    (el: HTMLButtonElement | null) => registerRowRef?.(commit.oid, el),
    [commit.oid, registerRowRef],
  )
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => onSelect(commit.oid, event),
    [commit.oid, onSelect],
  )
  const handleMouseDown = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    if (event.shiftKey) event.preventDefault()
  }, [])
  const handleContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      onContextMenu?.(event, commit)
    },
    [commit, onContextMenu],
  )
  const handleOpenMore = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      onOpenMenu?.(event.currentTarget, commit)
    },
    [commit, onOpenMenu],
  )

  const separator = t('pane.history.authors.separator')
  const authorNames = useMemo(
    () => formatCommitAuthorsList(commitPeople(commit), separator),
    [commit, separator],
  )
  const visibleRefNames = useMemo(() => {
    if (commit.refs.length === 0) return ''
    const { visible } = selectVisibleHistoryRefs(commit.refs, {
      scope,
      shortOid: commit.shortOid,
      remotes,
      maxVisible: variant === 'table' ? 3 : 2,
    })
    return visible.map((ref) => ref.label).join(', ')
  }, [commit.refs, commit.shortOid, remotes, scope, variant])
  const relativeTime = useClock((now) => {
    void language
    return commitTableTime(commit.authoredAt, now, { clock: false })
  })
  const rowAriaLabel = useMemo(() => {
    const parts = [commit.subject]
    if (visibleRefNames) parts.push(visibleRefNames)
    if (authorNames) parts.push(authorNames)
    if (relativeTime) parts.push(relativeTime)
    return parts.join(', ')
  }, [authorNames, commit.subject, relativeTime, visibleRefNames])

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

  const subjectContent = (
    <>
      {refPlacement === 'before-subject' && badges}
      <span
        className={cn(
          'min-w-0 truncate text-control',
          variant === 'table' ? 'shrink' : 'flex-1',
          offBranch ? 'text-tertiary' : 'text-primary',
        )}
        title={commit.subject}
      >
        {commit.subject}
      </span>
      {refPlacement === 'after-subject' && badges}
    </>
  )
  const showRowMenu = onOpenMenu !== undefined && variant === 'list'
  const trailing = trailingSlot ?? (
    <HistoryCommitTime
      authoredAt={commit.authoredAt}
      language={language}
      className={authorSlot ? 'w-[calc(64px*var(--ui-scale))]' : undefined}
    />
  )

  return (
    <div
      data-history-row={commit.oid}
      data-selected={selected || undefined}
      data-selected-prev={(selected && selectedPrev) || undefined}
      data-selected-next={(selected && selectedNext) || undefined}
      data-striped={striped || undefined}
      data-actions={actionsOpen || undefined}
      data-search-dim={dimmed || undefined}
      data-search-match={activeMatch || undefined}
      onPointerEnter={showRowMenu ? armActions : undefined}
      onPointerDown={showRowMenu ? armActions : undefined}
      onFocus={showRowMenu ? armActions : undefined}
      onContextMenu={onContextMenu ? handleContextMenu : undefined}
      style={variant === 'list' ? { ...style, paddingInlineStart: graphWidth } : style}
      className={cn(
        'kg-row w-full transition-opacity duration-(--duration-fast) motion-reduce:transition-none',
        variant === 'table' && 'gap-0 rounded-none px-0',
        dimmed && 'opacity-35',
      )}
    >
      <GitRowMain
        ref={setRef}
        role="option"
        tabIndex={tabIndex}
        aria-label={rowAriaLabel}
        aria-selected={selected}
        aria-expanded={variant === 'list' ? expanded : undefined}
        aria-setsize={totalCount}
        aria-posinset={rowIndex + 1}
        onMouseDown={handleMouseDown}
        onClick={handleClick}
        className={variant === 'table' ? 'gap-0' : undefined}
      >
        {variant === 'table' ? (
          <span
            className="kg-table__c-subject"
            style={{ order: subjectOrder, paddingInlineStart: graphWidth }}
          >
            {subjectContent}
          </span>
        ) : (
          subjectContent
        )}
        {authorSlot}
        {!showRowMenu && trailing}
      </GitRowMain>
      {showRowMenu && (
        <GitRowEnd
          slots={1}
          counts={trailing}
          actions={
            actionsMounted ? (
              <GitIconButton
                inRow
                icon={MoreHorizontalIcon}
                label={moreLabel}
                data-history-row-more={commit.oid}
                aria-haspopup="menu"
                aria-expanded={actionsOpen}
                onClick={handleOpenMore}
              />
            ) : null
          }
        />
      )}
    </div>
  )
})

export interface HistoryWipRowProps {
  label: string
  graphWidth: number
  totalCount: number
  dimmed?: boolean
  variant?: 'list' | 'table'
  subjectOrder?: number
  tabIndex?: number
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
  subjectOrder = 0,
  tabIndex,
  style,
  registerRowRef,
  onOpenChanges,
}: HistoryWipRowProps) {
  const setRef = useCallback(
    (el: HTMLButtonElement | null) => registerRowRef?.(HISTORY_WIP_OID, el),
    [registerRowRef],
  )
  return (
    <div
      data-history-row={HISTORY_WIP_OID}
      data-history-wip=""
      data-search-dim={dimmed || undefined}
      style={variant === 'list' ? { ...style, paddingInlineStart: graphWidth } : style}
      className={cn(
        'kg-row w-full transition-opacity duration-(--duration-fast) motion-reduce:transition-none',
        variant === 'table' && 'gap-0 rounded-none px-0',
        dimmed && 'opacity-35',
      )}
    >
      <GitRowMain
        ref={setRef}
        role="option"
        tabIndex={tabIndex}
        aria-selected={false}
        aria-setsize={totalCount}
        aria-posinset={1}
        onClick={onOpenChanges}
        className={variant === 'table' ? 'gap-0' : undefined}
      >
        {variant === 'table' ? (
          <span
            className="kg-table__c-subject"
            style={{ order: subjectOrder, paddingInlineStart: graphWidth }}
          >
            <span className="min-w-0 truncate text-control text-primary">{label}</span>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-control text-primary">{label}</span>
        )}
      </GitRowMain>
    </div>
  )
})
