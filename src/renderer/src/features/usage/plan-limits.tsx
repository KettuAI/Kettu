import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowReloadHorizontalIcon,
  Clock01Icon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ProviderBalance } from '@shared/agent-host'
import {
  associatedProfilesSummary,
  EMPTY_REQUESTED_PLAN_LIMITS,
  mergeRequestedPlanLimits,
  selectPlanLimitReads,
  type PlanLimitReadWay,
  type RequestedPlanLimitReads,
} from '@shared/plan-accounts'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { PlanRings } from '@renderer/components/plan-rings'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { countdown, planReset, planResetShort } from '@renderer/features/sidebar/plan-usage'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import {
  balanceLabel,
  fullTime,
  limitLabel,
  limitLength,
  limitShort,
  limitShortScope,
  longAgo,
  monthDayTime,
  planAmount,
  planBalance,
  shortAgo,
} from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { shownPercent } from '@renderer/lib/plan-limit'
import { useNow } from '@renderer/lib/use-now'
import {
  agentsOn,
  isRunnableHarness,
  useAgentsStore,
  usePlanReadings,
} from '@renderer/stores/agents'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import {
  planLimitWays,
  readLimitsThrough,
  useUsageHost,
  useUsageHostAgents,
  useUsageHostAway,
} from '@renderer/stores/usage'
import { useHostName } from '@renderer/stores/window-host'
import {
  PLAN_CARD_DETAIL_WINDOW_LIMIT,
  planCardResetPlan,
  planColumns,
  resetsAhead,
  ringStroke,
  usageCards,
  windowPace,
  type LimitRead,
  type UsageCard,
  type WindowPace,
  type WindowResetSlot,
} from './plan-cards'
import { SpendResetDialog } from './spend-reset'
import { wholePercent } from './text'

const RINGS = 80
/** A reading this old says on its card how long ago it was taken. */
const STALE = 60 * 60_000
const HOUR = 60 * 60_000
const EMPTY_LIMIT_WAYS: ReadonlyMap<string, readonly PlanLimitReadWay[]> = new Map()

/** A time ahead in one unit or two at most, rounded to the hour past one: "42m", "2h", "1d 5h". */
function roughly(ms: number): string {
  return (ms < HOUR ? countdown(ms) : countdown(Math.round(ms / HOUR) * HOUR)) ?? ''
}

/**
 * The plans as they stand, across the page: a card per account that reports limits, as many to
 * a row as leave the last row fullest, then one line for the agents with usage that report none.
 * Past two full rows the rest folds away, so the page's own figures stay in view. They are the
 * shown hosts', an account once however many computers it is signed in on, with its newest
 * reading from any of them.
 */
export function PlanLimits({ used }: { used: Readonly<Record<string, readonly AgentId[]>> }) {
  const host = useUsageHost()
  // 用量页切换设备筛选后重新读取目标范围的计划限额。
  return <HostPlanLimits key={host.kind === 'all' ? '*' : (host.hostId ?? '')} used={used} />
}

