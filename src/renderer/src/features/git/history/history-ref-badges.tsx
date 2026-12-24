import { memo, useMemo } from 'react'
import { CloudIcon, GitBranchIcon, GitCommitIcon, Tag01Icon } from '@hugeicons/core-free-icons'
import type { BranchGraphRef } from '@shared/git'
import {
  selectVisibleHistoryRefs,
  type HistoryScope,
  type VisibleHistoryRef,
} from '@shared/git-history-graph'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'

export interface HistoryRefBadgesProps {
  refs: readonly BranchGraphRef[]
  scope: HistoryScope
  shortOid: string
  remotes?: readonly string[]
  /** Maximum labels shown before folding extras into `+N`. Defaults to 2. */
  maxVisible?: number
  className?: string
}

/**
 * Compact branch and tag labels for a History row:
 * - Current branch: the only blue label (`--primary-hover-from` / `--primary-foreground`)
 * - Other local branches: neutral gray fill (`--git-select-idle`)
 * - Remote-only branches: outlined with a small cloud icon (`--git-button-line`)
 * - Tags: no fill, tag icon
 * - Overflow: current branch stays visible and remaining labels collapse into `+N`
 */
export const HistoryRefBadges = memo(function HistoryRefBadges({
  refs,
  scope,
  shortOid,
  remotes,
  maxVisible = 2,
  className,
}: HistoryRefBadgesProps) {
  const { visible, overflowCount, overflowTitle } = useMemo(
    () => selectVisibleHistoryRefs(refs, { scope, shortOid, remotes, maxVisible }),
    [refs, scope, shortOid, remotes, maxVisible],
  )

  if (visible.length === 0 && overflowCount === 0) return null

  return (
    <span className={cn('inline-flex min-w-0 shrink-0 items-center gap-1', className)}>
      {visible.map((badge) => (
        <HistoryRefBadge key={badge.key} badge={badge} />
      ))}
      {overflowCount > 0 && (
        <span
          data-history-ref-overflow=""
          title={overflowTitle}
          className="shrink-0 text-caption leading-none font-medium text-tertiary tabular"
        >
          +{overflowCount}
        </span>
      )}
    </span>
  )
})

const HistoryRefBadge = memo(function HistoryRefBadge({ badge }: { badge: VisibleHistoryRef }) {
  const icon =
    badge.kind === 'tag'
      ? Tag01Icon
      : badge.kind === 'remote'
        ? CloudIcon
        : badge.kind === 'head'
          ? GitCommitIcon
          : GitBranchIcon
  const iconSize = badge.kind === 'remote' || badge.kind === 'tag' ? 12 : 11

  return (
    <span
      data-history-ref={badge.title}
      data-ref-kind={badge.kind}
      data-ref-current={badge.current || undefined}
      title={badge.title}
      className={cn(
        'inline-flex h-4 max-w-34 min-w-0 shrink-0 items-center gap-0.75 rounded-sm text-caption leading-none font-medium whitespace-nowrap',
        badge.current
          ? 'bg-(--primary-hover-from) pr-1.25 pl-1 text-(--primary-foreground)'
          : badge.kind === 'remote'
            ? 'pr-1.25 pl-1 text-tertiary ring-1 ring-inset ring-(--git-button-line)'
            : badge.kind === 'tag'
              ? 'px-0.5 text-tertiary'
              : 'bg-(--git-select-idle) pr-1.25 pl-1 text-secondary',
      )}
    >
      <Glyph
        icon={icon}
        size={iconSize}
        className={cn('shrink-0', badge.kind === 'remote' && 'opacity-75')}
      />
      <span className="min-w-0 truncate">{badge.label}</span>
    </span>
  )
})
