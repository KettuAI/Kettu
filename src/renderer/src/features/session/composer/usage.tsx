import { useState } from 'react'
import { Database01Icon, Timer02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Trans } from '@renderer/components/trans'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { selectActiveModelLimit, showsPlanLimitsForAccount } from '@shared/plan-limits'
import { CONTEXT_REFRESH_MS, contextKey, type ContextReport } from '@shared/context'
import type { SessionMcpServer } from '@shared/mcp-insight'
import { Bar } from '@renderer/components/ui/bar'
import { Ring } from '@renderer/components/ui/ring'
import type { LastRequest } from '@shared/model-requests'
import {
  authoritativeExpiry,
  cacheHitOf,
  turnCacheHitOf,
  type CacheExpiry,
  type CacheHit,
  type CachePhase,
  type KnownExpiry,
  type TurnCacheTotals,
} from '@shared/prompt-cache'
import type { AgentId, SessionUsage } from '@shared/thread'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { useCacheLeft, useCachePhase } from '@renderer/features/prompt-cache/cache-phase'
import { planReset, usageTone } from '@renderer/features/sidebar/plan-usage'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import {
  cacheCountdown,
  clockTime,
  fullTime,
  limitLength,
  limitShort,
  tokens,
} from '@renderer/lib/format'
import { errorMessage, sessionHost } from '@renderer/lib/host'
import { limitPercent } from '@renderer/lib/plan-limit'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { refreshExternalQuotas } from '@renderer/stores/external-quotas'
import { useSettingsStore } from '@renderer/stores/settings'
import { contextReadWait, loadContext, refreshLimits } from '@renderer/stores/usage'
import { isBotBoardPanel, useViewStore } from '@renderer/stores/view'
import {
  contextTone,
  METER,
  useContextRead,
  useContextReading,
  useShownCacheHit,
} from './context-reading'
import type { ThemedTrigger } from '@renderer/features/theme-components/active'
import { Glyph } from '@renderer/features/shell/glyph'

const ContextPopoverBody = lazySoon(() =>
  import('./usage-popover').then((module) => ({ default: module.ContextPopoverBody })),
)
const McpToolChangesDialog = lazySoon(() =>
  import('@renderer/features/marketplace/mcp-tool-changes').then((module) => ({
    default: module.McpToolChangesDialog,
  })),
)

const MINUTE = 60_000
const HOUR = 60 * MINUTE

const hitPercent = (share: number | null): string =>
  share === null ? '\u2014' : `${Math.round(share * 100)}%`

/** Active model's tightest non-expired plan limit, switching to active resource packs when covered. */
function activeModelLimit(limits: PlanLimit[], now: number): PlanLimit | null {
  return selectActiveModelLimit(limits, now)
}

/**
 * The prompt cache on the composer's tray: a timer and the countdown, only when the agent reports
 * the cache's lifetime, since an estimated one would put a misleading clock on the tray. Its hit
 * rate is in the popover.
 */
