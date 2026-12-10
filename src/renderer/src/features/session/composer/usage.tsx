import {
  type CSSProperties,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Database02Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Timer02Icon,
} from '@hugeicons/core-free-icons'
import { Trans, useTranslation } from 'react-i18next'
import type { AgentAccount, ContextList, PlanLimit } from '@shared/agent-host'
import {
  CONTEXT_REFRESH_MS,
  type ContextDefinitionEstimate,
  type ContextEstimates,
  type ContextReport,
} from '@shared/context'
import { changedCount, type McpRunState, type SessionMcpServer } from '@shared/mcp-insight'
import {
  McpToolChangesDialog,
  McpToolChangesTag,
} from '@renderer/features/marketplace/mcp-tool-changes'
import type { LastRequest } from '@shared/model-requests'
import {
  authoritativeExpiry,
  cacheHitOf,
  knownExpiry,
  turnCacheHitOf,
  type CacheExpiry,
  type CacheHit,
  type CachePhase,
  type KnownExpiry,
  type TurnCacheTotals,
} from '@shared/prompt-cache'
import type { AgentId, SessionUsage } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { AgentColorDot, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useCacheLeft, useCachePhase } from '@renderer/features/prompt-cache/cache-phase'
import { joinPlanTier } from '@renderer/features/account/model'
import {
  barSegments,
  breakdownView,
  contextSummary,
  formatPartShare,
  showContextEstimates,
  shownUsage,
} from '@renderer/features/session/composer/context-bar'
import { PANEL } from '@renderer/features/session/entries/helpers'
import { planResetShort, usageTone, type UsageTone } from '@renderer/features/sidebar/plan-usage'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import {
  cacheCountdown,
  clockTime,
  exactCount,
  fullTime,
  limitLabel,
  limitShort,
  money,
  planAmount,
  tokens,
  windowLabel,
} from '@renderer/lib/format'
import { errorMessage, host, sessionHost } from '@renderer/lib/host'
import { limitLevel, limitPercent, shownPercent, type LimitView } from '@renderer/lib/plan-limit'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { loadContext, refreshLimits, useUsageStore } from '@renderer/stores/usage'
import {
  isBotBoardPanel,
  openMarketplace,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
import { itemKey } from '@renderer/features/marketplace/model'
import { ItemTile } from '@renderer/features/marketplace/tiles'
import { REQUESTS_ICON } from '@renderer/features/requests/icon'
import { readsModelRequests } from '@renderer/features/requests/support'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { useSessionView } from '@renderer/features/session/use-thread'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  groupPlanLimits,
  isPlanLimitStale,
  planWaveTier,
  type PlanLimitGroup,
  type PlanLimitItem,
} from './plan-limit-groups'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** The context's usage level, which colors its ring: see usageTone for the four. */
const contextTone = (share: number): UsageTone =>
  usageTone({ usedPercent: share * 100, state: 'ok' })

/** Active model's tightest non-expired plan limit: reached first, then highest used, then soonest reset. */
function activeModelLimit(limits: PlanLimit[], now: number): PlanLimit | null {
  const active = limits.filter((l) => l.resetsAt === null || l.resetsAt > now)
  if (active.length === 0) return null
  const resets = (l: PlanLimit): number => l.resetsAt ?? Infinity
  const reached = active
    .filter((l) => l.state === 'reached')
    .sort((a, b) => resets(b) - resets(a))[0]
  if (reached) return reached
  return (
    [...active].sort(
      (a, b) => (b.usedPercent ?? -1) - (a.usedPercent ?? -1) || resets(a) - resets(b),
    )[0] ?? null
  )
}

const RING_TONE = {
  // A plan limit's pie, in the color of its level (lib/plan-limit.ts).
  'limit-ok': 'text-limit-ok',
  'limit-warn': 'text-limit-warn',
  'limit-bad': 'text-limit-bad',
  muted: 'text-muted-foreground',
  low: 'text-usage-green',
  medium: 'text-usage-blue',
  high: 'text-usage-orange',
  critical: 'text-usage-red',
} as const

/**
 * A pie on a disc tinted in its color: a filling wedge, which a short arc would not be, cannot
 * read as a spinner, and the disc shows how much is left.
 */
export function Ring({
  share,
  tone,
  className,
}: {
  share: number
  tone: keyof typeof RING_TONE
  /** Its size: 16 px unless given. */
  className?: string
}) {
  // A circle stroked as wide as its diameter paints the wedge that its dash covers.
  const r = 3.75
  const c = 2 * Math.PI * r
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className={cn('size-4 shrink-0 -rotate-90', RING_TONE[tone], className)}
    >
      <circle cx="8" cy="8" r="7.5" className="fill-current opacity-(--ring-tint)" />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        strokeWidth={r * 2}
        strokeDasharray={c}
        strokeDashoffset={c * (1 - Math.min(1, Math.max(0, share)))}
        className="stroke-current transition-[stroke-dashoffset] duration-(--duration-slow) ease-out-quint"
      />
    </svg>
  )
}

/**
 * The prompt cache on the composer's tray: shows cumulative turn cache hit rate (falling back to
 * the latest request) alongside an authoritative TTL countdown when the agent reports one. Estimated
 * provider retention minimums stay inside the popover instead of putting a misleading stopwatch on
 * the tray. Clicking opens its dedicated prompt cache popover.
 */
export function CacheButton({
  cache,
  lastRequest,
  turnCache,
  running,
  used,
}: {
  cache: CacheExpiry | null
  /** Latest main-thread request, used as fallback and single-step comparison inside the popover. */
  lastRequest?: LastRequest | null
  /** Cumulative prompt cache totals across requests in the current or latest turn. */
  turnCache?: TurnCacheTotals | null
  /** A turn runs, which keeps the cache in use, so the time is not a warning yet. */
  running: boolean
  /** The context the next message reads again once the cache has expired. */
  used: number
}) {
  const { t } = useTranslation('composer')
  const timed = knownExpiry(cache)
  const authoritative = authoritativeExpiry(cache)
  const trayTimed = authoritative ?? (!lastRequest && !turnCache ? timed : null)
  const phase = useCachePhase(trayTimed)
  // 底栏通过 cacheCountdown 全程展示到秒，必须按秒订阅以保持显示精度与刷新节拍一致；
  // CacheButton 为独立叶子组件，不会触发父级 Composer 重渲染，且共享秒钟在页面隐藏时自动停表、到期后自动退订。
  const time = useCacheLeft(trayTimed?.expiresAt ?? null, cacheCountdown, true)
  const turnHit = turnCacheHitOf(turnCache)
  const lastHit = cacheHitOf(lastRequest)
  const hit = turnHit ?? lastHit
  const isTurnAggregate = turnHit !== null && turnHit.requests > 1
  const singleStepHit = isTurnAggregate ? lastHit : null

  if (trayTimed && phase) {
    const expired = phase === 'expired'
    const warn = phase === 'ending' && !running
    const ttlState = expired ? 'expired' : warn ? 'warn' : 'ok'
    const countdownText = trayTimed.estimate ? t('usage.cache.aboutShort', { time }) : (time ?? '')
    const accessibleStatus = expired
      ? t(trayTimed.estimate ? 'usage.cache.likelyExpired' : 'usage.cache.expired')
      : trayTimed.estimate
        ? t('usage.cache.about', { time })
        : (time ?? '')

    if (hit) {
      const percent = Math.round(hit.share * 100)
      const ttlLabel = expired ? t('usage.cache.expiredShort') : countdownText
      return (
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={t('usage.cache.hitTtlButton', {
                  percent,
                  status: accessibleStatus,
                })}
                data-combined=""
                data-phase={phase}
                data-tone={warn ? 'warn' : undefined}
                data-expired={expired ? '' : undefined}
                className="ui-as-tray-link kettu-tray-link--meter kettu-tray-link--cache"
              />
            }
          >
            <Glyph icon={Database02Icon} size={13} className="kettu-tray-cache__db" />
            <span className="tabular kettu-tray-cache__hit">{`${percent}%`}</span>
            <span aria-hidden className="kettu-tray-cache__sep">
              ·
            </span>
            <span className="kettu-tray-cache__ttl" data-state={ttlState}>
              {!expired && (
                <Glyph icon={Timer02Icon} size={12} className="kettu-tray-cache__icon" />
              )}
              <span className="tabular kettu-tray-cache__label">{ttlLabel}</span>
            </span>
          </PopoverTrigger>
          <PopoverContent side="top" align="end" sideOffset={8} className="kettu-pop w-70">
            <CachePart
              cache={trayTimed}
              phase={phase}
              used={used}
              hit={hit}
              lastHit={singleStepHit}
              turnRequests={turnHit?.requests ?? 1}
            />
          </PopoverContent>
        </Popover>
      )
    }

    const ttlLabel = expired
      ? t(trayTimed.estimate ? 'usage.cache.likelyExpired' : 'usage.cache.expired')
      : countdownText
    return (
      <Popover>
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={t('usage.cache.button', { time: accessibleStatus })}
              data-phase={phase}
              data-tone={warn ? 'warn' : undefined}
              data-expired={expired ? '' : undefined}
              className="ui-as-tray-link kettu-tray-link--meter kettu-tray-link--cache"
            />
          }
        >
          <span className="kettu-tray-cache__ttl" data-state={ttlState}>
            <Glyph icon={Timer02Icon} size={13} className="kettu-tray-cache__icon" />
            <span className="tabular kettu-tray-cache__label">{ttlLabel}</span>
          </span>
        </PopoverTrigger>
        <PopoverContent side="top" align="end" sideOffset={8} className="kettu-pop w-70">
          <CachePart
            cache={trayTimed}
            phase={phase}
            used={used}
            hit={null}
            lastHit={null}
            turnRequests={1}
          />
        </PopoverContent>
      </Popover>
    )
  }
  if (!hit) return null
  const percent = Math.round(hit.share * 100)
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={t('usage.cache.hitButton', { percent })}
            className="ui-as-tray-link kettu-tray-link--meter kettu-tray-link--cache"
          />
        }
      >
        <Glyph icon={Database02Icon} size={13} className="kettu-tray-cache__db" />
        <span className="tabular kettu-tray-cache__hit kettu-tray-cache__label">{`${percent}%`}</span>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="kettu-pop w-70">
        <CacheHitPart
          hit={hit}
          lastHit={singleStepHit}
          turnRequests={turnHit?.requests ?? 1}
          estimate={timed}
        />
      </PopoverContent>
    </Popover>
  )
}

