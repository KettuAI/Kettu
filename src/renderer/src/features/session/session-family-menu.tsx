import { useEffect, useId, useMemo, useState } from 'react'
import { GlideList } from '@renderer/components/glide-list'
import {
  Alert02Icon,
  Archive03Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  InformationCircleIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionUsage } from '@shared/thread'
import { archiveCompletedSubsessions, unarchiveSession } from '@renderer/app/actions'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { backToSession, openSessionHome } from '@renderer/features/bots/open-bot-chat'
import { Glyph } from '@renderer/features/shell/glyph'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { exactCount, money, shortAgo, tokens } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { setFamilyFinishedExpanded, useViewStore } from '@renderer/stores/view'
import { useHeaderChip } from './header-chip'
import { SUBAGENT_ICON } from './subagent/icon'
import { BackgroundDots, TurnDots } from './turn-dots'
import {
  FINISHED_FILTER_THRESHOLD,
  FINISHED_PAGE_SIZE,
  archivableFinishedCount,
  currentAndAncestorIds,
  familyCostRollupSubtitle,
  familyEstimatedCostNotes,
  familyRollupNotice,
  fetchFamilyUsages,
  filterFinishedSubagents,
  formatFamilyCostTotals,
  formatMemberCost,
  formatMemberUsageTooltip,
  hasKnownCost,
  hasKnownTokens,
  isFinishedSubagent,
  mergeFamilyUsageSources,
  paginateFinishedSubagents,
  partitionFamilyMembers,
  rollupFamilyUsage,
  selectFamilyMember,
  summarizeFamilyTrigger,
  type FamilyActivity,
  type FamilyMemberStatus,
  type FamilyTriggerSummary,
  type MemberUsageState,
  type SessionFamily,
  type SessionFamilyMember,
} from './session-family-model'

/** Max visual nesting depth for indentation inside the family list. */
const MAX_INDENT_DEPTH = 3

function parentChipText(t: TFunction<'session'>, summary: FamilyTriggerSummary): string {
  switch (summary.tone) {
    case 'waiting':
      return t('sessionFamily.activity.waiting', { count: summary.primaryCount })
    case 'running':
      return t('sessionFamily.activity.running', { count: summary.primaryCount })
    case 'background':
      return t('sessionFamily.activity.active', { count: summary.primaryCount })
    case 'error':
      return t('sessionFamily.activity.error', { count: summary.primaryCount })
    case 'subagents':
      return t('sessionFamily.subagentCount', { count: summary.primaryCount })
    case 'default':
      return t('sessionFamily.subSessionCount', { count: summary.primaryCount })
  }
}

/**
 * Header entry for a session family:
 * - `crumb` (when viewing a child/sub-session): replaces the parent crumb at the start of the top
 *   bar, keeping the parent icon and title with a chevron, followed by `/`; a back arrow when narrow.
 * - `chip` (when viewing the root/parent session with children): the sub-sessions' icon and count at
 *   the right of the bar, which open the same navigation and family usage rollup popover.
 */