function HostPlanLimits({ used }: { used: Readonly<Record<string, readonly AgentId[]>> }) {
  const { t } = useTranslation('usage')
  const now = useNow()
  const shownHosts = useUsageHostAgents()
  const readings = usePlanReadings()
  const away = useUsageHostAway() !== null
  const onlineHosts = useHostsStore((s) =>
    otherHosts(s)
      .filter((h) => h.connection.state === 'online')
      .map((h) => h.id)
      .join('\0'),
  )
  // Read afresh when the page opens and reactively as async `used`, agents, or host reachability
  // populate: each visible account once per mount, through one of its computers.
  const [requested, setRequested] = useState<RequestedPlanLimitReads>(EMPTY_REQUESTED_PLAN_LIMITS)
  const [reads, setReads] = useState<Partial<Record<string, LimitRead>>>({})
  const [open, setOpen] = useState(false)

  const nextReads = away
    ? EMPTY_LIMIT_WAYS
    : selectPlanLimitReads({
        away,
        shownHosts,
        readings,
        used,
        waysByKey: (() => {
          const online = new Set(onlineHosts ? onlineHosts.split('\0') : [])
          return planLimitWays((hostId) => hostId === null || online.has(hostId))
        })(),
        requested,
      })
  if (nextReads.size > 0) {
    setRequested((was) => mergeRequestedPlanLimits(was, nextReads))
    setReads((was) => {
      const next = { ...was }
      for (const key of nextReads.keys()) next[key] = 'reading'
      return next
    })
  }

  const dispatchedRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    for (const [key, ways] of requested.entries) {
      if (dispatchedRef.current.has(key)) continue
      dispatchedRef.current.add(key)
      readLimitsThrough(ways).then(
        () => {
          if (!mountedRef.current) return
          setReads((was) => {
            if (!(key in was)) return was
            const next = { ...was }
            delete next[key]
            return next
          })
        },
        (error: unknown) => {
          console.warn(`Could not read the plan limits: ${errorMessage(error)}`)
          if (!mountedRef.current) return
          setReads((was) => ({ ...was, [key]: 'failed' }))
        },
      )
    }
  }, [requested.entries])
  const { cards, unreported, limitsOff } = usageCards(shownHosts, readings, used, reads, now)
  // 停留 Usage 页期间若任意卡片的重置窗口到期，立即按窗口签名去重触发补刷。
  const expiredRef = useRef<Map<string, string>>(new Map())
  const expiredTokens = cards
    .map((card) => {
      const expired = card.rings
        .filter(
          (ring) =>
            ring.limit.resetsAt !== null &&
            ring.limit.resetsAt <= now &&
            ring.limit.observedAt < ring.limit.resetsAt,
        )
        .map((ring) => `${ring.limit.window}@${ring.limit.resetsAt}`)
      return expired.length > 0 ? `${card.key}=${expired.join(',')}` : null
    })
    .filter((entry): entry is string => entry !== null)
    .join('\n')
  useEffect(() => {
    if (away || !expiredTokens) {
      if (!expiredTokens) expiredRef.current.clear()
      return
    }
    const waysByKey = planLimitWays()
    const currentKeys = new Set<string>()
    for (const line of expiredTokens.split('\n')) {
      const sep = line.indexOf('=')
      if (sep <= 0) continue
      const cardKey = line.slice(0, sep)
      const sig = line.slice(sep + 1)
      currentKeys.add(cardKey)
      if (expiredRef.current.get(cardKey) === sig) continue
      const matchedWays = [...waysByKey].find(
        ([wayKey]) => wayKey === cardKey || cardKey.startsWith(`${wayKey}:`),
      )?.[1]
      if (!matchedWays || matchedWays.length === 0) continue
      expiredRef.current.set(cardKey, sig)
      void readLimitsThrough(matchedWays).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    for (const key of expiredRef.current.keys()) {
      if (!currentKeys.has(key)) expiredRef.current.delete(key)
    }
  }, [away, expiredTokens])
  const view = useLimitView()
  const named = shownHosts.length > 1
  const read = Math.max(0, ...cards.map((card) => card.readAt ?? 0))
  const locale = currentLocale()
  const listFormat = new Intl.ListFormat(locale, { type: 'conjunction' })
  const notReportedNote =
    unreported.length > 0
      ? t('limits.notReported', {
          name: listFormat.format(unreported.map((a) => a.name)),
          count: unreported.length,
        })
      : null
  const limitsOffNote =
    limitsOff.length > 0
      ? t('limits.limitsOff', { name: listFormat.format(limitsOff.map((a) => a.name)) })
      : null
  const note = [notReportedNote, limitsOffNote]
    .filter(Boolean)
    .join(locale.startsWith('zh') ? '' : ' ')
  // The resets after the cards are one more card, while any card has a window.
  const resets = cards.some((card) => card.rings.length > 0) ? resetsAhead(cards, now) : null
  const columns = planColumns(cards.length + (resets ? 1 : 0))
  const fold = columns * 2 - (resets ? 1 : 0)
  const shown = open || cards.length <= fold ? cards : cards.slice(0, fold)
  const hidden = cards.slice(fold)
  const near = hidden.filter((card) =>
    card.rings.some((ring) => ring.level === 'warn' || ring.level === 'bad'),
  ).length
  const paced =
    view === 'used' &&
    cards.some((card) => card.rings.some((ring) => windowPace(ring.limit, now) !== null))
  const head = [
    cards.length > 0 ? t('limits.accounts', { count: cards.length }) : null,
    read > 0 ? t('limits.read', { ago: longAgo(read, now) }) : null,
  ].filter(Boolean)
  return (
    <section className="k-u-sec k-u-span-12" aria-labelledby="plan-limits-title">
      <header className="k-u-sec__head">
        <h2 id="plan-limits-title">{t('limits.title')}</h2>
        {head.length > 0 && <span className="k-u-meta">{head.join(' · ')}</span>}
        <span className="k-u-sec__keys">
          {paced && (
            <span className="k-u-key">
              <PassedKey />
              {t('limits.passedKey')}
            </span>
          )}
          {note && (
            <span className="k-u-key" title={note}>
              <Icon icon={InformationCircleIcon} size={13} />
              <span className="k-u-key__text">{note}</span>
            </span>
          )}
          {cards.length > 0 && <LimitViewSwitch />}
        </span>
      </header>
      {cards.length === 0 ? (
        <div className="k-u-card k-u-pad">
          <p className="k-u-none">{t('limits.none')}</p>
        </div>
      ) : (
        <div className="k-u-plans" data-cols={columns}>
          {shown.map((card) => (
            <PlanCard key={card.key} card={card} named={named} now={now} />
          ))}
          {resets && <ResetsAhead resets={resets} now={now} />}
        </div>
      )}
      {hidden.length > 0 && (
        <button
          type="button"
          className="k-u-plans__more"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? t('limits.showFewer') : t('limits.showMore', { count: hidden.length })}
          {!open && near > 0 && (
            <span className="k-u-plans__near">{t('limits.near', { count: near })}</span>
          )}
          <Icon icon={ArrowDown01Icon} size={13} />
        </button>
      )}
    </section>
  )
}

