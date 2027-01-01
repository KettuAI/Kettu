import { useEffect, type MouseEvent, type ReactNode } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SidebarMarketplaceSignal } from '@shared/marketplace-updates'
import type { PluginBadge } from '@shared/plugin-slots'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { useHasSessionDraft } from '@renderer/features/session/composer/drafts'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { formatHomeBadgeCount } from '@shared/home-inbox'
import { useOverviewNavBadge } from '@renderer/features/overview/overview-nav-badge'
import { strongestSignal } from '@renderer/features/routines/model'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { dayOf } from '@renderer/features/usage/model'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { exactCount, limitLabel, tokens } from '@renderer/lib/format'
import { LIMIT_TEXT, limitLevel, limitPercent } from '@renderer/lib/plan-limit'
import { formatShortcut } from '@renderer/lib/platform'
import { accountAgents, tightestAccountOf } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { loadToday, useUsageStore } from '@renderer/stores/usage'
import { usePlanReadings } from '@renderer/stores/agents'
import { useActiveHostId, useShownHostAgents } from '@renderer/stores/window-host'
import { costText } from './usage-row'

// What the sidebar menu's rows end with: New session's shortcut, and the Routines and Usage marks.

/** Draws what depends on a draft, so the draft's first character renders that and not the shell. */
export function DraftHeld({
  draftKey,
  children,
}: {
  draftKey: string
  children: (drafted: boolean) => ReactNode
}): ReactNode {
  return children(useHasSessionDraft(draftKey))
}

export interface OverviewNumbers {
  overviewWaiting: number
  overviewUnread: number
}

/** Draws what shows Overview's numbers, so a change of one renders that and not the shell. */
export function OverviewHeld({
  children,
}: {
  children: (numbers: OverviewNumbers) => ReactNode
}): ReactNode {
  const { waiting, unread } = useOverviewNavBadge()
  return children({ overviewWaiting: waiting, overviewUnread: unread })
}

/**
 * Inbox nav row end: orange count pill for unfinished hand-offs, else quiet 7px blue dot when
 * unread messages exist; nothing when all caught up.
 */
export function OverviewBadge({ waiting, unread = 0 }: { waiting: number; unread?: number }) {
  const { t } = useTranslation('overview')
  if (waiting > 0) {
    const label = t('badge.waiting', { count: waiting })
    return (
      <>
        <span className="kettu-overview-badge__pill" title={label}>
          {formatHomeBadgeCount(waiting)}
        </span>
        <span aria-hidden className="kettu-overview-badge__dot" />
      </>
    )
  }
  if (unread > 0) {
    const label = t('badge.unread', { count: unread })
    return (
      <span className="kettu-market-signal__slot" title={label} aria-label={label}>
        <span aria-hidden className="kettu-market-signal__dot" />
      </span>
    )
  }
  return null
}

/** What a plugin's script put on its page: a number, or a dot for something new without one. */
export function PluginBadgeMark({ badge }: { badge: PluginBadge }) {
  const { t } = useTranslation('sidebar')
  if (badge !== true) {
    return (
      <span className="ui-as-side__count" title={badge.toLocaleString()}>
        {badge > 999 ? '999+' : badge}
      </span>
    )
  }
  const label = t('nav.pluginNew')
  return (
    <span className="kettu-market-signal__slot" title={label} aria-label={label}>
      <span aria-hidden className="kettu-market-signal__dot" />
    </span>
  )
}

/**
 * Marketplace nav row end (dual-tier):
 * - Fox-orange count pill when blocking/review items exist (`attention`)
 * - Single quiet 7px Kettu-blue dot when only routine updates are available (`updates`)
 * When `onClick` is supplied, clicking the badge directly jumps to local Installed › Pending
 * without affecting the row body's state-restoring click behavior.
 */