export function SessionFamilyMenu({
  family,
  variant,
}: {
  family: SessionFamily
  variant: 'crumb' | 'chip'
}) {
  const { t } = useTranslation('session')
  const chip = useHeaderChip()
  const [open, setOpen] = useState(false)

  const parent = family.parent
  const parentHostId = parent ? hostOfSession(parent) : null
  const parentDot = useAgentDot(parent?.origin === 'subagent' ? parent.agentId : null, parentHostId)
  const parentTitle = parent ? sessionTitle(parent) : ''
  const triggerSummary = useMemo(() => summarizeFamilyTrigger(family), [family])
  const chipText = parentChipText(t, triggerSummary)
  const hasActiveChipTone =
    triggerSummary.tone === 'waiting' ||
    triggerSummary.tone === 'running' ||
    triggerSummary.tone === 'background' ||
    triggerSummary.tone === 'error'
  // Only what asks for the user is written out; otherwise the dot says it beside the count.
  const asks = triggerSummary.tone === 'waiting' || triggerSummary.tone === 'error'
  const count = !asks
    ? String(triggerSummary.totalCount)
    : triggerSummary.showSubduedTotal
      ? t('sessionFamily.memberCount', { count: triggerSummary.totalCount })
      : undefined
  const chipIcon = (size = 14) => (
    <span aria-hidden className="ks-chip__icon">
      <Icon icon={SUBAGENT_ICON} size={size} />
      {hasActiveChipTone && (
        <span
          data-kettu-slot="status-dot"
          data-status={triggerSummary.tone}
          className="ks-chip__dot"
          data-tone={triggerSummary.tone}
        />
      )}
    </span>
  )
  const triggerLabel = parent
    ? t('sessionFamily.triggerChild', { title: parentTitle, count: family.members.length })
    : hasActiveChipTone
      ? t('sessionFamily.triggerParentActive', { status: chipText, count: family.childCount })
      : t('sessionFamily.triggerParent', { count: family.childCount })

  const trigger =
    variant === 'crumb' && parent ? (
      <Button
        variant="quiet"
        size="compact"
        aria-label={triggerLabel}
        title={triggerLabel}
        data-testid="session-family-trigger"
        className="ks-crumb ks-family-trigger h-6.5 min-w-24 shrink-1000 justify-start gap-1.5 pr-1.5 pl-1.5 font-normal"
      >
        {/* A narrow bar keeps only a way back; the parent's mark and title come back with room. */}
        <span aria-hidden className="ks-crumb__back">
          <Glyph icon={ArrowLeft01Icon} size={14} />
        </span>
        <span className="ks-crumb__mark">
          {parent.origin === 'subagent' ? (
            <AgentDotWrap color={parentDot} size={14}>
              <Glyph icon={SUBAGENT_ICON} size={14} className="shrink-0" />
            </AgentDotWrap>
          ) : (
            <AgentMark
              agent={parent.agentId}
              size={14}
              hostId={parentHostId}
              className="shrink-0"
            />
          )}
        </span>
        <span className="ks-crumb__label min-w-0 max-w-40 truncate">{parentTitle}</span>
        <span aria-hidden className="ks-crumb__label inline-flex shrink-0 items-center">
          <Glyph icon={ArrowDown01Icon} size={12} className="shrink-0" />
        </span>
      </Button>
    ) : (
      chip(
        <button
          type="button"
          aria-label={triggerLabel}
          title={triggerLabel}
          data-testid="session-family-trigger"
          className={cn(
            'ks-chip ks-family-chip',
            triggerSummary.tone === 'waiting' && 'ks-family-chip--waiting',
            triggerSummary.tone === 'error' && 'ks-family-chip--error',
          )}
        >
          {chipIcon()}
          {asks ? (
            <>
              <span className="ks-chip__text">{chipText}</span>
              {count && (
                <span aria-hidden className="ks-chip__dim tabular">
                  {count}
                </span>
              )}
            </>
          ) : (
            <span aria-hidden className="ks-chip__num tabular">
              {count}
            </span>
          )}
        </button>,
        {
          id: 'family',
          label: triggerLabel,
          tone: hasActiveChipTone ? triggerSummary.tone : undefined,
          text: asks ? chipText : undefined,
          count,
        },
        chipIcon,
      )
    )

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={trigger} />
        <PopoverContent
          align={variant === 'chip' ? 'end' : 'start'}
          sideOffset={8}
          className="ks-family-pop w-[calc(368px*var(--ui-scale))] max-w-[min(400px*var(--ui-scale),calc(100vw-24px))] gap-0 overflow-hidden p-0"
        >
          {open && <SessionFamilyPopoverContent family={family} onClose={() => setOpen(false)} />}
        </PopoverContent>
      </Popover>
      {variant === 'crumb' && parent && (
        <span aria-hidden className="mx-1.5 shrink-0 text-ui text-border-strong">
          /
        </span>
      )}
    </>
  )
}