export function CacheButton({
  cache,
  lastRequest,
  turnCache,
  running,
  used,
  trigger,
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
  trigger?: ThemedTrigger
}) {
  const { t } = useTranslation('composer')
  const timed = authoritativeExpiry(cache)
  const phase = useCachePhase(timed)
  // Counts down to the second; this leaf re-renders alone, and the shared clock stops when hidden.
  const time = useCacheLeft(timed?.expiresAt ?? null, cacheCountdown, true)
  if (!timed || !phase) return null
  const turnHit = turnCacheHitOf(turnCache)
  const lastHit = cacheHitOf(lastRequest)
  const hit = turnHit ?? lastHit
  const singleStepHit = turnHit !== null && turnHit.requests > 1 ? lastHit : null
  const expired = phase === 'expired'
  const warn = phase === 'ending' && !running
  const label = expired ? t('usage.cache.expired') : (time ?? '')
  return (
    <Popover>
      <PopoverTrigger
        nativeButton={trigger?.native ?? true}
        render={
          trigger?.element ?? (
            <button
              type="button"
              aria-label={t('usage.cache.button', { time: label })}
              data-phase={phase}
              data-tone={warn ? 'warn' : undefined}
              data-expired={expired ? '' : undefined}
              className="ui-as-tray-link kettu-tray-link--meter kettu-tray-link--cache"
            />
          )
        }
      >
        {!trigger && (
          <span
            className="kettu-tray-cache__ttl"
            data-state={expired ? 'expired' : warn ? 'warn' : 'ok'}
          >
            <Glyph icon={Timer02Icon} size={13} className="kettu-tray-cache__icon" />
            <span className="tabular kettu-tray-cache__label">{label}</span>
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="kettu-pop w-70">
        <CachePart
          cache={timed}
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
  const leftSeconds = useCacheLeft(cache.expiresAt, (ms) => Math.ceil(ms / 1000), true) ?? 0
  const left = leftSeconds * 1000
  const expired = phase === 'expired'
  const read = tokens(used, tokenUnit)
  const hours = cache.ttl % HOUR === 0
  const count = hours ? cache.ttl / HOUR : Math.round(cache.ttl / MINUTE)
  const share = Math.min(1, Math.max(0, left / cache.ttl))
  return (
    <div className="kettu-cache">
      <Ring look="arc" value={share} size={57} width={5} className="kettu-cache__arc" />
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

/**
 * How much of the context is used, as a ring and its percentage, and before them a plan limit
 * nearing its end and, when chosen, the latest request's cache hit, on the composer's tray. It opens a compact context usage card with a progress bar
 * and optional breakdown, followed by the session's tokens and the plan's limits.
 */
export function ContextButton({
  sessionId,
  agentId,
  limitAgentId,
  externalSourceKey,
  agentName,
  idle,
  closed,
  reports,
  direct,
  live,
  estimates,
  usage,
  lastRequest,
  context,
  limits,
  holding,
  account,
  model,
  effort,
  showsUsed,
  subagent,
  trigger,
}: {
  sessionId: string
  agentId: AgentId
  /** Target agent ID for refreshing plan limits during a pending switch; defaults to agentId, or null to skip. */
  limitAgentId?: AgentId | null
  /** External quota source key refreshed when opening the popover on a custom Model API session. */
  externalSourceKey?: string | null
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
  /** Latest main-thread request, whose cache hit the tray can show. */
  lastRequest?: LastRequest | null
  context?: ContextReport
  limits: PlanLimit[]
  /** Of `limits`, those that hold this session's model back, which the tray warns about. */
  holding: PlanLimit[]
  account: AgentAccount | null
  /** The model's name, for the card's chip. */
  model: string | null
  /** The effort's name, after the model's in the card's chip. */
  effort?: string | null
  /** The tray also says how many tokens are used. */
  showsUsed?: boolean
  /** A sub-agent's context: its agent counts the total but breaks down only the parent's. */
  subagent?: boolean
  trigger?: ThemedTrigger
}) {
  const { t } = useTranslation('composer')
  const limitView = useLimitView()
  const tokenUnit = useTokenUnit()
  const indicators = useSettingsStore((s) => s.settings.usage.indicators)
  const [open, setOpen] = useState(false)
  // The review dialog lives outside the popover, which would otherwise stack over it.
  const [reviewing, setReviewing] = useState<SessionMcpServer | null>(null)
  const now = useNow()
  const subscribed = showsPlanLimitsForAccount(account, limits)
  const activeLimit = subscribed ? activeModelLimit(holding, now) : null
  const showContext = indicators.includes('context')
  const showQuota = indicators.includes('quota')
  const hasQuota = showQuota && activeLimit !== null && activeLimit.usedPercent !== null
  const quotaReset =
    hasQuota && activeLimit?.resetsAt && activeLimit.resetsAt > now
      ? planReset(activeLimit.resetsAt, now)
      : null
  // The reset time matters on the tray only once the limit is used up.
  const resetText = activeLimit?.state === 'reached' ? quotaReset : null
  const hasContext = showContext && usage !== null
  const cacheHit = useShownCacheHit(sessionId, lastRequest)
  const hasCacheHit = indicators.includes('cacheHit') && cacheHit !== null
  const cacheHitText = t('usage.lastRequest.cacheHit', { percent: hitPercent(cacheHit) })
  const sidePanelAvailable = useViewStore(
    (s) => s.main.kind !== 'bot' && !isBotBoardPanel(s, sessionId),
  )
  const { pushed, read, shown, pending } = useContextReading(sessionId, closed, usage, context)
  // Older hosts answer on demand; current hosts push every direct snapshot with the session. A
  // closed session's agent is asked only from the popover, since a read starts it.
  const key = !pending && usage && usage.size > 0 ? contextKey(usage) : null
  const waiting = !!key && (!read || (!read.loading && read.key !== key))
  useContextRead(sessionId, key, direct && !closed && !context && !read?.error && waiting)
  if (!trigger && !hasContext && !hasQuota && !hasCacheHit) return null
  const sized = !!shown && shown.size > 0
  const share = !pending && sized ? shown.used / shown.size : 0
  const tone = pending ? 'low' : contextTone(share)
  const percent = Math.min(100, Math.max(0, Math.round(share * 100)))
  const quotaPercent = hasQuota && activeLimit ? limitPercent(activeLimit, limitView) : null
  const quotaLevel = activeLimit ? METER[usageTone(activeLimit)] : 'ok'
  const quotaAlert = quotaLevel === 'high' || quotaLevel === 'full'
  const quotaTitle =
    hasQuota && activeLimit?.resetsAt && activeLimit.resetsAt > now
      ? quotaReset
        ? `${quotaReset} (${fullTime(activeLimit.resetsAt)})`
        : t('usage.limits.resets', { time: fullTime(activeLimit.resetsAt) })
      : undefined
  const shownAutoCompact =
    shown &&
    shown.size > 0 &&
    typeof shown.autoCompactWindow === 'number' &&
    Number.isFinite(shown.autoCompactWindow) &&
    shown.autoCompactWindow > 0 &&
    shown.autoCompactWindow < shown.size
      ? shown.autoCompactWindow
      : null
  const contextTitle = !hasContext
    ? undefined
    : !pending && read?.error
      ? t('usage.breakdown.refreshFailed')
      : !pending && shown && shown.size > 0
        ? [
            t('usage.context.summary', {
              percent,
              used: tokens(shown.used, tokenUnit),
              size: tokens(shown.size, tokenUnit),
            }),
            ...(shownAutoCompact !== null
              ? [t('usage.context.autoCompactAt', { size: tokens(shownAutoCompact, tokenUnit) })]
              : []),
          ].join(' · ')
        : !pending
          ? t('usage.window.unknown')
          : undefined
  const ariaParts: string[] = []
  if (hasCacheHit) ariaParts.push(cacheHitText)
  if (hasQuota && activeLimit && quotaPercent !== null) {
    ariaParts.push(
      t(limitView === 'left' ? 'usage.limits.left' : 'usage.limits.used', {
        limit: `${limitShort(activeLimit)} ${quotaPercent}%`,
      }),
    )
  }
  if (resetText && activeLimit?.resetsAt) {
    ariaParts.push(t('usage.limits.resets', { time: fullTime(activeLimit.resetsAt) }))
  }
  if (hasContext) {
    ariaParts.push(
      pending
        ? t('usage.contextPending')
        : !sized
          ? t('usage.window.unknown')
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
    } else if (externalSourceKey) {
      refreshExternalQuotas(sessionHost(sessionId), { sourceKey: externalSourceKey }).catch(
        (error: unknown) =>
          console.warn(`Could not read the external quotas: ${errorMessage(error)}`),
      )
    }
    if (pending) return
    const own = closed ? read : context
    const stale =
      !own?.breakdown || own.error || Date.now() - own.breakdown.observedAt >= CONTEXT_REFRESH_MS
    // Asked by hand, a direct read goes ahead of the pause; the card reads a report after it.
    if (reports && (idle || live) && usage && (!own || (!own.loading && stale))) {
      if (direct || contextReadWait(sessionId) === 0) {
        loadContext(sessionId, contextKey(usage), direct)
      }
    }
  }
  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger
          nativeButton={trigger?.native ?? true}
          render={
            trigger?.element ?? (
              <button
                type="button"
                data-pending={pending ? '' : undefined}
                aria-label={ariaLabel}
                title={!pending && read?.error ? t('usage.breakdown.refreshFailed') : undefined}
                className="ui-as-tray-link kettu-tray-link--meter"
              />
            )
          }
        >
          {!trigger && hasCacheHit && (
            <span className="kettu-tray-hit" title={cacheHitText}>
              <Glyph icon={Database01Icon} size={13} />
              <span className="tabular kettu-tray-hit__percent">{hitPercent(cacheHit)}</span>
            </span>
          )}
          {!trigger && hasQuota && activeLimit && quotaPercent !== null && (
            <span
              className="kettu-tray-quota"
              data-level={quotaLevel}
              data-alert={quotaAlert ? '' : undefined}
              title={quotaTitle}
            >
              <Bar className="kettu-tray-quota__bar" value={quotaPercent} />
              <span className="kettu-tray-quota__window">{limitLength(activeLimit)}</span>
              <span className="tabular kettu-tray-quota__percent">{quotaPercent}%</span>
              {resetText && <span className="tabular kettu-tray-quota__reset">{resetText}</span>}
            </span>
          )}
          {!trigger && hasContext && (
            <span
              className="kettu-tray-context"
              data-level={pending ? 'ok' : METER[tone]}
              title={contextTitle}
            >
              <Ring
                value={Math.min(1, Math.max(0, share))}
                className="kettu-meter-ring"
                data-level={METER[tone]}
              />
              <span className="tabular kettu-tray-meter__percent">
                {pending || !sized ? '—' : `${read?.error ? '≈' : ''}${percent}%`}
              </span>
              {showsUsed && !pending && sized && (
                <span className="tabular kettu-tray-context__used">
                  {tokens(shown.used, tokenUnit)}
                </span>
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
          <PartBoundary>
            <ContextPopoverBody
              sessionId={sessionId}
              agentId={agentId}
              limitAgentId={limitAgentId}
              externalSourceKey={externalSourceKey}
              agentName={agentName}
              idle={idle}
              closed={closed}
              reports={reports}
              direct={direct}
              live={live}
              estimates={estimates}
              shown={shown}
              read={read}
              pushed={pushed}
              model={model}
              effort={effort}
              subagent={subagent}
              subscribed={subscribed}
              limits={limits}
              holding={holding}
              account={account}
              sidePanelAvailable={sidePanelAvailable}
              onClose={() => setOpen(false)}
              onReview={setReviewing}
            />
          </PartBoundary>
        </PopoverContent>
      </Popover>
      {reviewing && (
        <PartBoundary>
          <McpToolChangesDialog
            server={{ id: reviewing.serverId, title: reviewing.title }}
            changes={reviewing.changes ?? null}
            hostId={sessionHost(sessionId)}
            open
            onOpenChange={(next) => {
              if (!next) setReviewing(null)
            }}
          />
        </PartBoundary>
      )}
    </>
  )
}
