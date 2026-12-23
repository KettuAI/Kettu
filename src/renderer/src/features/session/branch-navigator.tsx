import { useCallback, useEffect, useState } from 'react'
import { GlideList } from '@renderer/components/glide-list'
import { Alert02Icon, GitBranchIcon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { SessionBranchesResult, SessionBranchNode, SessionSummary } from '@shared/agent-host'
import type { SessionView } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { cn } from '@renderer/lib/utils'
import { useHeaderChip } from './header-chip'
import {
  fetchSessionBranches,
  formatBranchTime,
  switchSessionBranch,
  type BranchSwitchBlockReason,
} from './branch-navigator-model'
import { useBranchNavigatorState, type BranchNavigatorState } from './session-header-hooks'

/** Max visual nesting depth for indentation inside the branch list. */
const MAX_INDENT_DEPTH = 4

function blockedMessage(t: TFunction<'session'>, reason: BranchSwitchBlockReason): string {
  switch (reason) {
    case 'running':
      return t('branches.blockedRunning')
    case 'starting':
      return t('branches.blockedStarting')
    case 'rewound':
      return t('branches.blockedRewound')
    case 'archived':
      return t('branches.blockedArchived')
  }
}

function previewText(t: TFunction<'session'>, node: SessionBranchNode): string {
  if (node.preview) return node.preview
  return t(`branches.fallback.${node.previewRole}`)
}

/**
 * Header entry for browsing and switching native branches inside a single Pi session.
 * Renders nothing for harnesses without `capabilities.branches` (e.g. Claude Code, Codex, OpenCode).
 */
export function BranchNavigator({
  summary,
  session,
  archived,
  state: providedState,
}: {
  summary: SessionSummary
  session: SessionView | undefined
  archived: boolean
  state?: BranchNavigatorState
}) {
  const { t } = useTranslation('session')
  const ownState = useBranchNavigatorState(summary, session, archived, providedState === undefined)
  const branchState = providedState ?? ownState
  const chip = useHeaderChip()
  const [open, setOpen] = useState(false)

  if (!branchState.supported) return null

  const { data, branchCount, hasBranches, blocked, setData } = branchState
  const tooltipText =
    blocked !== null
      ? blockedMessage(t, blocked)
      : hasBranches
        ? t('branches.triggerCount', { count: branchCount })
        : t('branches.triggerLabel')

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={chip(
                <button
                  type="button"
                  aria-label={blocked !== null ? t('branches.triggerLocked') : tooltipText}
                  data-locked={blocked !== null ? '' : undefined}
                  data-testid="session-branches-trigger"
                  className="ks-chip ks-branch-chip"
                >
                  <Icon icon={GitBranchIcon} size={14} />
                  {hasBranches && (
                    <>
                      <span className="ks-chip__text ks-chip__full tabular">
                        {t('branches.triggerCount', { count: branchCount })}
                      </span>
                      <span aria-hidden className="ks-chip__num ks-chip__short tabular">
                        {branchCount}
                      </span>
                    </>
                  )}
                </button>,
                {
                  id: 'branches',
                  label: tooltipText,
                  tone: blocked !== null ? 'locked' : undefined,
                  count: hasBranches ? String(branchCount) : undefined,
                },
                (size = 14) => (
                  <Icon icon={GitBranchIcon} size={size} />
                ),
              )}
            />
          }
        />
        <TooltipContent>{tooltipText}</TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="ks-branch-pop w-[calc(360px*var(--ui-scale))] max-w-[min(400px*var(--ui-scale),calc(100vw-24px))] gap-0 overflow-hidden p-0"
      >
        {open && (
          <BranchNavigatorPopoverContent
            summary={summary}
            initialData={data}
            blocked={blocked}
            onUpdated={setData}
            onClose={() => setOpen(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

/** Mounted only while open so fresh branch state is loaded on demand and errors stay scoped. */
export function BranchNavigatorPopoverContent({
  summary,
  initialData,
  blocked,
  onUpdated,
  onClose,
}: {
  summary: Pick<SessionSummary, 'id' | 'projectPath'>
  initialData: SessionBranchesResult | null
  blocked: BranchSwitchBlockReason | null
  onUpdated: (data: SessionBranchesResult) => void
  onClose: () => void
}) {
  const { t } = useTranslation('session')
  const locale = currentLocale()
  const [data, setData] = useState<SessionBranchesResult | null>(initialData)
  const [loading, setLoading] = useState(initialData === null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [switchingId, setSwitchingId] = useState<string | null>(null)
  const [switchError, setSwitchError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoadError(null)
    setLoading((prev) => prev || data === null)
    try {
      const next = await fetchSessionBranches(summary)
      setData(next)
      onUpdated(next)
    } catch (error) {
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by session identity
  }, [summary.id, summary.projectPath, onUpdated])

  useEffect(() => {
    let cancelled = false
    void fetchSessionBranches(summary)
      .then((next) => {
        if (cancelled) return
        setData(next)
        setLoadError(null)
        onUpdated(next)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setLoadError(errorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetch on mount / session change
  }, [summary.id, summary.projectPath])

  const handleSelect = async (node: SessionBranchNode) => {
    if (blocked !== null || switchingId !== null || node.isCurrent) return
    setSwitchError(null)
    setSwitchingId(node.id)
    try {
      const next = await switchSessionBranch(summary, node.id)
      setData(next)
      onUpdated(next)
      onClose()
    } catch (error) {
      setSwitchError(errorMessage(error))
    } finally {
      setSwitchingId(null)
    }
  }

  const blockedText = blocked !== null ? blockedMessage(t, blocked) : null
  const nodes = data?.nodes ?? []

  return (
    <div className="ks-branch" data-testid="session-branches-popover">
      <div className="ks-branch__head">
        <div className="ks-branch__title-row">
          <Icon icon={GitBranchIcon} size={13} />
          <span className="ks-branch__title">{t('branches.title')}</span>
          {data && data.branchCount > 0 && (
            <span className="ks-branch__count tabular">
              {t('branches.triggerCount', { count: data.branchCount })}
            </span>
          )}
          {switchingId !== null && (
            <span className="ks-branch__switching" role="status">
              <Spinner className="size-3" />
              <span>{t('branches.switching')}</span>
            </span>
          )}
        </div>
        {blockedText && (
          <div className="ks-branch__notice" role="status" data-testid="session-branches-blocked">
            <span className="mt-0.5 grid shrink-0">
              <Icon icon={InformationCircleIcon} size={13} />
            </span>
            <span>{blockedText}</span>
          </div>
        )}
        {switchError && (
          <div className="ks-branch__error" role="alert" data-testid="session-branches-error">
            <span className="mt-0.5 grid shrink-0">
              <Icon icon={Alert02Icon} size={13} />
            </span>
            <span>{t('branches.switchFailed', { error: switchError })}</span>
          </div>
        )}
      </div>
      {loading && nodes.length === 0 ? (
        <div className="ks-branch__state" data-testid="session-branches-loading">
          <Spinner className="size-3.5" />
          <span>{t('branches.loading')}</span>
        </div>
      ) : loadError && nodes.length === 0 ? (
        <div className="ks-branch__state ks-branch__state--error" role="alert">
          <div className="ks-branch__error">
            <span className="mt-0.5 grid shrink-0">
              <Icon icon={Alert02Icon} size={13} />
            </span>
            <span>{t('branches.loadFailed', { error: loadError })}</span>
          </div>
          <Button variant="quiet" size="compact" onClick={() => void load()}>
            {t('branches.retry')}
          </Button>
        </div>
      ) : nodes.length === 0 ? (
        <div className="ks-branch__empty" data-testid="session-branches-empty">
          {t('branches.empty')}
        </div>
      ) : (
        <GlideList
          rows=".ks-branch__row:not(:disabled)"
          className="ks-branch__list"
          role="list"
          aria-label={t('branches.listLabel')}
          data-testid="session-branches-list"
        >
          {nodes.map((node) => {
            const indent = Math.min(node.depth, MAX_INDENT_DEPTH)
            const disabled = blocked !== null || switchingId !== null
            const isSwitching = switchingId === node.id
            const title = previewText(t, node)
            const time = formatBranchTime(node.timestamp, locale)
            const rowTooltip = blockedText ?? (node.isCurrent ? t('branches.currentBadge') : title)

            return (
              <div key={node.id} role="listitem">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => void handleSelect(node)}
                  aria-current={node.isCurrent ? 'true' : undefined}
                  aria-disabled={disabled ? 'true' : undefined}
                  data-current={node.isCurrent ? '' : undefined}
                  data-active-path={node.onActivePath ? '' : undefined}
                  data-testid={`session-branch-item-${node.id}`}
                  title={rowTooltip}
                  style={indent > 0 ? { paddingLeft: `${10 + indent * 14}px` } : undefined}
                  className={cn(
                    'ks-branch__row',
                    indent > 0 && 'ks-branch__row--nested',
                    disabled && !node.isCurrent && 'ks-branch__row--disabled',
                  )}
                >
                  <span className="ks-branch__node-slot" aria-hidden>
                    {isSwitching ? (
                      <Spinner className="size-3" />
                    ) : (
                      <span
                        className={cn(
                          'ks-branch__dot',
                          node.isCurrent
                            ? 'ks-branch__dot--current'
                            : node.onActivePath
                              ? 'ks-branch__dot--path'
                              : 'ks-branch__dot--other',
                        )}
                      />
                    )}
                  </span>
                  <span className="ks-branch__main">
                    <span className="ks-branch__row-top">
                      {node.label && <span className="ks-branch__label">{node.label}</span>}
                      <span className="ks-branch__row-title">{title}</span>
                      {node.isCurrent && (
                        <span className="ks-branch__badge ks-branch__badge--current">
                          {t('branches.currentBadge')}
                        </span>
                      )}
                    </span>
                    <span className="ks-branch__row-meta tabular">
                      {node.turnCount > 0 && (
                        <span>{t('branches.turns', { count: node.turnCount })}</span>
                      )}
                      {!node.isLeaf && (
                        <>
                          {node.turnCount > 0 && <span aria-hidden>&middot;</span>}
                          <span>{t('branches.forkPoint')}</span>
                        </>
                      )}
                      {time && (
                        <>
                          {(node.turnCount > 0 || !node.isLeaf) && (
                            <span aria-hidden>&middot;</span>
                          )}
                          <span>{time}</span>
                        </>
                      )}
                    </span>
                  </span>
                </button>
              </div>
            )
          })}
        </GlideList>
      )}
    </div>
  )
}