/** Mounted only while the popover is open so usage queries stay lazy and zero-cost at rest. */
export function SessionFamilyPopoverContent({
  family,
  onClose,
  initialFinishedExpanded,
  initialFilterQuery = '',
}: {
  family: SessionFamily
  onClose: () => void
  initialFinishedExpanded?: boolean
  initialFilterQuery?: string
}) {
  const { t } = useTranslation('session')
  const tokenUnit = useTokenUnit()
  const finishedPanelId = useId()
  const parentId = family.root.id
  const storedFinishedExpanded = useViewStore((s) => s.familyFinishedExpanded[parentId] === true)
  const [localFinishedExpanded, setLocalFinishedExpanded] = useState<boolean | undefined>(
    initialFinishedExpanded,
  )
  const finishedExpanded = localFinishedExpanded ?? storedFinishedExpanded
  const [filterQuery, setFilterQuery] = useState(initialFilterQuery)
  const [visibleFinished, setVisibleFinished] = useState(FINISHED_PAGE_SIZE)
  const [archiving, setArchiving] = useState(false)

  const memberIds = useMemo(() => family.members.map((m) => m.summary.id), [family.members])
  const fetchKey = useMemo(
    () => family.members.map((m) => `${m.summary.id}:${m.summary.updatedAt}`).join('|'),
    [family.members],
  )

  const partition = useMemo(() => partitionFamilyMembers(family.members), [family.members])
  const archivableCount = useMemo(
    () => (family.root.archivedAt !== null ? 0 : archivableFinishedCount(partition.finished)),
    [family.root.archivedAt, partition.finished],
  )
  const showFinishedFilter = partition.finished.length > FINISHED_FILTER_THRESHOLD
  const filteredFinished = useMemo(
    () =>
      showFinishedFilter
        ? filterFinishedSubagents(partition.finished, filterQuery, sessionTitle)
        : partition.finished,
    [showFinishedFilter, partition.finished, filterQuery],
  )
  const { visible: visibleFinishedMembers, remainingCount } = useMemo(
    () => paginateFinishedSubagents(filteredFinished, visibleFinished),
    [filteredFinished, visibleFinished],
  )

  const toggleFinished = () => {
    const next = !finishedExpanded
    if (!next) {
      setFilterQuery('')
      setVisibleFinished(FINISHED_PAGE_SIZE)
    }
    if (localFinishedExpanded !== undefined) {
      setLocalFinishedExpanded(next)
    }
    setFamilyFinishedExpanded(parentId, next)
  }

  const handleArchiveAll = async () => {
    if (archiving) return
    setArchiving(true)
    try {
      const excludeIds = currentAndAncestorIds(family)
      const excludedSet = new Set(excludeIds)
      const candidateIds = partition.finished
        .filter(
          (member) =>
            member.summary.archivedAt === null &&
            member.summary.origin !== 'subagent' &&
            member.summary.origin !== 'bot_main' &&
            !excludedSet.has(member.summary.id),
        )
        .map((member) => member.summary.id)
      const { archived, skippedForTerminals } = await archiveCompletedSubsessions(parentId, {
        includeFailed: true,
        excludeIds,
        candidateIds,
      })
      if (archived.length === 0) {
        if (skippedForTerminals > 0) {
          toast(
            t('sessionFamily.finished.skippedOnly', { count: skippedForTerminals }),
            undefined,
            { tone: 'warning' },
          )
        }
        return
      }
      const archivedIds = archived.map((item) => item.id)
      const message =
        skippedForTerminals > 0
          ? t('sessionFamily.finished.archivedWithSkipped', {
              count: archivedIds.length,
              skipped: skippedForTerminals,
            })
          : t('sessionFamily.finished.archived', { count: archivedIds.length })
      toast(
        message,
        {
          label: t('sessionFamily.finished.undo'),
          onClick: () => {
            void Promise.allSettled(archivedIds.map((id) => unarchiveSession(id))).then(
              (results) => {
                const failed = results.find(
                  (result): result is PromiseRejectedResult => result.status === 'rejected',
                )
                if (failed) toast(errorMessage(failed.reason), undefined, { tone: 'warning' })
              },
            )
          },
        },
        skippedForTerminals > 0
          ? { icon: Archive03Icon, tone: 'warning' }
          : { icon: Archive03Icon },
      )
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setArchiving(false)
    }
  }

  // Live usages already loaded in the renderer (including the active session's streaming turns).
  const liveUsageById = useThreadsStore(
    useShallow((state) => {
      const out: Record<string, SessionUsage | null> = {}
      for (const id of memberIds) {
        const replica = state.replicas[id]
        if (replica?.status === 'ready' && replica.state) {
          out[id] = replica.state.session.usage
        }
      }
      return out
    }),
  )

  const [fetched, setFetched] = useState<{
    key: string
    byId: Record<string, MemberUsageState>
  }>({ key: '', byId: {} })

  const loading = fetched.key !== fetchKey

  useEffect(() => {
    let cancelled = false
    void fetchFamilyUsages(family.members).then((byId) => {
      if (cancelled) return
      setFetched({ key: fetchKey, byId })
    })
    return () => {
      cancelled = true
    }
  }, [family.members, fetchKey])

  const usageById = useMemo(
    () => mergeFamilyUsageSources(family.members, liveUsageById, fetched.byId, loading),
    [family.members, liveUsageById, fetched.byId, loading],
  )
  const rollup = useMemo(
    () => rollupFamilyUsage(family.members, usageById),
    [family.members, usageById],
  )
  const notice = familyRollupNotice(t, rollup)
  const costSubtitle = familyCostRollupSubtitle(t, rollup.cost)
  const estimatedNotes = familyEstimatedCostNotes(t, rollup.cost)

  return (
    <div className="ks-family" data-testid="session-family-popover">
      <div className="ks-family__head">
        <div className="ks-family__title-row">
          <span className="ks-family__title">{t('sessionFamily.title')}</span>
          <span className="ks-family__count tabular">
            {t('sessionFamily.memberCount', { count: family.members.length })}
          </span>
          <FamilyActivitySummary activity={family.activity} />
        </div>
        <div className="ks-family__rollup" data-testid="session-family-rollup">
          <div className="ks-family__metric">
            <div className="ks-family__metric-head">
              <span className="ks-family__metric-label">
                {t('sessionFamily.usage.totalTokens')}
              </span>
              {rollup.tokens.partial && (
                <span className="ks-family__tag">{t('sessionFamily.usage.partial')}</span>
              )}
            </div>
            <div
              className="ks-family__metric-value tabular"
              data-testid="family-total-tokens"
              title={rollup.tokens.total !== null ? exactCount(rollup.tokens.total) : undefined}
            >
              {rollup.loadingCount > 0 && rollup.tokens.total === null ? (
                <span className="ks-family__loading">
                  <Spinner className="size-3" />
                </span>
              ) : rollup.tokens.total !== null ? (
                tokens(rollup.tokens.total, tokenUnit)
              ) : (
                <span className="ks-family__unavailable">
                  {t('sessionFamily.usage.unavailable')}
                </span>
              )}
            </div>
            {rollup.tokens.input !== null && rollup.tokens.output !== null && (
              <div className="ks-family__metric-sub tabular">
                {t('sessionFamily.usage.ioSummary', {
                  input: tokens(rollup.tokens.input, tokenUnit),
                  output: tokens(rollup.tokens.output, tokenUnit),
                })}
              </div>
            )}
          </div>
          <div className="ks-family__metric">
            <div className="ks-family__metric-head">
              <span className="ks-family__metric-label">{t('sessionFamily.usage.totalCost')}</span>
              {rollup.cost.partial ? (
                <span className="ks-family__tag">{t('sessionFamily.usage.partial')}</span>
              ) : rollup.cost.estimatedCount > 0 ? (
                <span className="ks-family__tag">{t('sessionFamily.usage.estimatedTag')}</span>
              ) : null}
            </div>
            <div className="ks-family__metric-value tabular" data-testid="family-total-cost">
              {rollup.loadingCount > 0 && rollup.cost.totals.length === 0 ? (
                <span className="ks-family__loading">
                  <Spinner className="size-3" />
                </span>
              ) : rollup.cost.totals.length > 0 ? (
                formatFamilyCostTotals(rollup.cost.totals, money)
              ) : (
                <span className="ks-family__unavailable">
                  {t('sessionFamily.usage.unavailable')}
                </span>
              )}
            </div>
            {costSubtitle && (
              <div className="ks-family__metric-sub tabular" data-testid="family-cost-source">
                {costSubtitle}
              </div>
            )}
          </div>
        </div>
        {notice && (
          <div className="ks-family__notice" role="status" data-testid="family-usage-notice">
            <span className="mt-0.5 grid shrink-0">
              <Icon icon={rollup.errorCount > 0 ? Alert02Icon : InformationCircleIcon} size={13} />
            </span>
            <span>{notice}</span>
          </div>
        )}
      </div>
      <GlideList
        rows=".ks-family__row, .ks-family__finished-toggle, .ks-family__show-more"
        className="ks-family__list"
        data-testid="session-family-list"
      >
        <div
          className="ks-family__group"
          role="list"
          aria-label={t('sessionFamily.listLabel')}
          data-testid="session-family-primary-list"
        >
          {partition.primary.map((member) => (
            <FamilyMemberRow
              key={member.summary.id}
              member={member}
              usageState={usageById[member.summary.id] ?? { loadState: 'ready', usage: null }}
              onSelect={() =>
                selectFamilyMember(member, { onClose, back: backToSession, open: openSessionHome })
              }
            />
          ))}
        </div>
        {partition.finished.length > 0 && (
          <div className="ks-family__finished" data-testid="session-family-finished-section">
            <div className="ks-family__finished-head">
              <button
                type="button"
                className="ks-family__finished-toggle"
                aria-expanded={finishedExpanded}
                aria-controls={finishedPanelId}
                data-expanded={finishedExpanded ? '' : undefined}
                data-testid="session-family-finished-toggle"
                onClick={toggleFinished}
              >
                <span aria-hidden className="ks-family__finished-chevron">
                  <Icon icon={ArrowRight01Icon} size={12} />
                </span>
                <span className="ks-family__finished-label">
                  {t('sessionFamily.finished.title')}
                </span>
                <span className="ks-family__finished-count tabular">
                  {partition.finished.length}
                </span>
              </button>
              {archivableCount > 0 && (
                <button
                  type="button"
                  className="ks-family__finished-archive"
                  disabled={archiving}
                  data-testid="session-family-archive-all"
                  onClick={() => void handleArchiveAll()}
                >
                  {archiving ? (
                    <Spinner className="size-3" />
                  ) : (
                    <Icon icon={Archive03Icon} size={12} />
                  )}
                  <span>{t('sessionFamily.finished.archiveAll')}</span>
                </button>
              )}
            </div>
            {finishedExpanded && (
              <div
                id={finishedPanelId}
                className="ks-family__finished-panel"
                data-testid="session-family-finished-panel"
              >
                {showFinishedFilter && (
                  <div className="ks-family__finished-search">
                    <Icon icon={Search01Icon} size={12} />
                    <input
                      type="text"
                      value={filterQuery}
                      onChange={(event) => {
                        setFilterQuery(event.target.value)
                        setVisibleFinished(FINISHED_PAGE_SIZE)
                      }}
                      placeholder={t('sessionFamily.finished.filterPlaceholder')}
                      aria-label={t('sessionFamily.finished.filterLabel')}
                      data-testid="session-family-finished-filter"
                      className="ks-family__finished-input"
                    />
                    {filterQuery.length > 0 && (
                      <button
                        type="button"
                        aria-label={t('sessionFamily.finished.clearFilter')}
                        className="ks-family__finished-clear"
                        onClick={() => {
                          setFilterQuery('')
                          setVisibleFinished(FINISHED_PAGE_SIZE)
                        }}
                      >
                        <Icon icon={Cancel01Icon} size={11} />
                      </button>
                    )}
                  </div>
                )}
                {filteredFinished.length === 0 ? (
                  <div
                    className="ks-family__finished-empty"
                    data-testid="session-family-finished-empty"
                  >
                    {t('sessionFamily.finished.noMatches')}
                  </div>
                ) : (
                  <>
                    <div
                      className="ks-family__group"
                      role="list"
                      aria-label={t('sessionFamily.finished.listLabel')}
                      data-testid="session-family-finished-list"
                    >
                      {visibleFinishedMembers.map((member) => (
                        <FamilyMemberRow
                          key={member.summary.id}
                          member={member}
                          usageState={
                            usageById[member.summary.id] ?? { loadState: 'ready', usage: null }
                          }
                          inFinishedSection
                          onSelect={() =>
                            selectFamilyMember(member, {
                              onClose,
                              back: backToSession,
                              open: openSessionHome,
                            })
                          }
                        />
                      ))}
                    </div>
                    {remainingCount > 0 && (
                      <button
                        type="button"
                        className="ks-family__show-more tabular"
                        data-testid="session-family-show-more"
                        onClick={() => setVisibleFinished((prev) => prev + FINISHED_PAGE_SIZE)}
                      >
                        {t('sessionFamily.finished.showMore', { count: remainingCount })}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </GlideList>
      {estimatedNotes.estimated && (
        <div className="ks-family__foot" role="note" data-testid="family-estimated-cost-foot">
          <p className="ks-family__foot-note" data-testid="family-estimated-cost-note">
            <Icon icon={InformationCircleIcon} size={13} />
            <span>{estimatedNotes.estimated}</span>
          </p>
          {estimatedNotes.partialEstimated && (
            <p className="ks-family__foot-note" data-testid="family-partial-estimated-cost-note">
              <Icon icon={InformationCircleIcon} size={13} />
              <span>{estimatedNotes.partialEstimated}</span>
            </p>
          )}
        </div>
      )}
    </div>
  )
}

function FamilyActivitySummary({ activity }: { activity: FamilyActivity }) {
  const { t } = useTranslation('session')
  const parts: string[] = []
  if (activity.waitingCount > 0) {
    parts.push(t('sessionFamily.activity.waiting', { count: activity.waitingCount }))
  }
  const active = activity.runningCount + activity.startingCount
  if (active > 0) {
    parts.push(t('sessionFamily.activity.running', { count: active }))
  } else if (activity.backgroundCount > 0) {
    parts.push(t('sessionFamily.activity.background', { count: activity.backgroundCount }))
  }
  if (activity.errorCount > 0) {
    parts.push(t('sessionFamily.activity.error', { count: activity.errorCount }))
  }
  if (parts.length === 0) return null
  return (
    <span
      className={cn(
        'ks-family__activity tabular',
        activity.waitingCount > 0 && 'ks-family__activity--waiting',
        activity.waitingCount === 0 && activity.errorCount > 0 && 'ks-family__activity--error',
      )}
    >
      {parts.join(' \u00b7 ')}
    </span>
  )
}

function memberStatusLabel(t: TFunction<'session'>, status: FamilyMemberStatus): string {
  switch (status) {
    case 'waiting':
      return t('sessionFamily.status.waiting')
    case 'error':
      return t('sessionFamily.status.error')
    case 'auth':
      return t('sessionFamily.status.auth')
    case 'running':
      return t('sessionFamily.status.running')
    case 'background':
      return t('sessionFamily.status.background')
    case 'starting':
      return t('sessionFamily.status.starting')
    case 'unread':
      return t('sessionFamily.status.unread')
    case 'idle':
      return t('sessionFamily.status.idle')
  }
}

function MemberStatusMark({
  status,
  label,
  finishedSubagent,
}: {
  status: FamilyMemberStatus
  label: string
  finishedSubagent: boolean
}) {
  switch (status) {
    case 'waiting':
      return (
        <span
          role="img"
          aria-label={label}
          className="size-2 rounded-full bg-attention-dot shadow-[0_0_0_3px_var(--attention-halo)]"
        />
      )
    case 'error':
    case 'auth':
      return (
        <span role="img" aria-label={label} className="grid text-danger">
          <Icon icon={Alert02Icon} size={13} />
        </span>
      )
    case 'running':
      return (
        <span role="img" aria-label={label} className="grid">
          <TurnDots phase="working" />
        </span>
      )
    case 'background':
      return (
        <span role="img" aria-label={label} className="grid">
          <BackgroundDots />
        </span>
      )
    case 'starting':
      return (
        <span role="img" aria-label={label} className="grid">
          <TurnDots phase="thinking" />
        </span>
      )
    case 'unread':
      return <span role="img" aria-label={label} className="size-1.5 rounded-full bg-(--accent)" />
    case 'idle':
      if (finishedSubagent) {
        return (
          <span role="img" aria-label={label} className="ks-family__done-mark">
            <Icon icon={Tick02Icon} size={12} />
          </span>
        )
      }
      return (
        <span
          aria-hidden
          data-kettu-slot="status-dot"
          data-status="idle"
          className="ks-family__idle-dot"
        />
      )
  }
}

function FamilyMemberRow({
  member,
  usageState,
  inFinishedSection = false,
  onSelect,
}: {
  member: SessionFamilyMember
  usageState: MemberUsageState
  inFinishedSection?: boolean
  onSelect: () => void
}) {
  const { t } = useTranslation('session')
  const tokenUnit = useTokenUnit()
  const { summary, depth, isRoot, isCurrent, status } = member
  const title = sessionTitle(summary)
  const isSubagent = summary.origin === 'subagent'
  const memberHostId = hostOfSession(summary)
  const memberDot = useAgentDot(isSubagent ? summary.agentId : null, memberHostId)
  const finishedSubagent = isFinishedSubagent(member)
  const statusText = finishedSubagent
    ? t('sessionFamily.status.done')
    : (isSubagent || inFinishedSection) && status === 'error'
      ? t('sessionFamily.status.failed')
      : memberStatusLabel(t, status)
  const relativeTime =
    (inFinishedSection || (isSubagent && (finishedSubagent || status === 'error'))) &&
    Number.isFinite(summary.updatedAt) &&
    summary.updatedAt > 0
      ? shortAgo(summary.updatedAt)
      : null
  const subtitle = isSubagent
    ? t('subagent.fallbackTitle')
    : agentName(summary.agentId, hostOfSession(summary))
  const indent = inFinishedSection ? 0 : Math.min(depth, MAX_INDENT_DEPTH)

  const tokOk = usageState.loadState === 'ready' && hasKnownTokens(usageState.usage)
  const costOk = usageState.loadState === 'ready' && hasKnownCost(usageState.usage)
  const usageTitle = formatMemberUsageTooltip(t, usageState, { exactCount, money })
  // Omit repetitive "No data" labels on finished rows so long histories stay scannable
  // while keeping group-level token and cost rollups accurate across every member.
  const hideMissingUsage =
    (finishedSubagent || inFinishedSection) && usageState.loadState === 'ready' && !tokOk && !costOk

  return (
    <div role="listitem">
      <button
        type="button"
        onClick={onSelect}
        aria-current={isCurrent ? 'true' : undefined}
        data-current={isCurrent ? '' : undefined}
        data-testid={`session-family-item-${summary.id}`}
        style={indent > 0 ? { paddingLeft: `${12 + indent * 14}px` } : undefined}
        className={cn('ks-family__row', inFinishedSection && 'ks-family__row--finished')}
      >
        <span className="ks-family__icon">
          {isSubagent ? (
            <AgentDotWrap color={memberDot} size={14}>
              <Icon icon={SUBAGENT_ICON} size={14} />
            </AgentDotWrap>
          ) : (
            <AgentMark agent={summary.agentId} size={14} hostId={memberHostId} />
          )}
        </span>
        <span className="ks-family__main">
          <span className="ks-family__row-top">
            <span className="ks-family__row-title">{title}</span>
            {isRoot && (
              <span className="ks-family__badge ks-family__badge--root">
                {t('sessionFamily.parentBadge')}
              </span>
            )}
            {isCurrent && (
              <span className="ks-family__badge ks-family__badge--current">
                {t('sessionFamily.currentBadge')}
              </span>
            )}
          </span>
          <span className="ks-family__row-meta">
            {!inFinishedSection && (
              <>
                <span className="truncate">{subtitle}</span>
                <span aria-hidden>&middot;</span>
              </>
            )}
            <span
              className={cn(
                status === 'waiting' && 'text-attention',
                (status === 'error' || status === 'auth') && 'text-danger',
              )}
            >
              {statusText}
            </span>
            {relativeTime && (
              <>
                <span aria-hidden>&middot;</span>
                <span className="tabular">{relativeTime}</span>
              </>
            )}
          </span>
        </span>
        {!hideMissingUsage && (
          <span className="ks-family__usage tabular" title={usageTitle}>
            {usageState.loadState === 'loading' ? (
              <span className="ks-family__usage-missing">&hellip;</span>
            ) : usageState.loadState === 'error' ? (
              <span className="ks-family__usage-missing">
                {t('sessionFamily.usage.unavailableShort')}
              </span>
            ) : !tokOk && !costOk ? (
              <span className="ks-family__usage-missing">
                {t('sessionFamily.usage.unavailableShort')}
              </span>
            ) : (
              <>
                <span className="ks-family__usage-primary">
                  {tokOk && usageState.usage?.tokens ? (
                    tokens(usageState.usage.tokens.total, tokenUnit)
                  ) : (
                    <span className="ks-family__usage-missing">
                      {t('sessionFamily.usage.noTokensShort')}
                    </span>
                  )}
                </span>
                <span className="ks-family__usage-secondary">
                  {costOk && usageState.usage?.cost ? (
                    formatMemberCost(usageState.usage.cost, money)
                  ) : (
                    <span className="ks-family__usage-missing">
                      {t('sessionFamily.usage.noCostShort')}
                    </span>
                  )}
                </span>
              </>
            )}
          </span>
        )}
        <span className="ks-family__status-slot">
          <MemberStatusMark
            status={status}
            label={statusText}
            finishedSubagent={finishedSubagent}
          />
        </span>
      </button>
    </div>
  )
}

export type { SessionSummary }