function CacheArc({ share }: { share: number }) {
  const clamped = Math.min(1, Math.max(0, share))
  return (
    <svg className="kettu-cache__arc" viewBox="0 0 64 36" aria-hidden>
      <path d="M6 32a26 26 0 0 1 52 0" pathLength={100} className="kettu-cache__track" />
      {clamped > 0 && (
        <path
          d="M6 32a26 26 0 0 1 52 0"
          pathLength={100}
          className="kettu-cache__fill"
          strokeDasharray={`${clamped * 100} 100`}
        />
      )}
    </svg>
  )
}

function CacheHitRows({
  hit,
  lastHit = null,
  turnRequests = 1,
  showPercent = false,
}: {
  hit: CacheHit
  lastHit?: CacheHit | null
  turnRequests?: number
  showPercent?: boolean
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const percent = Math.round(hit.share * 100)
  const lastPercent = lastHit ? Math.round(lastHit.share * 100) : null
  return (
    <dl className="kettu-cache__rows tabular">
      {showPercent && (
        <>
          <dt>{t(turnRequests > 1 ? 'usage.cache.turnHit' : 'usage.cache.lastHit')}</dt>
          <dd>{`${percent}%`}</dd>
        </>
      )}
      {lastPercent !== null && (
        <>
          <dt>{t('usage.cache.lastStepHit')}</dt>
          <dd>{`${lastPercent}%`}</dd>
        </>
      )}
      <dt>{t('usage.context.cacheRead')}</dt>
      <dd>{tokens(hit.cacheRead, tokenUnit)}</dd>
      {hit.cacheWrite !== null && hit.cacheWrite > 0 && (
        <>
          <dt>{t('usage.context.cacheWrite')}</dt>
          <dd>{tokens(hit.cacheWrite, tokenUnit)}</dd>
        </>
      )}
      <dt>{t('usage.cache.uncachedInput')}</dt>
      <dd>{tokens(hit.uncachedInput, tokenUnit)}</dd>
    </dl>
  )
}

/** What the cache saves, how long is left of it and when the last reply wrote it. */
function CachePart({
  cache,
  phase,
  used,
  hit,
  lastHit,
  turnRequests,
}: {
  cache: KnownExpiry
  phase: CachePhase
  used: number
  hit: CacheHit | null
  lastHit: CacheHit | null
  turnRequests: number
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const left = useCacheLeft(cache.expiresAt, (ms) => ms, true) ?? 0
  const expired = phase === 'expired'
  const read = tokens(used, tokenUnit)
  const hours = cache.ttl % HOUR === 0
  const count = hours ? cache.ttl / HOUR : Math.round(cache.ttl / MINUTE)
  const share = Math.min(1, Math.max(0, left / cache.ttl))
  return (
    <div className="kettu-cache">
      <CacheArc share={share} />
      <b>{t('usage.cache.title')}</b>
      <span className="kettu-cache__line tabular">
        {expired ? (
          t(cache.estimate ? 'usage.cache.likelyExpired' : 'usage.cache.expired')
        ) : (
          <Trans
            t={t}
            i18nKey={cache.estimate ? 'usage.cache.leftLineAbout' : 'usage.cache.leftLine'}
            values={{ time: cacheCountdown(left), tokens: read }}
            components={{ time: <b /> }}
          />
        )}
      </span>
      {hit && <CacheHitRows hit={hit} lastHit={lastHit} turnRequests={turnRequests} showPercent />}
      <span className="kettu-cache__note">
        {expired
          ? t(cache.estimate ? 'usage.cache.ifExpired' : 'usage.cache.costExpired', {
              tokens: read,
            })
          : t('usage.cache.explain')}
      </span>
      <span className="kettu-cache__foot tabular">
        <span>{t('usage.cache.lastReply', { time: clockTime(cache.lastRequestAt) })}</span>
        <span>
          {t(
            cache.estimate
              ? hours
                ? 'usage.cache.estimateLastsHours'
                : 'usage.cache.estimateLastsMinutes'
              : hours
                ? 'usage.cache.lastsHoursShort'
                : 'usage.cache.lastsMinutesShort',
            { count },
          )}
        </span>
      </span>
    </div>
  )
}

/** Real cache hit rate and token breakdown when no authoritative countdown is shown on the tray. */
function CacheHitPart({
  hit,
  lastHit,
  turnRequests,
  estimate,
}: {
  hit: CacheHit
  lastHit: CacheHit | null
  turnRequests: number
  /** Documented provider minimum retention, shown inside the popover without a tray stopwatch. */
  estimate: KnownExpiry | null
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const percent = Math.round(hit.share * 100)
  const estimateHours = estimate ? estimate.ttl % HOUR === 0 : false
  const estimateCount = estimate
    ? estimateHours
      ? estimate.ttl / HOUR
      : Math.round(estimate.ttl / MINUTE)
    : 0
  return (
    <div className="kettu-cache">
      <CacheArc share={hit.share} />
      <b>{t('usage.cache.title')}</b>
      <span className="kettu-cache__line tabular">
        <Trans
          t={t}
          i18nKey={turnRequests > 1 ? 'usage.cache.turnHitLine' : 'usage.cache.hitLine'}
          values={{
            percent,
            cached: tokens(hit.cacheRead, tokenUnit),
            total: tokens(hit.totalInput, tokenUnit),
            count: turnRequests,
          }}
          components={{ hit: <b /> }}
        />
      </span>
      <CacheHitRows hit={hit} lastHit={lastHit} turnRequests={turnRequests} />
      <span className="kettu-cache__note">
        {t(estimate ? 'usage.cache.estimateNote' : 'usage.cache.dynamicNote')}
      </span>
      <span className="kettu-cache__foot tabular">
        <span>{t('usage.cache.lastRequest', { time: clockTime(hit.at) })}</span>
        <span>
          {estimate
            ? t(
                estimateHours
                  ? 'usage.cache.estimateLastsHours'
                  : 'usage.cache.estimateLastsMinutes',
                { count: estimateCount },
              )
            : t('usage.cache.dynamicLifetime')}
        </span>
      </span>
    </div>
  )
}

/** A usage level's place among the four colors the context ring and the plan bars share. */
const METER = { low: 'ok', medium: 'mid', high: 'high', critical: 'full' } as const

/**
 * How much of the context is used, as a ring and its percentage, and a plan limit nearing its end
 * before them, on the composer's tray. It opens a compact context usage card with a progress bar
 * and optional breakdown, followed by the session's tokens and the plan's limits.
 */
export function ContextButton({
  sessionId,
  agentId,
  limitAgentId,
  agentName,
  idle,
  closed,
  reports,
  direct,
  live,
  estimates,
  usage,
  context,
  limits,
  holding,
  account,
  model,
  subagent,
}: {
  sessionId: string
  agentId: AgentId
  /** 待切换智能体时用于刷新套餐限额的目标智能体 ID；未传时默认跟随 agentId，为 null 时跳过刷新。 */
  limitAgentId?: AgentId | null
  /** Display name of the current agent, used in context estimate notes. */
  agentName?: string
  /** No turn runs. */
  idle: boolean
  /** The session is not attached to its agent, so nothing refreshes its context. */
  closed: boolean
  /** Whether the agent breaks its context down at all. */
  reports: boolean
  /** Whether the agent reads its context through its connection, without a fork. */
  direct: boolean
  /** Whether a running turn's context can be read through the agent's connection. */
  live: boolean
  estimates?: boolean
  usage: SessionUsage | null
  context?: ContextReport
  limits: PlanLimit[]
  /** Of `limits`, those that hold this session's model back, which the tray warns about. */
  holding: PlanLimit[]
  account: AgentAccount | null
  /** The model's name, for the card's chip. */
  model: string | null
  /** A sub-agent's context: its agent counts the total but breaks down only the parent's. */
  subagent?: boolean
}) {
  const { t } = useTranslation('composer')
  const limitView = useLimitView()
  const tokenUnit = useTokenUnit()
  const indicators = useSettingsStore((s) => s.settings.usage.indicators)
  const [open, setOpen] = useState(false)
  // The review dialog lives outside the popover, which would otherwise stack over it.
  const [reviewing, setReviewing] = useState<SessionMcpServer | null>(null)
  const now = useNow()
  // An account of another kind has no plan; an unknown one shows the limits the agent reports.
  const subscribed = account ? account.kind === 'account' : limits.length > 0
  const activeLimit = subscribed ? activeModelLimit(holding, now) : null
  const showContext = indicators.includes('context')
  const showQuota = indicators.includes('quota')
  const showReset = indicators.includes('reset')
  const hasQuota = showQuota && activeLimit !== null && activeLimit.usedPercent !== null
  const resetText =
    showReset && activeLimit?.resetsAt && activeLimit.resetsAt > now
      ? planResetShort(activeLimit.resetsAt, now)
      : null
  const hasReset = resetText !== null
  const hasContext = showContext && usage !== null
  const cached = useUsageStore((s) => s.context[sessionId])
  const sidePanelAvailable = useViewStore(
    (s) => s.main.kind !== 'bot' && !isBotBoardPanel(s, sessionId),
  )
  // A closed session's own report is the one stored with it: only the host pushes newer ones.
  const pushed = closed ? undefined : context
  const read = pushed ?? (closed ? closedReport(context, cached) : cached)
  const shown = shownUsage(usage, read?.breakdown ?? null)
  const pending = Boolean(shown?.pending)
  // Older hosts answer on demand; current hosts push every direct snapshot with the session. A
  // closed session's agent is asked only from the popover, since a read starts it.
  const key = !pending && usage && usage.size > 0 ? `${usage.used}/${usage.size}` : null
  const waiting = !!key && (!read || (!read.loading && read.key !== key))
  const readNow = direct && !closed && !context && key !== null && !read?.error && waiting
  useEffect(() => {
    if (readNow && key) loadContext(sessionId, key)
  }, [readNow, sessionId, key])
  if (!hasContext && !hasQuota && !hasReset) return null
  const share = !pending && shown && shown.size > 0 ? shown.used / shown.size : 0
  const tone = pending ? 'low' : contextTone(share)
  const percent = Math.round(share * 100)
  const quotaPercent = hasQuota && activeLimit ? limitPercent(activeLimit, limitView) : null
  const quotaLevel = activeLimit ? METER[usageTone(activeLimit)] : 'ok'
  const contextTokensText =
    !pending && shown && shown.size > 0
      ? `${tokens(shown.used, tokenUnit)}/${tokens(shown.size, tokenUnit)}`
      : null
  const ariaParts: string[] = []
  if (hasQuota && activeLimit && quotaPercent !== null) {
    ariaParts.push(
      t(limitView === 'left' ? 'usage.limits.left' : 'usage.limits.used', {
        limit: `${limitShort(activeLimit)} ${quotaPercent}%`,
      }),
    )
  }
  if (hasReset && activeLimit?.resetsAt) {
    ariaParts.push(t('usage.limits.resets', { time: fullTime(activeLimit.resetsAt) }))
  }
  if (hasContext) {
    ariaParts.push(
      pending
        ? t('usage.contextPending')
        : t(read?.error ? 'usage.contextPercentStale' : 'usage.contextPercent', { percent }),
    )
  }
  const ariaLabel = ariaParts.length > 0 ? ariaParts.join(' · ') : t('usage.title')
  const onOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) return
    const targetLimitAgentId = limitAgentId === undefined ? agentId : limitAgentId
    if (targetLimitAgentId) {
      refreshLimits(targetLimitAgentId, sessionHost(sessionId)).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    if (pending) return
    const own = closed ? read : context
    const stale =
      !own?.breakdown || own.error || Date.now() - own.breakdown.observedAt >= CONTEXT_REFRESH_MS
    if (reports && (idle || live) && usage && (!own || (!own.loading && stale))) {
      loadContext(sessionId, `${usage.used}/${usage.size}`, direct)
    }
  }
  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger
          render={
            <button
              type="button"
              data-pending={pending ? '' : undefined}
              aria-label={ariaLabel}
              title={!pending && read?.error ? t('usage.breakdown.refreshFailed') : undefined}
              className="ui-as-tray-link kettu-tray-link--meter"
            />
          }
        >
          {(hasQuota || hasReset) && activeLimit && (
            <span
              className="kettu-tray-quota"
              data-level={quotaLevel}
              data-alert={limitLevel(activeLimit) !== 'ok' ? '' : undefined}
            >
              {hasQuota && quotaPercent !== null && (
                <>
                  <span className="kettu-tray-quota__bar" aria-hidden>
                    <span
                      className="kettu-tray-quota__fill"
                      style={{
                        transform: `scaleX(${Math.min(1, Math.max(0, quotaPercent / 100))})`,
                      }}
                    />
                  </span>
                  <span className="tabular kettu-tray-quota__percent">{quotaPercent}%</span>
                </>
              )}
              {hasReset && resetText && (
                <span className="tabular kettu-tray-quota__reset">
                  <Glyph icon={Timer02Icon} size={11} />
                  {resetText}
                </span>
              )}
            </span>
          )}
          {(hasQuota || hasReset) && hasContext && (
            <span className="kettu-tray-usage__sep" aria-hidden />
          )}
          {hasContext && (
            <span className="kettu-tray-context">
              <MeterRing share={share} level={METER[tone]} />
              {pending ? (
                <span className="tabular kettu-tray-meter__percent">—</span>
              ) : (
                <>
                  {contextTokensText && (
                    <span className="tabular kettu-tray-meter__tokens">
                      {read?.error && '≈'}
                      {contextTokensText}
                    </span>
                  )}
                  <span className="tabular kettu-tray-meter__percent">
                    {read?.error && '≈'}
                    {`${percent}%`}
                  </span>
                </>
              )}
            </span>
          )}
        </PopoverTrigger>
        {/* A long list scrolls above the tray rather than flipping the card beside it. */}
        <PopoverContent
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={menuCollisionPadding}
          collisionAvoidance={{ fallbackAxisSide: 'none' }}
          positionerClassName="kettu-ctx__pos"
          className="kettu-pop max-h-[calc(var(--available-height)-8px)] w-80 overflow-y-auto overscroll-contain"
        >
          <div className="kettu-ctx">
            {shown && (
              <ContextPart
                sessionId={sessionId}
                agentId={agentId}
                agentName={agentName}
                usage={shown}
                idle={idle}
                closed={closed}
                reports={reports}
                live={live}
                estimates={estimates}
                report={read}
                managed={pushed !== undefined && direct}
                model={model}
                subagent={subagent}
              />
            )}
            <UsageLines sessionId={sessionId} usage={shown} />
            <McpServersPart
              sessionId={sessionId}
              idle={idle}
              onLeave={() => setOpen(false)}
              review={(server) => {
                setOpen(false)
                setReviewing(server)
              }}
            />
            {readsModelRequests(agentId) && sidePanelAvailable && (
              <button
                type="button"
                className="kettu-ctx__link"
                onClick={() => {
                  setOpen(false)
                  toggleSidePane(sessionId, 'requests', true)
                }}
              >
                <span className="kettu-ctx__link-name">
                  <Glyph icon={REQUESTS_ICON} size={14} />
                  {t('usage.everyRequest')}
                </span>
                <Glyph icon={ArrowRight01Icon} size={13} />
              </button>
            )}
            {subscribed && limits.length > 0 && (
              <PlanLimits
                agentId={limitAgentId === undefined ? agentId : limitAgentId}
                limits={limits}
                holding={holding}
                account={account}
              />
            )}
          </div>
        </PopoverContent>
      </Popover>
      {reviewing && (
        <McpToolChangesDialog
          server={{ id: reviewing.serverId, title: reviewing.title }}
          changes={reviewing.changes ?? null}
          open
          onOpenChange={(next) => {
            if (!next) setReviewing(null)
          }}
        />
      )}
    </>
  )
}

const NO_NAMES: string[] = []

/** Project server tool changes that are held back until reviewed in this popover. */
function heldChanges(server: SessionMcpServer) {
  return server.project && server.changes?.guard === 'hold' && changedCount(server.changes) > 0
    ? server.changes
    : null
}

/** Highest-severity attention tone across active session servers, or null when all are healthy. */
function mcpAttentionTone(servers: readonly SessionMcpServer[] | null): 'error' | 'warn' | null {
  if (!servers) return null
  let warn = false
  for (const server of servers) {
    if (server.off) continue
    if (server.state.state === 'error') return 'error'
    if (server.state.state === 'needs-sign-in' || heldChanges(server) !== null) {
      warn = true
    }
  }
  return warn ? 'warn' : null
}

/**
 * The library servers the session's agent was handed, collapsed by default into a single compact
 * header row so per-session controls stay available without bloating the context popover. Library
 * change notices remain visible outside the collapsed list.
 */
function McpServersPart({
  sessionId,
  idle,
  onLeave,
  review,
}: {
  sessionId: string
  idle: boolean
  onLeave: () => void
  review: (server: SessionMcpServer) => void
}) {
  const { t } = useTranslation('composer')
  const changed = useThreadsStore(
    (s) => s.replicas[sessionId]?.state?.session.mcpChanged ?? NO_NAMES,
  )
  const [servers, setServers] = useState<SessionMcpServer[] | null>(null)
  const [applying, setApplying] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const activeSession = useRef(sessionId)
  useEffect(() => {
    activeSession.current = sessionId
    return () => {
      activeSession.current = ''
    }
  }, [sessionId])
  const read = useCallback(() => {
    const target = sessionId
    host('sessions.mcpServers', { sessionId: target })
      .then((next) => {
        if (activeSession.current === target) setServers(next)
      })
      .catch(() => {
        if (activeSession.current === target) setServers([])
      })
  }, [sessionId])
  useEffect(read, [read])
  const act = (server: SessionMcpServer, action: 'reconnect' | 'off' | 'on') => {
    host('sessions.mcpServer', { sessionId, serverId: server.serverId, action })
      .catch((error: unknown) =>
        toast(
          t('usage.mcp.actionFailed', { name: server.title, error: errorMessage(error) }),
          undefined,
          { tone: 'warning' },
        ),
      )
      .finally(read)
  }
  const page = (server: SessionMcpServer | null) => {
    onLeave()
    const hostId = sessionHost(sessionId)
    openMarketplace(
      server
        ? { item: itemKey({ kind: 'mcp', id: server.serverId }), hostId }
        : { tab: 'mcp', hostId },
    )
  }
  if (changed.length === 0 && (servers === null || servers.length === 0)) return null
  const hasServers = servers !== null && servers.length > 0
  const attention = hasServers ? mcpAttentionTone(servers) : null
  const use = () => {
    const target = sessionId
    setApplying(true)
    host('sessions.applyMcp', { sessionId: target })
      .catch((error: unknown) =>
        toast(t('usage.mcp.applyFailed', { error: errorMessage(error) }), undefined, {
          tone: 'warning',
        }),
      )
      .finally(() => {
        if (activeSession.current === target) setApplying(false)
      })
  }
  return (
    <section className="kettu-ctx__mcp">
      <div className="kettu-ctx__mcp-head">
        {hasServers ? (
          <button
            type="button"
            className="kettu-ctx__mcp-toggle"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded((isOpen) => !isOpen)}
          >
            <span className="kettu-ctx__title">{t('usage.mcp.title')}</span>
            <span className="kettu-ctx__mcp-count tabular">{servers.length}</span>
            {!expanded && attention && (
              <span className="kettu-ctx__mcp-dot" data-tone={attention} aria-hidden />
            )}
            <Glyph
              icon={ArrowDown01Icon}
              size={12}
              className={cn('kettu-ctx__mcp-chevron', expanded && 'rotate-180')}
            />
          </button>
        ) : (
          <span className="kettu-ctx__title">{t('usage.mcp.title')}</span>
        )}
        <button type="button" className="kettu-ctx__mcp-manage" onClick={() => page(null)}>
          <span>{t('usage.mcp.manage')}</span>
          <Glyph icon={ArrowRight01Icon} size={11} />
        </button>
      </div>
      {hasServers && (
        <Collapsible open={expanded} className="kettu-ctx__mcp-panel">
          <CollapsibleContent className="kettu-ctx__collapse">
            <div className="kettu-ctx__collapse-inner">
              <ul id={listId} className="kettu-ctx__mcp-list">
                {servers.map((server) => (
                  <McpServerRow
                    key={server.serverId}
                    server={server}
                    act={(action) => act(server, action)}
                    open={() => page(server)}
                    review={() => review(server)}
                  />
                ))}
              </ul>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      {changed.length > 0 && (
        <div className="kettu-ctx__mcp-notice" role="status">
          <span>
            {t('usage.mcp.changed', { names: changed.join(', '), count: changed.length })}
          </span>
          <button
            type="button"
            className="kettu-ctx__mcp-use"
            disabled={applying || !idle}
            title={idle ? undefined : t('usage.mcp.afterTurn')}
            onClick={use}
          >
            {applying && <BackgroundDots className="size-3 text-current" />}
            {t('usage.mcp.useNow')}
          </button>
        </div>
      )}
    </section>
  )
}

/** A server's state in a few words, the reason itself for one that failed. */
function mcpStateText(
  state: McpRunState,
  t: ReturnType<typeof useTranslation<'composer'>>['t'],
): string {
  switch (state.state) {
    case 'running':
      return t('usage.mcp.state.running')
    case 'idle':
      return t('usage.mcp.state.idle')
    case 'starting':
      return t('usage.mcp.state.starting')
    case 'needs-sign-in':
      return t('usage.mcp.state.signIn')
    case 'by-agent':
      return t('usage.mcp.state.byAgent')
    case 'error':
      return state.reason
  }
}

function McpServerRow({
  server,
  act,
  open,
  review,
}: {
  server: SessionMcpServer
  act: (action: 'reconnect' | 'off' | 'on') => void
  open: () => void
  review: () => void
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const { state } = server
  // A server of the folder has no server page, so its held changes are reviewed from here.
  const held = heldChanges(server)
  const facts = server.off
    ? t('usage.mcp.offHere')
    : [
        mcpStateText(state, t),
        server.tools !== null ? t('usage.mcp.tools', { count: server.tools }) : null,
      ]
        .filter(Boolean)
        .join(' · ')
  const tone = server.off
    ? 'off'
    : state.state === 'error'
      ? 'error'
      : state.state === 'needs-sign-in'
        ? 'warn'
        : state.state === 'running'
          ? 'on'
          : 'idle'
  const starting = !server.off && state.state === 'starting'
  const heavyTokens = server.tokens !== null && server.tokens >= 20_000
  return (
    <li className="kettu-ctx__mcp-row" data-off={server.off ? '' : undefined}>
      <ItemTile
        size="compact"
        surface="neutral"
        subject={{
          kind: 'mcp',
          id: server.serverId,
          name: server.name,
          brand: null,
          site: server.site,
        }}
      />
      <span className="kettu-ctx__mcp-name">
        <span className="kettu-ctx__mcp-title" title={server.title}>
          <span className="kettu-ctx__mcp-title-text">{server.name}</span>
          {server.project && (
            <span className="kettu-ctx__mcp-project">{t('usage.mcp.project')}</span>
          )}
        </span>
        {held ? (
          <span className="kettu-ctx__mcp-held" title={facts}>
            <McpToolChangesTag changes={held} />
          </span>
        ) : (
          <span className="kettu-ctx__mcp-facts" data-tone={tone} title={facts}>
            {starting ? (
              <TurnDots phase="working" className="size-2.5" />
            ) : (
              <span className="kettu-ctx__mcp-state-dot" data-tone={tone} aria-hidden />
            )}
            <span className="kettu-ctx__mcp-facts-text">{facts}</span>
          </span>
        )}
      </span>
      {!server.off && server.tokens !== null && (
        <span
          className="kettu-ctx__mcp-tokens"
          data-heavy={heavyTokens ? '' : undefined}
          title={t('usage.mcp.perTurn', { tokens: exactCount(server.tokens) })}
        >
          {t('usage.mcp.perTurnShort', { tokens: tokens(server.tokens, tokenUnit) })}
        </span>
      )}
      {server.off ? (
        <button type="button" className="kettu-ctx__mcp-act" onClick={() => act('on')}>
          {t('usage.mcp.turnOn')}
        </button>
      ) : held ? (
        <button type="button" className="kettu-ctx__mcp-act" data-tone="warn" onClick={review}>
          {t('usage.mcp.review')}
        </button>
      ) : state.state === 'needs-sign-in' && !server.project ? (
        <button type="button" className="kettu-ctx__mcp-act" onClick={open}>
          {t('usage.mcp.signIn')}
        </button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="kettu-ctx__mcp-more"
                aria-label={t('usage.mcp.more', { name: server.name })}
              />
            }
          >
            <Glyph icon={MoreHorizontalIcon} size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!server.routed} onClick={() => act('reconnect')}>
              {t('usage.mcp.reconnect')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!server.routed} onClick={() => act('off')}>
              {t('usage.mcp.turnOff')}
            </DropdownMenuItem>
            {!server.project && (
              <DropdownMenuItem onClick={open}>{t('usage.mcp.openPage')}</DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  )
}

/**
 * A closed session's report: the one stored with it, until a read from the popover brings a newer
 * breakdown; a read that runs or failed shows on the stored rows.
 */
function closedReport(
  stored: ContextReport | undefined,
  read: ContextReport | undefined,
): ContextReport | undefined {
  if (!read || !stored?.breakdown) return read ?? stored
  if (read.breakdown && read.breakdown.observedAt >= stored.breakdown.observedAt) return read
  return { ...stored, loading: read.loading, error: read.error }
}

/** The tray's ring: a pie on a disc tinted in the level's color, 14 px. */
function MeterRing({ share, level }: { share: number; level: string }) {
  const r = 5.5
  const c = 2 * Math.PI * r
  const used = Math.min(1, Math.max(0, share))
  return (
    <svg className="kettu-meter-ring" data-level={level} viewBox="0 0 14 14" aria-hidden>
      <circle cx="7" cy="7" r="6.5" className="kettu-meter-ring__disc" />
      <circle
        cx="7"
        cy="7"
        r={r / 2}
        className="kettu-meter-ring__pie"
        strokeWidth={r}
        strokeDasharray={`${used * (c / 2)} ${c}`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  )
}

const SKILLS = /^skills$/i
const MEMORY_FILES = /^memory files$/i
// What fits a list row of the context card beside its count.
const PATH_ROOM = 36

/** A long path cut in the middle, so its file's name stays whole: `~/.claude/pr…MEMORY.md`. */
function middlePath(path: string): string {
  if (path.length <= PATH_ROOM) return path
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const head = PATH_ROOM - name.length - 1
  return head > 0 ? `${path.slice(0, head)}…${name}` : path
}

/** A list's token count as the agent wrote it, such as "1.2k", as a number. */
function parseTokens(text: string): number {
  const match = /([\d.,]+)\s*([kKmM])?/.exec(text)
  if (!match) return 0
  const n = Number(match[1]!.replace(/,/g, ''))
  const unit = match[2]?.toLowerCase()
  return Number.isFinite(n) ? n * (unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : 1) : 0
}

function ContextPart({
  sessionId,
  agentId,
  agentName,
  usage,
  idle,
  closed,
  reports,
  live,
  estimates,
  report,
  managed,
  model,
  subagent,
}: {
  sessionId: string
  agentId: AgentId
  /** 待切换智能体时用于刷新套餐限额的目标智能体 ID；未传时默认跟随 agentId，为 null 时跳过刷新。 */
  limitAgentId?: AgentId | null
  /** Display name of the current agent, used in context estimate notes. */
  agentName?: string
  usage: SessionUsage
  idle: boolean
  closed: boolean
  reports: boolean
  live: boolean
  estimates?: boolean
  report: ContextReport | undefined
  managed: boolean
  model: string | null
  subagent?: boolean
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const uid = useId()
  const detailsId = `${uid}-details`
  const [expanded, setExpanded] = useState(false)
  const [hot, setHot] = useState<string | null>(null)
  const [opened, setOpened] = useState<string | null>(null)
  const pending = Boolean(usage.pending)
  const key = pending ? '' : `${usage.used}/${usage.size}`
  const view = pending
    ? ({ kind: 'none' } as const)
    : breakdownView(report, key, { reports, idle, live })
  // Managed reports are refreshed by the host, independently of this popover's lifetime.
  const waiting = !pending && (!report || (!report.loading && report.key !== key))
  const readNow = !pending && reports && !managed && (idle || live) && waiting
  useEffect(() => {
    if (readNow) loadContext(sessionId, key)
  }, [readNow, sessionId, key])
  const rows = view.kind === 'rows' ? view.rows : null
  const lists = view.kind === 'rows' ? (report?.breakdown?.lists ?? []) : []
  const busy = view.kind === 'rows' && view.dimmed
  const retry = () => loadContext(sessionId, key, true)
  const listOf = (name: string) => lists.find((l) => l.name.toLowerCase() === name.toLowerCase())
  const summary = contextSummary(pending ? { used: 0, size: usage.size } : usage, rows)
  const tone = pending ? 'low' : contextTone(summary.share)
  const segments = pending ? [] : barSegments(rows, summary.used, summary.cap)
  const breakdownRows = rows ? rows.filter((row) => row.part.kind !== 'free') : null
  const hotRow = breakdownRows?.find((row) => row.name === hot) ?? null
  const unlisted = lists.filter(
    (l) => !rows?.some((r) => r.name.toLowerCase() === l.name.toLowerCase()),
  )
  const showEstimates = !pending && showContextEstimates(estimates, view)
  const hasBreakdownRows = Boolean(breakdownRows && breakdownRows.length > 0)
  const showStaleNote =
    !pending && view.kind === 'rows' && view.stale && Boolean(report?.error || (!live && !idle))
  const showSubagentNote = !pending && Boolean(subagent && view.kind === 'none')
  const hasDetails =
    !pending &&
    (hasBreakdownRows ||
      showEstimates ||
      view.kind === 'loading' ||
      view.kind === 'error' ||
      view.kind === 'betweenTurns' ||
      unlisted.length > 0 ||
      showSubagentNote ||
      showStaleNote)
  const freeText = pending
    ? ''
    : summary.level === 'full'
      ? summary.over > 0
        ? t('usage.window.over', { n: tokens(summary.over, tokenUnit) })
        : t('usage.window.full')
      : summary.level === 'warn'
        ? t('usage.window.left', { n: tokens(summary.free, tokenUnit) })
        : t('usage.window.free', { n: tokens(summary.free, tokenUnit) })
  const statusTone = !pending && summary.level !== 'ok' ? summary.level : undefined
  const statTitle = pending
    ? t('usage.contextPending')
    : `${t('usage.context.tokens', {
        tokens: `${exactCount(summary.used)} / ${exactCount(summary.cap)}`,
      })} · ${freeText}`
  const toggleDetails = () => {
    if (expanded) setHot(null)
    setExpanded((isOpen) => !isOpen)
  }
  return (
    <div className="kettu-ctx__section" onPointerLeave={() => setHot(null)}>
      <div
        aria-busy={busy}
        className="kettu-ctx__main"
        data-level={METER[tone]}
        data-busy={busy || undefined}
      >
        <div className="kettu-ctx__head">
          <span className="kettu-ctx__title">{t('usage.context.title')}</span>
          {model && (
            <span className="kettu-ctx__model" title={model}>
              <span className="kettu-ctx__model-icon">
                <AgentMark agent={agentId} size={12} />
              </span>
              <span>{model}</span>
            </span>
          )}
        </div>

        <div
          className="kettu-ctx__bar"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={pending ? undefined : summary.cap}
          aria-valuenow={pending ? undefined : Math.min(summary.used, summary.cap)}
          aria-valuetext={pending ? t('usage.contextPending') : undefined}
          aria-label={
            pending
              ? t('usage.contextPending')
              : t('usage.window.used', {
                  used: tokens(summary.used, tokenUnit),
                  cap: tokens(summary.cap, tokenUnit),
                  percent: summary.percent,
                })
          }
          data-hot={hotRow ? '' : undefined}
          onPointerLeave={() => setHot(null)}
        >
          {segments.map((segment) => (
            <span
              key={segment.key}
              className="kettu-ctx__seg"
              data-kind={segment.part.kind}
              data-color={segment.part.kind === 'source' ? segment.part.color : undefined}
              data-on={hot === segment.key ? '' : undefined}
              data-tiny={segment.widthPercent > 0 && segment.widthPercent < 1.5 ? '' : undefined}
              style={{ width: `${segment.widthPercent}%` }}
              onPointerEnter={(e) => {
                if (e.pointerType === 'mouse' && breakdownRows) setHot(segment.key)
              }}
            />
          ))}
        </div>

        <div className="kettu-ctx__metrics tabular">
          {hotRow ? (
            <span
              className="kettu-ctx__hover"
              title={`${hotRow.name} · ${t('usage.context.tokens', { tokens: exactCount(hotRow.tokens) })} (${formatPartShare(hotRow.tokens, summary.cap)})`}
            >
              <span
                className="kettu-ctx__swatch"
                data-kind={hotRow.part.kind}
                data-color={hotRow.part.kind === 'source' ? hotRow.part.color : undefined}
                aria-hidden
              />
              <span className="kettu-ctx__hover-name" dir="auto">
                {hotRow.name}
              </span>
              <span className="kettu-ctx__sep" aria-hidden>
                ·
              </span>
              <span className="kettu-ctx__hover-value">
                {tokens(hotRow.tokens, tokenUnit)} ({formatPartShare(hotRow.tokens, summary.cap)})
              </span>
            </span>
          ) : pending ? (
            <span className="kettu-ctx__stat" title={statTitle}>
              <strong className="kettu-ctx__percent">—</strong>
              <span className="kettu-ctx__sep" aria-hidden>
                ·
              </span>
              <span className="kettu-ctx__counts">
                {t('usage.window.of', { n: tokens(summary.cap, tokenUnit) })}
              </span>
            </span>
          ) : (
            <span className="kettu-ctx__stat" title={statTitle}>
              <strong className="kettu-ctx__percent">{summary.percent}%</strong>
              <span className="kettu-ctx__sep" aria-hidden>
                ·
              </span>
              <span className="kettu-ctx__counts">
                {tokens(summary.used, tokenUnit)} / {tokens(summary.cap, tokenUnit)}
              </span>
            </span>
          )}
          {hasDetails ? (
            <button
              type="button"
              className="kettu-ctx__details-toggle"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={toggleDetails}
            >
              <span>{t(expanded ? 'usage.context.hideDetails' : 'usage.context.details')}</span>
              <Glyph
                icon={ArrowDown01Icon}
                size={12}
                className={cn('kettu-ctx__details-chevron', expanded && 'rotate-180')}
              />
            </button>
          ) : pending ? null : (
            <span className="kettu-ctx__free" data-tone={statusTone} title={freeText}>
              {freeText}
            </span>
          )}
        </div>
        {pending && <p className="kettu-ctx__note">{t('usage.breakdown.pending')}</p>}
      </div>

      <Collapsible open={hasDetails && expanded}>
        <CollapsibleContent
          id={detailsId}
          className="kettu-ctx__collapse kettu-ctx__details"
          data-busy={busy || undefined}
        >
          <div className="kettu-ctx__collapse-inner">
            {hasBreakdownRows && (
              <ul className="kettu-ctx__parts" onPointerLeave={() => setHot(null)}>
                {breakdownRows!.map((row) => {
                  const list = listOf(row.name)
                  const canOpen = Boolean(list)
                  const isOpen = opened === row.name
                  const isHot = hot === row.name
                  const paths = MEMORY_FILES.test(row.name)
                  // A skill's source is the agent's own key, such as `syncedSkills`; a plugin's skill
                  // already names its plugin.
                  const bare = SKILLS.test(row.name)
                  const rowContent = (
                    <>
                      <span
                        className="kettu-ctx__swatch"
                        data-kind={row.part.kind}
                        data-color={row.part.kind === 'source' ? row.part.color : undefined}
                        aria-hidden
                      />
                      <span className="kettu-ctx__part-label" title={row.name}>
                        <span className="truncate" dir="auto">
                          {row.name}
                        </span>
                        {canOpen && (
                          <Glyph
                            icon={ArrowDown01Icon}
                            size={11}
                            className={cn('kettu-ctx__part-chevron', isOpen && 'rotate-180')}
                          />
                        )}
                      </span>
                      <span className="kettu-ctx__part-share tabular">
                        {formatPartShare(row.tokens, summary.cap)}
                      </span>
                      <span
                        className="kettu-ctx__part-value tabular"
                        title={t('usage.context.tokens', { tokens: exactCount(row.tokens) })}
                      >
                        {tokens(row.tokens, tokenUnit)}
                      </span>
                    </>
                  )
                  return (
                    <li
                      key={row.name}
                      className="kettu-ctx__part"
                      data-on={isHot ? '' : undefined}
                      data-dim={hotRow && !isHot ? '' : undefined}
                      onPointerEnter={(e) => {
                        if (e.pointerType === 'mouse' && expanded) setHot(row.name)
                      }}
                    >
                      {canOpen ? (
                        <button
                          type="button"
                          className="kettu-ctx__part-row"
                          aria-expanded={isOpen}
                          aria-controls={`${uid}-${row.name}`}
                          onClick={() => setOpened(isOpen ? null : row.name)}
                          onFocus={() => setHot(row.name)}
                          onBlur={() => setHot(null)}
                        >
                          {rowContent}
                        </button>
                      ) : (
                        <div className="kettu-ctx__part-row">{rowContent}</div>
                      )}
                      {list && (
                        <Collapsible open={isOpen}>
                          <CollapsibleContent className="kettu-ctx__collapse">
                            <div className="kettu-ctx__collapse-inner">
                              <ul
                                id={`${uid}-${row.name}`}
                                className="kettu-ctx__part-items tabular"
                              >
                                {list.items.length === 0 ? (
                                  <li className="kettu-ctx__part-empty">
                                    {t('usage.window.nothing')}
                                  </li>
                                ) : (
                                  list.items.map((item, index) => {
                                    const itemLabel = paths
                                      ? middlePath(item.name)
                                      : item.detail && !bare
                                        ? `${item.name} · ${item.detail}`
                                        : item.name
                                    const parsed = parseTokens(item.tokens)
                                    return (
                                      <li key={index}>
                                        <span
                                          className="truncate"
                                          title={paths ? item.name : itemLabel}
                                          dir="auto"
                                        >
                                          {itemLabel}
                                        </span>
                                        <span
                                          title={
                                            parsed > 0
                                              ? t('usage.context.tokens', {
                                                  tokens: exactCount(parsed),
                                                })
                                              : undefined
                                          }
                                        >
                                          {parsed > 0 ? tokens(parsed, tokenUnit) : item.tokens}
                                        </span>
                                      </li>
                                    )
                                  })
                                )}
                              </ul>
                            </div>
                          </CollapsibleContent>
                        </Collapsible>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
            {/* A refresh in progress adds no line: the card opens upward, so a passing line jolts it. */}
            {showStaleNote && (
              <p className="kettu-ctx__note">
                {t(report?.error ? 'usage.breakdown.refreshFailed' : 'usage.breakdown.stale')}
              </p>
            )}
            {showSubagentNote && <p className="kettu-ctx__note">{t('usage.breakdown.subagent')}</p>}
            {view.kind === 'loading' && <BreakdownRows label={t('usage.breakdown.loading')} />}
            {view.kind === 'error' && (
              <div className="kettu-ctx__pad">
                <BreakdownError
                  message={t('usage.breakdown.error', { error: view.error })}
                  onRetry={retry}
                />
              </div>
            )}
            {view.kind === 'betweenTurns' && (
              <p className="kettu-ctx__note">{t('usage.breakdown.betweenTurns')}</p>
            )}
            {unlisted.length > 0 && (
              <div className="kettu-ctx__pad">
                {unlisted.map((list) => (
                  <ListPart key={list.name} list={list} />
                ))}
              </div>
            )}
            {showEstimates && (
              <ContextEstimatePart
                key={`${sessionId}/${agentId}`}
                sessionId={sessionId}
                closed={closed}
                agentName={agentName}
              />
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

const hitPercent = (share: number | null): string =>
  share === null ? '\u2014' : `${Math.round(share * 100)}%`

/**
 * The session's tokens and its latest request as two blocks of one shape: the name and total on a
 * line, then input, output and cache hit in the same three columns, so the figures line up.
 */
function UsageLines({ sessionId, usage }: { sessionId: string; usage: SessionUsage | null }) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const last = useSessionView(sessionId)?.lastRequest
  const totals = usage?.tokens ?? null
  const session = usage && (totals || usage.cost)
  if (!session && !last) return null
  const sessionInput = totals
    ? totals.input + (totals.cacheRead ?? 0) + (totals.cacheWrite ?? 0)
    : 0
  const sessionHit =
    totals && totals.cacheRead !== null && sessionInput > 0 ? totals.cacheRead / sessionInput : null
  const lastInput = last ? (last.input ?? 0) + (last.cacheRead ?? 0) + (last.cacheWrite ?? 0) : 0
  const lastHit =
    last && last.cacheRead !== null && lastInput > 0 ? last.cacheRead / lastInput : null
  const sessionBlock = session && (
    <UsageBlock
      label={t('usage.context.session')}
      total={[
        totals && t('usage.context.tokens', { tokens: tokens(totals.total, tokenUnit) }),
        usage.cost && `\u2248 ${money(usage.cost.amount, usage.cost.currency)}`,
      ]
        .filter(Boolean)
        .join(' \u00b7 ')}
      figures={
        totals && {
          input: tokens(sessionInput, tokenUnit),
          output: tokens(totals.output, tokenUnit),
          hit: sessionHit,
        }
      }
    />
  )
  return (
    <div className="kettu-ctx__usage">
      {sessionBlock && totals ? (
        <Tooltip>
          <TooltipTrigger render={sessionBlock} />
          <TooltipContent side="left" className="tabular">
            <dl className="grid grid-cols-[auto_auto] gap-x-4">
              <Total label={t('usage.context.input')} value={totals.input} />
              <Total label={t('usage.context.output')} value={totals.output} />
              <Total label={t('usage.context.reasoning')} value={totals.thought} />
              <Total label={t('usage.context.cacheRead')} value={totals.cacheRead} />
              <Total label={t('usage.context.cacheWrite')} value={totals.cacheWrite} />
            </dl>
          </TooltipContent>
        </Tooltip>
      ) : (
        sessionBlock
      )}
      {last && (
        <UsageBlock
          label={t('usage.lastRequest.title')}
          title={clockTime(last.at)}
          total={
            last.output === null
              ? t('usage.lastRequest.running')
              : t('usage.context.tokens', { tokens: tokens(lastInput + last.output, tokenUnit) })
          }
          figures={{
            input: tokens(lastInput, tokenUnit),
            output: last.output === null ? '\u2026' : tokens(last.output, tokenUnit),
            hit: lastHit,
          }}
        />
      )}
    </div>
  )
}

function UsageBlock({
  label,
  total,
  title,
  figures,
  ...trigger
}: {
  label: string
  total: string
  title?: string
  figures: { input: string; output: string; hit: number | null } | null
}) {
  const { t } = useTranslation('composer')
  return (
    // The rest are a tooltip trigger's props, when the block opens one.
    <div {...trigger} className="kettu-ctx__block" title={title}>
      <div className="kettu-ctx__block-head">
        <span>{label}</span>
        <span className="tabular">{total}</span>
      </div>
      {figures && (
        <dl className="kettu-ctx__figures tabular">
          <div>
            <dt>{t('usage.context.input')}</dt>
            <dd>{figures.input}</dd>
          </div>
          <div>
            <dt>{t('usage.context.output')}</dt>
            <dd>{figures.output}</dd>
          </div>
          <div>
            <dt>{t('usage.context.cacheHit')}</dt>
            <dd>{hitPercent(figures.hit)}</dd>
          </div>
        </dl>
      )}
    </div>
  )
}

function Total({ label, value }: { label: string; value: number | null }) {
  const tokenUnit = useTokenUnit()
  if (value === null) return null
  return (
    <>
      <dt className="opacity-70">{label}</dt>
      <dd className="text-right" title={exactCount(value)}>
        {tokens(value, tokenUnit)}
      </dd>
    </>
  )
}

/** 根据条目在组内的展示模式生成紧凑且不重复的窗名 */
function itemLabel(item: PlanLimitItem): string {
  if (item.labelMode === 'scope' && item.parts.scope) return item.parts.scope
  if (item.labelMode === 'window' && item.parts.kind) {
    return windowLabel({ kind: item.parts.kind, count: item.parts.count, scope: null })
  }
  return limitLabel(item.limit)
}

/** Taller than any plan limit card can be, px: a card with its meta row wrapped is about 66. */
const WAVE_CARD_ROWS = 80
/** Extra SVG bleed on the left so shifting past 100% never exposes a gap at the left edge. */
const WAVE_PAD_LEFT = 16
/** Extra SVG room on the right for the front crest and the trailing back wave. */
const WAVE_PAD_RIGHT = 10
/** Wave amplitude and back-wave lead in SVG units. */
const WAVE_AMP = 2.8
const WAVE_BACK_LEAD = 3.6
/** Duration of the level transition, ms, shared by the wave and percentage readout. */
const WAVE_TRANSITION_MS = 320
/** Settle delay after the transition ends before pausing hidden edge waves. */
const WAVE_SETTLE_MS = 360

const PLAN_VIEWS: readonly LimitView[] = ['left', 'used']

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

/** Whether reduced motion is active via app setting, document attribute, or OS preference. */
function isReducedMotion(): boolean {
  const setting = useSettingsStore.getState().settings?.appearance?.reduceMotion
  if (setting === 'always') return true
  if (
    typeof document !== 'undefined' &&
    document.documentElement?.getAttribute?.('data-reduce-motion') === 'always'
  ) {
    return true
  }
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function easeOutQuint(t: number): number {
  return 1 - (1 - t) ** 5
}

function formatLimitPercent(value: number | null): string {
  return value === null ? '\u2014' : `${value}%`
}

/**
 * A wave layer repeats its edge every `length` px and slides by exactly that far per loop, so
 * the flow never jumps. The layer is taller than the card by one length to stay covered.
 */
interface PlanWave {
  length: number
  seconds: number
  rows: number
}

const planWave = (length: number, seconds: number): PlanWave => ({
  length,
  seconds,
  rows: WAVE_CARD_ROWS + length,
})

/** The front edge flows up and the back one down, a little longer and slower. */
const FRONT_WAVE = planWave(40, 5.4)
const BACK_WAVE = planWave(58, 7.2)

/** A cosine edge, one point per pixel row, as the points of an SVG path. */
function waveEdge(x: number, amp: number, wave: PlanWave, phase: number): string {
  const points: string[] = []
  for (let y = 0; y <= wave.rows; y++) {
    const edge = x + amp * Math.cos((2 * Math.PI * y) / wave.length + phase)
    points.push(`${edge.toFixed(2)} ${y}`)
  }
  return points.join(' L ')
}

/** A fixed phase per card, spread by a multiplicative hash, so cards never move in step. */
function wavePhase(seed: string): number {
  let hash = 0
  for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 2654435761)
  return ((hash >>> 0) / 2 ** 32) * 2 * Math.PI
}

function waveLayerStyle({ length, seconds, rows }: PlanWave, width: number): CSSProperties {
  const svgWidth = WAVE_PAD_LEFT + width + WAVE_PAD_RIGHT
  return {
    left: `${(-WAVE_PAD_LEFT / width) * 100}%`,
    width: `${(svgWidth / width) * 100}%`,
    height: rows,
    '--wave-length': `${length}px`,
    '--wave-seconds': `${seconds}s`,
  } as CSSProperties
}

/**
 * Horizontal translateX percentage for the wave level layer so the front crest aligns with
 * `percent`, slides past the left edge at 0%, and clears the right edge cleanly at >= 99%.
 */
function waveShiftPercent(percent: number, width: number): number {
  if (percent <= 0) {
    return -100 - ((WAVE_PAD_RIGHT + 2) / width) * 100
  }
  if (percent >= 99) {
    return ((WAVE_AMP + 2) / width) * 100
  }
  // A very low non-zero value keeps at least 12px of water so a warning never vanishes.
  const x = Math.max(12, Math.min(width - 4, (percent / 100) * width))
  return (x / width) * 100 - 100
}

type WaveState = 'empty' | 'partial' | 'full'

/**
 * The water of a plan limit card. The outer level wrapper shifts horizontally via compositor
 * transform/opacity across 0%, partial, and 100% states, while each inner wrapper span carries
 * the looping vertical flow so the static SVG never triggers main-thread repainting.
 */
function PlanWaveFill({ percent, wide }: { percent: number; wide: boolean }) {
  const uid = useId()
  const clamped = Math.min(100, Math.max(0, percent))
  const state: WaveState = clamped <= 0 ? 'empty' : clamped >= 99 ? 'full' : 'partial'
  const [settledPercent, setSettledPercent] = useState(clamped)
  const settled = (state === 'empty' || state === 'full') && settledPercent === clamped

  useEffect(() => {
    if (state === 'partial' || settledPercent === clamped) return
    const delay = isReducedMotion() ? 0 : WAVE_SETTLE_MS
    const timer = setTimeout(() => setSettledPercent(clamped), delay)
    return () => clearTimeout(timer)
  }, [clamped, settledPercent, state])

  const width = wide ? 280 : 150
  const svgWidth = WAVE_PAD_LEFT + width + WAVE_PAD_RIGHT
  const frontX = WAVE_PAD_LEFT + width
  const backX = frontX + WAVE_BACK_LEAD

  const { frontEdge, backEdge } = useMemo(() => {
    const phase = wavePhase(uid)
    return {
      frontEdge: waveEdge(frontX, WAVE_AMP, FRONT_WAVE, phase),
      backEdge: waveEdge(backX, WAVE_AMP * 0.8, BACK_WAVE, phase * 1.7 + 1),
    }
  }, [backX, frontX, uid])

  const shift = waveShiftPercent(clamped, width)
  const frontGradId = `${uid}-f`
  const backGradId = `${uid}-b`

  return (
    <span
      className="kettu-limit__wave"
      data-state={state}
      data-settled={settled ? '' : undefined}
      aria-hidden
    >
      <span
        className="kettu-limit__wave-level"
        style={{ transform: `translate3d(${shift.toFixed(3)}%, 0, 0)` }}
      >
        <span className="kettu-limit__wave-back" style={waveLayerStyle(BACK_WAVE, width)}>
          <svg viewBox={`0 0 ${svgWidth} ${BACK_WAVE.rows}`} preserveAspectRatio="none">
            <defs>
              <linearGradient
                id={backGradId}
                gradientUnits="userSpaceOnUse"
                x1={frontX - 48}
                y1="0"
                x2={backX + WAVE_AMP}
                y2="0"
              >
                <stop offset="0%" style={{ stopColor: 'var(--wave-alt)', stopOpacity: 0 }} />
                <stop offset="72%" style={{ stopColor: 'var(--wave-alt)', stopOpacity: 0.03 }} />
                <stop
                  offset="100%"
                  style={{ stopColor: 'var(--wave-alt)', stopOpacity: 'var(--plan-wave-back)' }}
                />
              </linearGradient>
            </defs>
            <path
              d={`M -4 0 L ${backEdge} L -4 ${BACK_WAVE.rows} Z`}
              fill={`url(#${backGradId})`}
            />
          </svg>
        </span>
        <span className="kettu-limit__wave-front" style={waveLayerStyle(FRONT_WAVE, width)}>
          <svg viewBox={`0 0 ${svgWidth} ${FRONT_WAVE.rows}`} preserveAspectRatio="none">
            <defs>
              <linearGradient
                id={frontGradId}
                gradientUnits="userSpaceOnUse"
                x1={WAVE_PAD_LEFT}
                y1="0"
                x2={frontX}
                y2="0"
              >
                <stop
                  offset="0%"
                  style={{ stopColor: 'var(--wave-color)', stopOpacity: 'var(--plan-wave-a)' }}
                />
                <stop
                  offset="100%"
                  style={{ stopColor: 'var(--wave-color)', stopOpacity: 'var(--wave-fill-b)' }}
                />
              </linearGradient>
            </defs>
            <path
              d={`M -4 0 L ${frontEdge} L -4 ${FRONT_WAVE.rows} Z`}
              fill={`url(#${frontGradId})`}
            />
            <path d={`M ${frontEdge}`} className="kettu-limit__wave-edge" />
          </svg>
        </span>
      </span>
      <span className="kettu-limit__wave-glint" />
    </span>
  )
}

/**
 * Displays a plan limit percentage and eases the readout in step with the wave fill when
 * toggling between Left and Used. Updates the text node directly during the short rAF ease to
 * avoid per-frame React re-renders, and snaps immediately under reduced motion.
 */
function AnimatedPercent({ value }: { value: number | null }) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const displayedRef = useRef<number | null>(value)

  useIsomorphicLayoutEffect(() => {
    const el = ref.current
    const from = displayedRef.current
    if (
      !el ||
      value === null ||
      from === null ||
      from === value ||
      isReducedMotion() ||
      typeof requestAnimationFrame !== 'function'
    ) {
      displayedRef.current = value
      if (el) el.textContent = formatLimitPercent(value)
      return
    }

    const delta = value - from
    // Keep the prior readout before paint so the number eases instead of snapping on frame 1.
    el.textContent = formatLimitPercent(from)
    let frame = 0
    let start: number | null = null
    let inSchedule = false

    const step = (now: number) => {
      if (start === null) start = now
      const progress = Math.min(1, (now - start) / WAVE_TRANSITION_MS)
      const next = progress >= 1 ? value : Math.round(from + delta * easeOutQuint(progress))
      if (next !== displayedRef.current) {
        displayedRef.current = next
        el.textContent = formatLimitPercent(next)
      }
      if (progress < 1) {
        // Guard against synchronous rAF stubs that never advance timestamps.
        if (inSchedule) {
          displayedRef.current = value
          el.textContent = formatLimitPercent(value)
          return
        }
        inSchedule = true
        frame = requestAnimationFrame(step)
        inSchedule = false
      }
    }

    inSchedule = true
    frame = requestAnimationFrame(step)
    inSchedule = false
    return () => cancelAnimationFrame(frame)
  }, [value])

  return (
    <span ref={ref} className="kettu-limit__value tabular">
      {formatLimitPercent(value)}
    </span>
  )
}

/**
 * 套餐限额分组柔波液面槽：按模型组/服务商聚合，组内窗口以独立柔波液面胶囊双列对照展示。
 * 同时供上下文弹窗（PlanLimits）与侧边栏账号悬浮卡（PlanPart）复用。
 */
function PlanLimitGroups({
  limits,
  holding,
}: {
  limits: PlanLimit[]
  /** 当前会话所选模型对应的受限窗口；传入时会将对应组标为当前并置顶 */
  holding?: PlanLimit[]
}) {
  const { t } = useTranslation(['composer', 'common', 'usage'])
  const now = useNow()
  const view = useLimitView()
  const groups = groupPlanLimits(limits, holding)
  if (groups.length === 0) return null

  const headingOf = (group: PlanLimitGroup): string | null => {
    if (group.kind === 'solo') return null
    if (group.kind === 'group') return group.title
    if (group.kind === 'all') return t('usage.limits.allModels')
    if (group.windowKind === 'seven_day') return t('usage.limits.modelWeekly')
    if (group.windowKind) {
      return t('usage.limits.modelWindow', {
        window: windowLabel({ kind: group.windowKind, count: null, scope: null }),
      })
    }
    return null
  }

  return (
    <div className="kettu-plan-groups">
      {groups.map((group) => {
        const heading = headingOf(group)
        const modelsTip = group.models.length > 0 ? group.models.join(' · ') : null
        const single = group.items.length === 1
        // 组内预先计算各条目的重置时间与附加额度，使同组胶囊保持统一高度；全组均无元信息时走紧凑布局
        const prepared = group.items.map((item) => {
          const { limit } = item
          const stale = isPlanLimitStale(limit, now)
          const reset =
            !stale && limit.resetsAt !== null ? planResetShort(limit.resetsAt, now) : null
          const unit =
            limit.amount?.unit === 'credits'
              ? t('usage:limits.units.credits')
              : limit.amount?.unit === 'requests'
                ? t('usage:limits.units.premiumRequests')
                : limit.amount?.unit
          const amountText = limit.amount
            ? planAmount(
                limit.amount.used,
                limit.amount.total,
                limit.amount.unit,
                unit ?? limit.amount.unit,
              )
            : null
          return { item, stale, reset, amountText }
        })
        const groupHasMeta = prepared.some(({ reset, amountText }) => Boolean(reset || amountText))

        return (
          <div
            key={group.id}
            className="kettu-plan-group"
            data-current={group.current ? '' : undefined}
            data-solo={group.kind === 'solo' ? '' : undefined}
          >
            {heading && (
              <div className="kettu-plan-group__head">
                <span className="kettu-plan-group__name" title={heading}>
                  {group.current && <span className="kettu-plan-group__dot" aria-hidden />}
                  <span>{heading}</span>
                </span>
                {group.current ? (
                  modelsTip ? (
                    <Tooltip>
                      <TooltipTrigger render={<span className="kettu-plan-group__badge" />}>
                        {t('usage.limits.current')}
                      </TooltipTrigger>
                      <TooltipContent>{modelsTip}</TooltipContent>
                    </Tooltip>
                  ) : (
                    <span className="kettu-plan-group__badge">{t('usage.limits.current')}</span>
                  )
                ) : (
                  modelsTip && (
                    <Tooltip>
                      <TooltipTrigger render={<span className="kettu-plan-group__models" />}>
                        {t('usage.limits.models', { count: group.models.length })}
                      </TooltipTrigger>
                      <TooltipContent>{modelsTip}</TooltipContent>
                    </Tooltip>
                  )
                )}
              </div>
            )}
            <div className="kettu-plan-group__grid" data-single={single ? '' : undefined}>
              {prepared.map(({ item, stale, reset, amountText }, index) => {
                const { limit } = item
                const used =
                  limit.usedPercent === null ? null : stale ? 0 : Math.round(limit.usedPercent)
                const shown = used === null ? null : shownPercent(used, view)
                const fill = shown === null ? 0 : Math.min(100, Math.max(0, shown))
                const tier = planWaveTier(limit, now)
                const isFullWidth =
                  single || (index === prepared.length - 1 && prepared.length % 2 === 1)
                return (
                  <div
                    key={limit.window}
                    className="kettu-limit"
                    role="meter"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={fill}
                    aria-label={t(view === 'left' ? 'usage.limits.left' : 'usage.limits.used', {
                      limit: limitLabel(limit),
                    })}
                    data-tier={tier}
                    data-compact={!groupHasMeta ? '' : undefined}
                    data-zero={fill === 0 ? '' : undefined}
                    data-full={fill >= 99 ? '' : undefined}
                  >
                    <PlanWaveFill percent={fill} wide={isFullWidth} />
                    <div className="kettu-limit__row">
                      <span className="kettu-limit__label" title={limitLabel(limit)}>
                        {itemLabel(item)}
                      </span>
                      <AnimatedPercent value={shown} />
                    </div>
                    {groupHasMeta && (
                      <div className="kettu-limit__meta">
                        <span className="kettu-limit__reset tabular">
                          {reset && limit.resetsAt !== null ? (
                            <Tooltip>
                              <TooltipTrigger render={<span className="kettu-limit__reset" />}>
                                <Glyph icon={RefreshIcon} size={10} />
                                <span>{reset}</span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {t('usage.limits.resets', { time: fullTime(limit.resetsAt) })}
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            '\u00a0'
                          )}
                        </span>
                        {amountText && (
                          <span className="kettu-limit__amount tabular" title={amountText}>
                            {amountText}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Compact two-state segmented toggle between Left and Used beside a Plan limits heading. */
function PlanViewToggle() {
  const { t } = useTranslation('common')
  const view = useLimitView()
  const buttons = useRef<Array<HTMLButtonElement | null>>([])

  const select = (next: LimitView) => {
    if (next === view) return
    void useSettingsStore.getState().update({ usage: { limits: next } })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % PLAN_VIEWS.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + PLAN_VIEWS.length) % PLAN_VIEWS.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = PLAN_VIEWS.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    select(PLAN_VIEWS[nextIndex]!)
    buttons.current[nextIndex]?.focus()
  }

  return (
    <span
      role="radiogroup"
      aria-label={t('planView.label')}
      className="kettu-ctx__plan-view"
      data-view={view}
    >
      <span className="kettu-ctx__plan-thumb" aria-hidden />
      {PLAN_VIEWS.map((option, index) => {
        const active = view === option
        return (
          <button
            key={option}
            ref={(el) => {
              buttons.current[index] = el
            }}
            type="button"
            role="radio"
            aria-checked={active}
            data-active={active ? '' : undefined}
            data-view={option}
            tabIndex={active ? 0 : -1}
            className="kettu-ctx__plan-opt"
            onClick={() => select(option)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {t(option === 'left' ? 'planView.left' : 'planView.used')}
          </button>
        )
      })}
    </span>
  )
}

/** Plan limits section at the bottom of the context popover: title, Left/Used toggle, tier chip, and wave cards. */
function PlanLimits({
  agentId,
  limits,
  holding,
  account,
}: {
  agentId?: AgentId | null
  limits: PlanLimit[]
  holding: PlanLimit[]
  account: AgentAccount | null
}) {
  const { t } = useTranslation('composer')
  const agentDot = useAgentDot(agentId ?? null, undefined)
  if (limits.length === 0) return null
  const plan = account?.label ? joinPlanTier(account.label, account.tier) : null
  return (
    <div className="kettu-ctx__plan">
      <div className="kettu-ctx__plan-head">
        <span className="kettu-ctx__plan-title">
          {agentDot && <AgentColorDot color={agentDot} size={6} />}
          <span className="whitespace-nowrap">{t('usage.limits.title')}</span>
          <PlanViewToggle />
        </span>
        {plan && <span className="kettu-ctx__tier">{plan}</span>}
      </div>
      <PlanLimitGroups limits={limits} holding={holding} />
    </div>
  )
}

/** The skeleton rows while no breakdown is here, and the failure with its Retry at the end. */
function BreakdownRows({ label }: { label: string }) {
  return (
    <div aria-label={label} className="kettu-ctx__pad flex flex-col">
      {[4 / 5, 3 / 5, 2 / 3].map((width) => (
        <div key={width} className="flex h-5 items-center">
          <Skeleton className="h-2.5" style={{ width: `${width * 100}%` }} />
        </div>
      ))}
    </div>
  )
}

function BreakdownError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation('common')
  return (
    <div className="flex items-start gap-2 text-small text-tertiary">
      <p className="min-w-0 flex-1">{message}</p>
      <Button variant="outline" size="xs" onClick={onRetry} className="shrink-0">
        {t('actions.retry')}
      </Button>
    </div>
  )
}

function ListPart({ list }: { list: ContextList }) {
  const empty = list.items.length === 0
  return (
    <Collapsible>
      <CollapsibleTrigger
        disabled={empty}
        className="group/list -mx-2 flex h-6 w-[calc(100%+1rem)] items-center gap-1.5 rounded-md px-2 text-secondary outline-none transition-colors duration-(--duration-fast) enabled:hover:bg-hover focus-visible:bg-hover focus-ring"
      >
        <Glyph
          icon={ArrowRight01Icon}
          size={12}
          className={cn(
            'shrink-0 text-tertiary transition-transform duration-(--duration-fast) group-data-panel-open/list:rotate-90 motion-reduce:transition-none',
            empty && 'invisible',
          )}
        />
        <span className="min-w-0 flex-1 truncate text-left">{list.name}</span>
        <span className="text-tertiary tabular">{list.items.length}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className={PANEL}>
        <ul className="mb-1 grid max-h-40 grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 overflow-y-auto pl-4.25 text-small tabular">
          {list.items.map((item, index) => (
            <li key={index} className="contents">
              <span className="truncate" title={item.detail ?? item.name}>
                {item.name}
                {item.detail && <span className="text-tertiary"> · {item.detail}</span>}
              </span>
              <span className="text-right text-tertiary">{item.tokens}</span>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

type EstimateReading = { estimates: ContextEstimates | null } | { error: string }

/**
 * What the agent can load, sized by estimate: a section of its own under the measured context,
 * since these sizes are of everything available and no part of the total above.
 */
function ContextEstimatePart({
  sessionId,
  closed,
  agentName,
}: {
  sessionId: string
  closed: boolean
  agentName?: string
}) {
  const { t } = useTranslation('composer')
  const [reading, setReading] = useState<EstimateReading | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (closed) return
    let current = true
    host('sessions.contextEstimates', { sessionId }).then(
      (estimates) => {
        if (current) setReading({ estimates })
      },
      (error: unknown) => {
        if (current) setReading({ error: errorMessage(error) })
      },
    )
    return () => {
      current = false
    }
  }, [attempt, closed, sessionId])

  const estimates = reading && 'estimates' in reading ? reading.estimates : null
  const disconnected = closed || (reading !== null && 'estimates' in reading && !estimates)
  const failed = !disconnected && reading !== null && !estimates?.skills && !estimates?.mcpServers
  return (
    <section className="kettu-ctx__defs" aria-label={t('usage.estimates.title')}>
      <div className="kettu-ctx__defs-head">
        <span>{t('usage.estimates.title')}</span>
        <span className="kettu-ctx__tag">{t('usage.estimates.tag')}</span>
      </div>
      {disconnected ? (
        <p className="kettu-ctx__defs-note">{t('usage.estimates.disconnected')}</p>
      ) : !reading ? (
        <div aria-label={t('usage.estimates.loading')}>
          {[2 / 5, 3 / 5].map((width) => (
            <div key={width} className="kettu-ctx__def">
              <Skeleton className="h-3" style={{ width: `${width * 100}%` }} />
            </div>
          ))}
        </div>
      ) : failed ? (
        <BreakdownError
          message={
            'error' in reading
              ? t('usage.breakdown.error', { error: reading.error })
              : t('usage.estimates.readFailed')
          }
          onRetry={() => {
            setReading(null)
            setAttempt((n) => n + 1)
          }}
        />
      ) : (
        <>
          <EstimateList name={t('usage.estimates.skills')} items={estimates?.skills ?? null} />
          <EstimateList
            name={t('usage.estimates.mcpServers')}
            items={estimates?.mcpServers ?? null}
          />
          <p className="kettu-ctx__defs-note">
            {t('usage.estimates.note', { agent: agentName || t('usage.estimates.agentFallback') })}
          </p>
        </>
      )}
    </section>
  )
}

/** One kind of definition: its estimated size, opening the size of each. */
function EstimateList({
  name,
  items,
}: {
  name: string
  items: ContextDefinitionEstimate[] | null
}) {
  const { t } = useTranslation('composer')
  const tokenUnit = useTokenUnit()
  const known = items?.map((item) => item.tokens).filter((count) => count !== null) ?? []
  const total = known.reduce((sum, count) => sum + count, 0)
  const estimate = (count: number | null): string => {
    if (count === null) return t('usage.estimates.unavailable')
    const formatted = tokens(count, tokenUnit)
    return count === 0 ? formatted : t('usage.estimates.count', { count: formatted })
  }
  const unknown = !items || (items.length > 0 && known.length === 0)
  const partial = !unknown && known.length < items.length
  const empty = !items || items.length === 0
  return (
    <Collapsible>
      <CollapsibleTrigger disabled={empty} className="group/def kettu-ctx__def">
        <span className="kettu-ctx__def-swatch" aria-hidden />
        <span className="kettu-ctx__def-name">
          <span className="truncate">{name}</span>
          {!empty && (
            <Glyph
              icon={ArrowDown01Icon}
              size={12}
              className="shrink-0 transition-transform duration-(--duration-fast) group-data-panel-open/def:rotate-180 motion-reduce:transition-none"
            />
          )}
        </span>
        {partial && <span className="kettu-ctx__tag">{t('usage.estimates.partial')}</span>}
        <span className="kettu-ctx__def-value tabular">{estimate(unknown ? null : total)}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className={PANEL}>
        <ul className="kettu-ctx__def-items tabular">
          {(items ?? []).map((item, index) => (
            <li key={index}>
              <span className="truncate" title={item.name}>
                {item.name}
              </span>
              <span>{estimate(item.tokens)}</span>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Plan and limit breakdown for sidebar account hover cards, sharing the wave-fill card layout. */
export function PlanPart({
  limits,
  account,
  showHeader = true,
}: {
  limits: PlanLimit[]
  account: AgentAccount | null
  /** Pass false when the hover card already shows the plan tier in its top row. */
  showHeader?: boolean
}) {
  const { t } = useTranslation('composer')
  const plan = account?.label ? joinPlanTier(account.label, account.tier) : null
  if (!showHeader) {
    return <PlanLimitGroups limits={limits} />
  }
  return (
    <div className="flex flex-col gap-2 text-hint">
      <div className="kettu-ctx__plan-head">
        <span className="kettu-ctx__plan-title">
          <span>{t('usage.limits.title')}</span>
          <PlanViewToggle />
        </span>
        {plan && <span className="kettu-ctx__tier">{plan}</span>}
      </div>
      <PlanLimitGroups limits={limits} />
    </div>
  )
}