/** The legend's ring: its track, the part passed a step darker, and a short use. */
function PassedKey() {
  return (
    <PlanRings
      rings={[{ id: 'key', percent: 25, level: 'ok', passed: 0.62 }]}
      size={13}
      stroke={2.6}
      gap={0}
      className="k-u-key__ring"
    />
  )
}

/**
 * The windows that reset within the next week, the soonest first, each with its account and how
 * much of it is used; a used-up one in the error color.
 */
function ResetsAhead({ resets, now }: { resets: ReturnType<typeof resetsAhead>; now: number }) {
  const { t } = useTranslation('usage')
  const view = useLimitView()
  const hostName = useHostName()
  return (
    <section className="k-u-card k-u-resets" aria-labelledby="resets-ahead-title">
      <header className="k-u-card__head">
        <h3 id="resets-ahead-title">{t('limits.resets.title')}</h3>
        <span className="k-u-meta">{t('limits.resets.next')}</span>
      </header>
      {resets.length === 0 ? (
        <p className="k-u-resets__none">{t('limits.resets.none')}</p>
      ) : (
        <ol className="k-u-resets__list">
          {resets.map(({ key, card, ring, at }) => {
            const when = planResetShort(at, now)
            const window = limitShort(ring.limit, ' · ')
            const percent = shownPercent(ring.percent, view)
            const host = card.showHostLabel ? hostName(card.hostId) : null
            const whoLabel = host ? `${card.name} (${host})` : card.name
            return (
              <Tooltip key={key}>
                <TooltipTrigger
                  render={
                    <li
                      className="k-u-resets__row"
                      data-level={ring.level}
                      data-host={host !== null || undefined}
                      aria-label={t('limits.resets.row', {
                        window: `${whoLabel} · ${limitLabel(ring.limit)}`,
                        time: monthDayTime(at),
                        percent: t(view === 'left' ? 'limits.percentLeft' : 'limits.percentUsed', {
                          percent,
                        }),
                      })}
                    />
                  }
                >
                  <span aria-hidden className="k-u-resets__pin" />
                  <b aria-hidden className="k-num">
                    {when}
                  </b>
                  {host ? (
                    <span aria-hidden className="k-u-resets__who k-u-resets__who--stacked">
                      <AgentMark agent={card.agentId} hostId={card.hostId} size={13} />
                      <span className="k-u-resets__stack">
                        <span>{`${card.name} · ${window}`}</span>
                        <span className="k-u-resets__sub">{host}</span>
                      </span>
                    </span>
                  ) : (
                    <span aria-hidden className="k-u-resets__who">
                      <AgentMark agent={card.agentId} hostId={card.hostId} size={13} />
                      <span>{`${card.name} · ${window}`}</span>
                    </span>
                  )}
                  <span aria-hidden className="k-num k-u-resets__pct" data-level={ring.level}>
                    {percent}%
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {`${host ? `${host} · ` : ''}${limitLabel(ring.limit)} · ${monthDayTime(at)}`}
                </TooltipContent>
              </Tooltip>
            )
          })}
        </ol>
      )}
    </section>
  )
}