export function MarketplaceSignalMark({
  signal,
  onClick,
}: {
  signal: SidebarMarketplaceSignal
  onClick?: () => void
}) {
  const { t } = useTranslation('sidebar')
  if (!signal) return null
  const handleClick = onClick
    ? (event: MouseEvent<HTMLSpanElement>) => {
        event.stopPropagation()
        event.preventDefault()
        onClick()
      }
    : undefined
  if (signal.kind === 'attention') {
    const label = t('nav.marketplaceAttention', { count: signal.count })
    return (
      <>
        <span
          className="kettu-overview-badge__pill"
          data-clickable={onClick ? '' : undefined}
          title={label}
          aria-label={label}
          onClick={handleClick}
        >
          {formatHomeBadgeCount(signal.count)}
        </span>
        <span aria-hidden className="kettu-overview-badge__dot" />
      </>
    )
  }
  const label = t('nav.marketplaceUpdates', { count: signal.count })
  return (
    <span
      className="kettu-market-signal__slot"
      data-clickable={onClick ? '' : undefined}
      title={label}
      aria-label={label}
      onClick={handleClick}
    >
      <span aria-hidden className="kettu-market-signal__dot" />
    </span>
  )
}

/**
 * 侧边栏条目右侧实时运行状态标记：脉冲圆点 + 实时运行计数。
 * 在折叠窄轨（data-rail）导航行上自动收拢为右上角 6px 脉冲运行圆点。
 */
export function SidebarRunningPill({
  count,
  label,
  railDot = false,
  className,
}: {
  count: number
  label: string
  railDot?: boolean
  className?: string
}) {
  if (count <= 0) return null
  return (
    <>
      <span
        className={cn('kettu-nav-running', className)}
        title={label}
        aria-label={label}
        data-running-count={count}
      >
        <span aria-hidden className="kettu-nav-running__dot" />
        <span className="kettu-nav-running__count">{formatHomeBadgeCount(count)}</span>
      </span>
      {railDot && <span aria-hidden className="kettu-nav-running__rail-dot" />}
    </>
  )
}

/** 定时任务导航行右侧状态标：等待审批计数最高优，实时运行态显示脉冲圆点+计数，兼顾失败与未读提示。 */
export function RoutineSignalMark({
  signal,
  runningCount = 0,
}: {
  signal: NonNullable<ReturnType<typeof strongestSignal>>
  runningCount?: number
}) {
  const { t: tr } = useTranslation('routines')
  const runningLabel = runningCount > 0 ? tr('signal.running', { count: runningCount }) : ''
  if (signal.kind === 'waiting') {
    return (
      <span className="ml-auto inline-flex shrink-0 items-center gap-1.5">
        {runningCount > 0 && (
          <SidebarRunningPill count={runningCount} label={runningLabel} className="ml-0" />
        )}
        <span
          aria-hidden
          className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-attention px-1 text-[calc(11px*var(--ui-scale))] leading-none font-semibold text-attention-foreground tabular"
        >
          {formatHomeBadgeCount(signal.count)}
        </span>
      </span>
    )
  }
  if (runningCount > 0) {
    return (
      <span className="ml-auto inline-flex shrink-0 items-center gap-1">
        {signal.kind === 'failed' && (
          <span aria-hidden className="grid size-4 shrink-0 place-items-center">
            <Glyph icon={Alert02Icon} size={14} className="text-danger" />
          </span>
        )}
        <SidebarRunningPill count={runningCount} label={runningLabel} railDot className="ml-0" />
      </span>
    )
  }
  return (
    <span aria-hidden className="ml-auto grid size-4 shrink-0 place-items-center">
      {signal.kind === 'failed' ? (
        <Glyph icon={Alert02Icon} size={14} className="text-danger" />
      ) : signal.kind === 'running' ? (
        <TurnDots phase="working" />
      ) : (
        <span className="size-[calc(var(--status-dot-size)+1px)] rounded-(--status-dot-radius) bg-current text-tertiary" />
      )}
    </span>
  )
}

const RD_NAV_SIGNAL =
  'k-rd-nav-signal ml-auto inline-flex shrink-0 items-center gap-1.5 text-[calc(12px*var(--ui-scale))] font-normal text-tertiary tabular-nums'