/**
 * An account's card: its mark, name and tier, then a ring per window beside a line per window,
 * the longest outside and first; then a line of the next reset and what the account holds beyond
 * its windows, and with several computers shown, a line of those it is on. A reading over an hour
 * old says how long ago it was taken, on that line or else beside the name. Hovered or focused,
 * it lists when each window resets and what each computer calls the account.
 */
function PlanCard({ card, named, now }: { card: UsageCard; named: boolean; now: number }) {
  const { t } = useTranslation('usage')
  const hostName = useHostName()
  const hostInfo = useHostInfo(card.hostId)
  const host = hostName(card.hostId)
  const installed = useAgentsStore((s) => {
    const agent = agentsOn(s, card.hostId).byId[card.agentId]
    return agent ? isRunnableHarness(agent) : true
  })
  const failed = card.state === 'failed'
  const [spending, setSpending] = useState(false)
  const resets = card.resets
  const view = useLimitView()
  const where = [...new Set(card.places.map((place) => hostName(place.hostId)))]
  const profiles = associatedProfilesSummary(card.places, hostName)
  const profilesText = profiles
    ? t('limits.profiles', {
        count: profiles.count,
        names: profiles.entries
          .map((entry) =>
            entry.hostName
              ? t('limits.profileOnHost', { name: entry.name, host: entry.hostName })
              : entry.name,
          )
          .join(' · '),
      })
    : null
  const cardLabel = [card.name, card.showHostLabel ? host : null, card.plan, profilesText]
    .filter(Boolean)
    .join(', ')
  const hoverTitle = [card.name, card.showHostLabel ? host : null, card.plan]
    .filter(Boolean)
    .join(' · ')
  const amountOf = (balance: ProviderBalance): string =>
    planBalance(
      balance.amount,
      balance.currency,
      balance.currency === 'credits'
        ? t('limits.units.credits')
        : balance.currency === 'requests'
          ? t('limits.units.premiumRequests')
          : balance.currency,
    )
  const balanceRows = (card.balances ?? []).map((balance) => (
    <span key={`${balance.label}/${balance.currency}`} className="k-u-plan__balance">
      <span>{balanceLabel(balance.label)}</span>
      <b>{amountOf(balance)}</b>
    </span>
  ))
  // With windows, balances leave their lines for the card's end line; without, they stay by the ring.
  const holds = card.rings.length > 0 ? (card.balances ?? []) : []
  const credits = resets && resets.count > 0 ? resets : null
  const creditsText =
    credits &&
    `${t('resets.count', { count: credits.count })} · ${
      credits.each === null
        ? t('resets.unknown')
        : credits.each[0]!.until === null
          ? t('resets.never')
          : t('resets.until', { time: monthDayTime(credits.each[0]!.until) })
    }`
  // 统一规划单卡内各窗口与底栏的重置时间归宿，确保同一窗口倒计时整卡只展示一次。
  const resetPlan = planCardResetPlan(card.rings, now)
  const hasInlineReset = resetPlan.windows.some((slot) => slot.resetPlacement === 'inline-wide')
  const footerReset = resetPlan.footerReset
  const next = footerReset.kind === 'compact-next' ? footerReset.ring.limit : null
  const nextText =
    next &&
    t('limits.nextReset', {
      window: limitLabel(next),
      time: fullTime(next.resetsAt!),
    })
  const hasExtras = holds.length > 0 || credits !== null
  const showEnd = footerReset.kind !== 'none' || hasExtras
  const compactOnlyEnd = footerReset.kind === 'compact-next' && !hasExtras
  const extrasOnlyEnd = footerReset.kind === 'none' && hasExtras
  const age = !failed && card.readAt !== null && now - card.readAt > STALE && (
    <span className="k-u-plan__age" title={t('limits.read', { ago: longAgo(card.readAt, now) })}>
      <Icon icon={Clock01Icon} size={12} />
      <span aria-hidden>{shortAgo(card.readAt, now)}</span>
      <span className="sr-only">{t('limits.read', { ago: longAgo(card.readAt, now) })}</span>
    </span>
  )
  const face = (
    <>
      <div className="k-u-plan__head">
        <header>
          <AgentMark agent={card.agentId} hostId={card.hostId} size={16} mono={!installed} />
          <b>{card.name}</b>
          {!named && age}
          {failed ? (
            <span className="k-u-tier k-u-tier--bad">{t('limits.failed')}</span>
          ) : (
            card.tier && <span className="k-u-tier">{card.tier}</span>
          )}
        </header>
        {card.showHostLabel && (
          <span className="k-u-plan__host">
            <HostIcon platform={hostInfo.platform} className="k-u-plan__host-icon" />
            <span>{host}</span>
          </span>
        )}
        {profilesText && (
          <span className="k-u-plan__profiles" title={profilesText}>
            {profilesText}
          </span>
        )}
      </div>
      {card.state === 'reading' ? (
        <div aria-busy className="k-u-plan__body">
          <span className="sr-only">{t('limits.reading')}</span>
          <span aria-hidden className="k-u-rings--empty" data-reading />
          <span aria-hidden className="k-u-plan__reading">
            <span className="k-u-bone" style={{ width: '80%' }} />
            <span className="k-u-bone" style={{ width: '60%' }} />
            {balanceRows}
          </span>
        </div>
      ) : card.rings.length === 0 ? (
        <div className="k-u-plan__body">
          <span aria-hidden className="k-u-rings--empty" />
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            {(failed || balanceRows.length === 0) && (
              <span className="k-u-plan__none" data-failed={failed || undefined}>
                {failed ? t('limits.neverRead') : t('limits.notYet')}
              </span>
            )}
            {balanceRows}
          </span>
        </div>
      ) : (
        <div className="k-u-plan__body">
          <PlanRings
            rings={[...card.rings].reverse().map((ring) => ({
              id: ring.limit.window,
              percent: shownPercent(ring.percent, view),
              level: ring.level,
              passed: view === 'used' ? windowPace(ring.limit, now)?.passed : null,
            }))}
            size={RINGS}
            {...ringStroke(card.rings.length, RINGS)}
            className="k-u-rings"
          />
          <div
            className="k-u-plan__lines"
            data-two={card.rings.length <= PLAN_CARD_DETAIL_WINDOW_LIMIT || undefined}
            data-inline-reset={hasInlineReset || undefined}
          >
            {resetPlan.windows.map((slot) => (
              <WindowLine key={slot.ring.limit.window} slot={slot} now={now} />
            ))}
            {failed && card.readAt !== null && (
              <span className="k-u-plan__last">
                {t('limits.lastRead', { ago: longAgo(card.readAt, now) })}
              </span>
            )}
          </div>
        </div>
      )}
      {resets?.error && <span className="k-u-plan__last">{t(`resets.error.${resets.error}`)}</span>}
      {showEnd && (
        <div
          className="k-u-plan__end"
          data-compact-only={compactOnlyEnd || undefined}
          data-extras-only={extrasOnlyEnd || undefined}
        >
          {next ? (
            <span className="k-u-plan__next" data-compact-only title={nextText ?? undefined}>
              <Icon icon={Clock01Icon} size={13} />
              <b aria-hidden className="k-num">
                {planResetShort(next.resetsAt!, now)}
              </b>
              <span aria-hidden>· {limitShort(next, ' · ')}</span>
              <span className="sr-only">{nextText}</span>
            </span>
          ) : (
            footerReset.kind === 'not-started' && (
              <span className="k-u-plan__next">
                <Icon icon={Clock01Icon} size={13} />
                <span>{t('limits.notStarted')}</span>
              </span>
            )
          )}
          {hasExtras && (
            <span className="k-u-plan__extras">
              {holds.map((balance) => (
                <span
                  key={`${balance.label}/${balance.currency}`}
                  className="k-u-plan__extra"
                  title={`${balanceLabel(balance.label)} ${amountOf(balance)}`}
                >
                  <span>{balanceLabel(balance.label)}</span>
                  <b className="k-num">{amountOf(balance)}</b>
                </span>
              ))}
              {credits && (
                <span className="k-u-plan__extra" title={creditsText!}>
                  <Icon icon={ArrowReloadHorizontalIcon} size={13} />
                  <b aria-hidden className="k-num">
                    {credits.count}
                  </b>
                  <span className="sr-only">{creditsText}</span>
                </span>
              )}
              {credits?.each && (
                <button
                  type="button"
                  className="k-u-plan__use"
                  onClick={(event) => {
                    event.stopPropagation()
                    setSpending(true)
                  }}
                >
                  {t('resets.use')}
                </button>
              )}
            </span>
          )}
        </div>
      )}
      {named && (
        <footer className="k-u-plan__foot">
          <span className="k-u-plan__where">
            {card.showHostLabel ? t('limits.perHost') : where.join(' · ')}
          </span>
          {age}
        </footer>
      )}
    </>
  )
  const dialog = spending && resets?.each && resets.each.length > 0 && (
    <SpendResetDialog
      account={card.email ?? card.name}
      resets={resets}
      each={resets.each}
      onClose={() => setSpending(false)}
    />
  )
  if (card.rings.length === 0) {
    return (
      <article
        aria-label={cardLabel}
        className="k-u-card k-u-plan"
        data-failed={failed || undefined}
      >
        {face}
        {dialog}
      </article>
    )
  }
  return (
    <>
      {dialog}
      <HoverCard>
        <HoverCardTrigger
          delay={150}
          closeDelay={100}
          render={
            <article
              tabIndex={0}
              aria-label={cardLabel}
              className="k-u-card k-u-plan"
              data-failed={failed || undefined}
            />
          }
        >
          {face}
        </HoverCardTrigger>
        <HoverCardContent side="bottom" align="start" sideOffset={6} className="w-80">
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-1.5 text-hint">
            <span className="col-span-3 truncate font-medium text-primary">{hoverTitle}</span>
            {resetPlan.windows.map(({ ring, pace }) => (
              <span key={ring.limit.window} className="contents">
                <span className="text-tertiary">{limitLabel(ring.limit)}</span>
                <span className="text-right font-medium text-primary tabular-nums">
                  {shownPercent(ring.percent, view)}%
                </span>
                <span
                  className="text-right whitespace-nowrap text-secondary"
                  title={
                    ring.limit.resetsAt !== null && ring.limit.resetsAt > now
                      ? fullTime(ring.limit.resetsAt)
                      : undefined
                  }
                >
                  {ring.limit.resetsAt === null ? '' : (planReset(ring.limit.resetsAt, now) ?? '')}
                </span>
                {pace && !ring.reached && (
                  <span
                    className="col-span-3 -mt-1 truncate text-tertiary data-out:text-(--warning)"
                    data-out={pace.outAt !== null || undefined}
                  >
                    <PaceText pace={pace} now={now} />
                  </span>
                )}
              </span>
            ))}
            {resets?.each?.map((credit, index) => (
              <span key={credit.id} className="contents">
                <span className="col-span-2 truncate text-tertiary">
                  {index === 0 ? t('resets.count', { count: resets.count }) : ''}
                </span>
                <span className="text-right whitespace-nowrap text-secondary">
                  {credit.until === null
                    ? t('resets.never')
                    : t('resets.until', { time: monthDayTime(credit.until) })}
                </span>
              </span>
            ))}
            {card.places.length > 1 &&
              card.places.map((place) => (
                <span
                  key={`${place.hostId ?? ''}/${place.agentId}`}
                  className="col-span-3 truncate text-tertiary"
                >
                  {`${hostName(place.hostId)} · ${place.agentName}`}
                </span>
              ))}
          </div>
        </HoverCardContent>
      </HoverCard>
    </>
  )
}

/**
 * 单个配额窗口行：主行展示窗口名与用量百分比（已用完时显示“已用完”而非重复倒计时）；
 * 若触发预计提前用完，先以警示色独立展示“预计用完”预测行，再以中性色展示唯一的实际重置时间。
 */
function WindowLine({ slot, now }: { slot: WindowResetSlot; now: number }) {
  const { t } = useTranslation('usage')
  const view = useLimitView()
  const { ring } = slot
  const name = limitLabel(ring.limit)
  const length = limitLength(ring.limit)
  const scope = limitShortScope(ring.limit)
  const resetsAt = ring.limit.resetsAt
  const reset = resetsAt === null ? null : planReset(resetsAt, now)
  const exactReset = resetsAt === null ? null : fullTime(resetsAt)
  const outTime = slot.projectedOutAt !== null ? roughly(slot.projectedOutAt - now) : ''
  const paceText = outTime ? t('limits.outIn', { time: outTime }) : null
  const unit =
    ring.limit.amount?.unit === 'credits'
      ? t('limits.units.credits')
      : ring.limit.amount?.unit === 'requests'
        ? t('limits.units.premiumRequests')
        : ring.limit.amount?.unit
  const srText = [
    t(view === 'left' ? 'limits.windowLeft' : 'limits.windowUsed', {
      window: name,
      percent: shownPercent(ring.percent, view),
    }),
    paceText,
    reset,
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div className="k-u-plan__window">
      <span className="k-u-plan__line">
        {scope ? (
          <>
            <span aria-hidden className="k-u-plan__period">
              {length}
            </span>
            <span aria-hidden className="k-u-plan__sep">
              ·
            </span>
            <span aria-hidden className="k-u-plan__scope">
              {scope}
            </span>
          </>
        ) : (
          <span aria-hidden className="k-u-plan__win">
            {length}
          </span>
        )}
        <b aria-hidden className="k-num" data-level={ring.level}>
          {slot.primaryKind === 'reached'
            ? t('limits.reached')
            : `${shownPercent(ring.percent, view)}%`}
        </b>
        {slot.resetPlacement === 'inline-wide' && reset && exactReset && (
          <Tooltip>
            <TooltipTrigger render={<small aria-hidden />}>{reset}</TooltipTrigger>
            <TooltipContent>{exactReset}</TooltipContent>
          </Tooltip>
        )}
        <span className="sr-only">{srText}</span>
      </span>
      {paceText && (
        <span aria-hidden className="k-u-plan__pace" title={paceText}>
          {paceText}
        </span>
      )}
      {slot.resetPlacement === 'below' && reset && exactReset && (
        <Tooltip>
          <TooltipTrigger render={<span aria-hidden className="k-u-plan__below" />}>
            {reset}
          </TooltipTrigger>
          <TooltipContent>{exactReset}</TooltipContent>
        </Tooltip>
      )}
      {ring.limit.amount && (
        <span className="k-u-plan__amount">
          {planAmount(
            ring.limit.amount.used,
            ring.limit.amount.total,
            ring.limit.amount.unit,
            unit ?? ring.limit.amount.unit,
          )}
        </span>
      )}
    </div>
  )
}

/** 悬浮卡内的消耗速率说明：展示窗口已过进度与预测结论，不重复右侧已展示的重置时间。 */
function PaceText({ pace, now }: { pace: WindowPace; now: number }) {
  const { t } = useTranslation('usage')
  const passed = t('limits.pace.passed', { share: wholePercent(pace.passed) })
  if (pace.outAt !== null) {
    const outTime = roughly(pace.outAt - now)
    if (outTime) {
      return (
        <>
          {passed} · {t('limits.pace.out', { time: outTime })}
        </>
      )
    }
  }
  if (pace.projected === null) return <>{passed}</>
  return (
    <>
      {passed} · {t('limits.pace.heads', { percent: Math.round(Math.min(100, pace.projected)) })}
    </>
  )
}