/** Remote Desktop nav row end: agent nine-dot matrix > live green dot > paused hollow ring. */
export function RemoteDesktopSignalMark({
  liveCount,
  pausedCount,
  agentCount,
}: {
  liveCount: number
  pausedCount: number
  agentCount: number
}) {
  const { t } = useTranslation('remoteDesktop')
  const total = liveCount + pausedCount
  if (agentCount > 0) {
    const label = t('hub.nav.agentActive', { count: agentCount })
    return (
      <span className={RD_NAV_SIGNAL} title={label} aria-label={label}>
        <TurnDots phase="working" />
        <span>{Math.max(total, agentCount)}</span>
      </span>
    )
  }
  if (liveCount > 0) {
    const label = t('hub.nav.liveCount', { count: liveCount })
    return (
      <span className={RD_NAV_SIGNAL} title={label} aria-label={label}>
        <span aria-hidden className="size-1.5 rounded-full bg-success" />
        <span>{total}</span>
      </span>
    )
  }
  if (pausedCount > 0) {
    const label = t('hub.nav.pausedCount', { count: pausedCount })
    return (
      <span className={RD_NAV_SIGNAL} title={label} aria-label={label}>
        <span aria-hidden className="size-1.5 rounded-full ring-[1.5px] ring-success" />
        <span>{pausedCount}</span>
      </span>
    )
  }
  return null
}

const ROW_END =
  'ml-auto shrink-0 text-[calc(12px*var(--ui-scale))] font-normal text-(--faint) tabular-nums'

/** A row's shortcut, a hint for the eye; the shortcut sheet lists it for everyone. */
export function NavShortcut({ keys, formatted }: { keys?: string; formatted?: string }) {
  const text = formatted ?? (keys ? formatShortcut(keys) : '')
  if (!text) return null
  return (
    <kbd aria-hidden className={cn('kettu-nav-shortcut font-sans phone:hidden', ROW_END)}>
      {text}
    </kbd>
  )
}

/** Unsent draft pill replacing the trailing shortcut on the global New session nav row. */
export function NavDraftPill({ active = false }: { active?: boolean }) {
  const { t } = useTranslation('sidebar')
  return (
    <span
      data-nav-draft-cue=""
      data-surface={active ? '' : undefined}
      className="kettu-draft-tag ml-auto"
    >
      {t('row.draft')}
    </span>
  )
}

export function TodayTokens() {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const today = useUsageStore((s) => s.today)
  const day = dayOf(useNow())
  // A new day starts from nothing, whether or not a turn ends to say so.
  useEffect(() => void loadToday(), [day])
  // Quiet until there is something to count.
  if (!today) return null
  const formatted = tokens(today, tokenUnit)
  return (
    <span className={ROW_END} title={exactCount(today)}>
      <span aria-hidden>{formatted}</span>
      <span className="sr-only">{t('nav.today', { tokens: formatted })}</span>
    </span>
  )
}

export function TodayCost() {
  const { t } = useTranslation('usage')
  const cost = useUsageStore((s) => s.todayCost)
  const day = dayOf(useNow())
  // A new day starts from nothing, whether or not a turn ends to say so.
  useEffect(() => void loadToday(), [day])
  const text = costText(cost)
  // Quiet until there is something to show.
  if (!text) return null
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={ROW_END} />} delay={700}>
        <span aria-hidden>{text}</span>
        <span className="sr-only">{t('nav.todayCost', { cost: text })}</span>
      </TooltipTrigger>
      <TooltipContent>{t('nav.costEstimate')}</TooltipContent>
    </Tooltip>
  )
}

/** The tightest limit of the window's hosts' accounts, each at its newest reading. */
export function TightestLimit() {
  const { t } = useTranslation('usage')
  const view = useLimitView()
  const activeHost = useActiveHostId()
  const accounts = accountAgents(useShownHostAgents(), usePlanReadings())
  const tightest = tightestAccountOf(accounts, useNow(), activeHost)
  if (!tightest) return null
  const {
    account: { agent, hostId, name },
    limit,
  } = tightest
  const percent = `${limitPercent(limit, view) ?? 0}%`
  const level = limitLevel(limit)
  return (
    <span
      className={cn(
        'ml-auto flex min-w-0 shrink-0 items-center gap-1 text-[calc(12px*var(--ui-scale))] font-normal tabular-nums [--agent-dot-ring:var(--bg-sidebar)]',
        level === 'ok' ? 'text-(--faint)' : LIMIT_TEXT[level],
      )}
    >
      <AgentMark agent={agent.id} size={12} hostId={hostId} />
      <span aria-hidden className="truncate">
        {t(view === 'left' ? 'nav.limitShortLeft' : 'nav.limitShort', {
          limit: limitLabel(limit),
          percent,
        })}
      </span>
      <span className="sr-only">
        {t(view === 'left' ? 'nav.limitLeft' : 'nav.limit', {
          agent: name,
          limit: limitLabel(limit),
          percent,
        })}
      </span>
    </span>
  )
}
