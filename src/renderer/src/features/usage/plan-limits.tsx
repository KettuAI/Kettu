import { useEffect, useRef, useState } from 'react'
import {
  ArrowReloadHorizontalIcon,
  InformationCircleIcon,
  Sorting05Icon,
  Wallet01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { PlanRings } from '@renderer/components/plan-rings'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { countdown, planReset, planResetShort } from '@renderer/features/sidebar/plan-usage'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import {
  balanceLabel,
  limitLabel,
  limitLength,
  limitShortScope,
  longAgo,
  monthDayTime,
  planAmount,
  planBalance,
  resetTime,
} from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { shownPercent } from '@renderer/lib/plan-limit'
import type { LimitWay } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { agentsOn, isInstalled, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { planLimitWays, readLimitsThrough } from '@renderer/stores/usage'
import {
  useHostName,
  useShownHostAgents,
  useWindowHost,
  useWindowHostAway,
} from '@renderer/stores/window-host'
import {
  nearestReset,
  orderCardsForGrid,
  usageCards,
  windowPace,
  type CardRing,
  type CardSection,
  type LimitRead,
  type PlanCardSort,
  type UsageCard,
  type WindowPace,
} from './plan-cards'
import { SpendResetDialog } from './spend-reset'
import { wholePercent } from './text'

/** 与移动端 PlanCardView / C v3 一致的紧凑同心环尺寸。 */
const RING_SIZE = 44
/** 超过 1 小时未更新的数据才在标题栏弱化提示“X 小时前更新”。 */
const STALE = 60 * 60_000
const HOUR = 60 * 60_000
/** 达到该账号数时提供“按风险优先 / 默认顺序”切换。 */
const RISK_SORT_FROM = 5

/** 将预计耗尽倒计时四舍五入为简洁的 1–2 个时间单位（如 "42 分钟"、"2 小时"、"1 天 5 小时"）。 */
function roughly(ms: number): string {
  return (ms < HOUR ? countdown(ms) : countdown(Math.round(ms / HOUR) * HOUR)) ?? ''
}

/** 根据环数选取与移动端一致的线宽与间距。 */
function compactRingMetrics(count: number): { stroke: number; gap: number } {
  return count > 3 ? { stroke: 3.5, gap: 2 } : { stroke: 4.5, gap: 2.5 }
}

/** 计算窗口在卡片中展示的简短行名：双栏宽卡下顶部已有模型组名，直接显示周期长度；单卡内单模型窗口直接显示模型名。 */
function rowLabel(ring: CardRing, inDoubleCard: boolean): string {
  if (inDoubleCard) return limitLength(ring.limit)
  return limitShortScope(ring.limit) ?? limitLength(ring.limit)
}

/** 格式化窗口自带的额度金额或请求次数（如 "$14.40 / $20"）。 */
function formatWindowAmount(
  amount: NonNullable<PlanLimit['amount']>,
  t: ReturnType<typeof useTranslation<'usage'>>['t'],
): string {
  const unit =
    amount.unit === 'credits'
      ? t('limits.units.credits')
      : amount.unit === 'requests'
        ? t('limits.units.premiumRequests')
        : amount.unit
  return planAmount(amount.used, amount.total, amount.unit, unit)
}

/**
 * 套餐限额区块：每个真实订阅账号一张卡（多 Profile / 多主机自动合并），零第三方模型空卡，
 * 多模型多周期账号自动拆为双栏宽卡，每条窗口只保留唯一重置/恢复时间出口，消除重复展示。
 */
export function PlanLimits({ used }: { used: Readonly<Record<string, readonly AgentId[]>> }) {
  const host = useWindowHost()
  return <HostPlanLimits key={host.kind === 'all' ? '*' : (host.hostId ?? '')} used={used} />
}

function HostPlanLimits({ used }: { used: Readonly<Record<string, readonly AgentId[]>> }) {
  const { t } = useTranslation('usage')
  const now = useNow()
  const shownHosts = useShownHostAgents()
  const readings = usePlanReadings()
  const away = useWindowHostAway() !== null
  // 页面打开时仅针对当前所选主机范围内、具备官方套餐资格的账号发起一次合并读取。
  const [toRead] = useState(() => {
    if (away) return new Map<string, LimitWay[]>()
    const shownHostIds = new Set(shownHosts.map((host) => host.hostId))
    const entries: [string, LimitWay[]][] = []
    for (const [key, ways] of planLimitWays()) {
      const matched = ways.filter((way) => shownHostIds.has(way.hostId))
      if (matched.length > 0) entries.push([key, matched])
    }
    return new Map(entries)
  })
  const [reads, setReads] = useState<Partial<Record<string, LimitRead>>>(() =>
    Object.fromEntries([...toRead.keys()].map((key) => [key, 'reading' as const])),
  )
  const [sortChoice, setSortChoice] = useState<PlanCardSort | null>(null)
  useEffect(() => {
    for (const [key, ways] of toRead) {
      readLimitsThrough(ways).then(
        () =>
          setReads((was) => {
            const next = { ...was }
            delete next[key]
            return next
          }),
        (error: unknown) => {
          console.warn(`Could not read the plan limits: ${errorMessage(error)}`)
          setReads((was) => ({ ...was, [key]: 'failed' }))
        },
      )
    }
  }, [toRead])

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

  const canSort = cards.length >= RISK_SORT_FROM
  const effectiveSort: PlanCardSort = canSort ? (sortChoice ?? 'risk') : 'default'
  const ordered = orderCardsForGrid(cards, effectiveSort, now)
  const totalCells = ordered.reduce((sum, item) => sum + (item.double ? 2 : 1), 0)
  const columns = Math.min(4, Math.max(1, totalCells))

  // 收集全页可见窗口行名，用于对齐所有卡片的窗口名列宽度。
  const allRowNames = [
    ...new Set(
      ordered.flatMap(({ sections, double }) =>
        sections.flatMap((section) => section.rings.map((ring) => rowLabel(ring, double))),
      ),
    ),
  ]

  // 区块头单句最近重置摘要（替代原右下角冗余「即将重置」卡片）。
  const next = nearestReset(cards, now)
  const nextSummary =
    next !== null
      ? (() => {
          const when = planResetShort(next.at, now)
          return when ? t('limits.nextResetBrief', { time: when, account: next.card.name }) : null
        })()
      : null

  const head = [
    cards.length > 0 ? t('limits.accounts', { count: cards.length }) : null,
    read > 0 ? t('limits.read', { ago: longAgo(read, now) }) : null,
    nextSummary,
  ].filter(Boolean)

  return (
    <section className="k-u-sec k-u-span-12" aria-labelledby="plan-limits-title">
      <header className="k-u-sec__head">
        <h2 id="plan-limits-title">{t('limits.title')}</h2>
        {head.length > 0 && (
          <span className="k-u-meta" title={head.join(' · ')}>
            {head.join(' · ')}
          </span>
        )}
        <span className="k-u-sec__keys">
          {note && (
            <span className="k-u-key" title={note}>
              <Icon icon={InformationCircleIcon} size={13} />
              <span className="k-u-key__text">{note}</span>
            </span>
          )}
          {canSort && (
            <button
              type="button"
              className="k-u-plans__sort"
              aria-label={t('limits.sortLabel')}
              onClick={() => setSortChoice(effectiveSort === 'risk' ? 'default' : 'risk')}
            >
              <Icon icon={Sorting05Icon} size={13} />
              <span>{t(effectiveSort === 'risk' ? 'limits.sortRisk' : 'limits.sortDefault')}</span>
            </button>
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
          {ordered.map(({ card, sections, double }) => (
            <PlanCard
              key={card.key}
              card={card}
              sections={sections}
              double={double}
              rowNames={allRowNames}
              named={named}
              now={now}
            />
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * 单个订阅账号卡片：
 * - 头部：图标 + 账号名/邮箱 + 紧随其后的档位胶囊 + 明确的陈旧更新文案（不再误用时钟图标）；
 * - 主体：44px 同心环 + 等宽对齐的 3 列窗口行（窗口名 / 百分比 / 唯一重置或恢复时间）；
 *   多模型多周期账号拆为左右双半卡，消除 4 层套娃环与模型名截断；
 * - 底部：仅在存在余额、额度金额或可手动重置次数时展示操作条，绝不重复书写重置时间。
 */
function PlanCard({
  card,
  sections,
  double,
  rowNames,
  named,
  now,
}: {
  card: UsageCard
  sections: readonly CardSection[]
  double: boolean
  rowNames: readonly string[]
  named: boolean
  now: number
}) {
  const { t } = useTranslation('usage')
  const hostName = useHostName()
  const hostInfo = useHostInfo(card.hostId)
  const host = hostName(card.hostId)
  const installed = useAgentsStore((s) => {
    const agent = agentsOn(s, card.hostId).byId[card.agentId]
    return agent ? isInstalled(agent) : true
  })
  const failed = card.state === 'failed'
  const [spending, setSpending] = useState(false)
  const resets = card.resets
  const view = useLimitView()
  const where = [...new Set(card.places.map((place) => hostName(place.hostId)))]
  const cardLabel = [card.name, card.showHostLabel ? host : null, card.plan]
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

  const windowAmount = card.rings.find((ring) => ring.limit.amount)?.limit.amount ?? null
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

  // 超过 1 小时未刷新时使用语义清晰的“X 小时前更新”弱化文案，避免与重置倒计时混淆。
  const age = !failed && card.readAt !== null && now - card.readAt > STALE && (
    <span className="k-u-plan__age" title={t('limits.read', { ago: longAgo(card.readAt, now) })}>
      {t('limits.updatedAgo', { ago: longAgo(card.readAt, now) })}
    </span>
  )

  const hasStrip = windowAmount !== null || holds.length > 0 || credits !== null

  const face = (
    <>
      <div className="k-u-plan__head">
        <header>
          <AgentMark agent={card.agentId} hostId={card.hostId} size={15} mono={!installed} />
          <b title={card.email ?? card.name}>{card.name}</b>
          {failed ? (
            <span className="k-u-tier k-u-tier--bad">{t('limits.failed')}</span>
          ) : (
            card.tier && <span className="k-u-tier">{card.tier}</span>
          )}
          {!named && age}
        </header>
        {card.showHostLabel && (
          <span className="k-u-plan__host">
            <HostIcon platform={hostInfo.platform} className="k-u-plan__host-icon" />
            <span>{host}</span>
          </span>
        )}
      </div>

      {card.state === 'reading' && card.rings.length === 0 ? (
        <div aria-busy className="k-u-plan__body">
          <span className="sr-only">{t('limits.reading')}</span>
          <span aria-hidden className="k-u-rings--empty" data-reading />
          <span aria-hidden className="k-u-plan__reading">
            <span className="k-u-bone" style={{ width: '76%' }} />
            <span className="k-u-bone" style={{ width: '54%' }} />
            {balanceRows}
          </span>
        </div>
      ) : card.rings.length === 0 ? (
        <div className="k-u-plan__body">
          {balanceRows.length > 0 ? (
            <span className="flex min-w-0 flex-1 flex-col gap-1">{balanceRows}</span>
          ) : (
            <>
              <span aria-hidden className="k-u-rings--empty" />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="k-u-plan__none" data-failed={failed || undefined}>
                  {failed ? t('limits.neverRead') : t('limits.notYet')}
                </span>
              </span>
            </>
          )}
        </div>
      ) : double ? (
        <div className="k-u-plan__halves">
          {sections.map((section, index) => (
            <div key={section.heading ?? index} className="k-u-plan__half">
              <span className="k-u-plan__half-name">
                {section.heading ?? t('limits.allModels')}
              </span>
              <RingSectionBlock rings={section.rings} inDoubleCard rowNames={rowNames} now={now} />
            </div>
          ))}
        </div>
      ) : (
        <RingSectionBlock
          rings={sections[0]?.rings ?? card.rings}
          inDoubleCard={false}
          rowNames={rowNames}
          now={now}
        />
      )}

      {failed && card.rings.length > 0 && card.readAt !== null && (
        <span className="k-u-plan__last">
          {t('limits.lastRead', { ago: longAgo(card.readAt, now) })}
        </span>
      )}
      {resets?.error && <span className="k-u-plan__last">{t(`resets.error.${resets.error}`)}</span>}

      {hasStrip && (
        <div className="k-u-plan__strip">
          {windowAmount && (
            <span className="k-u-plan__strip-item">
              <Icon icon={Wallet01Icon} size={13} />
              <span>{formatWindowAmount(windowAmount, t)}</span>
            </span>
          )}
          {holds.map((balance) => (
            <span
              key={`${balance.label}/${balance.currency}`}
              className="k-u-plan__strip-item"
              title={`${balanceLabel(balance.label)} ${amountOf(balance)}`}
            >
              <Icon icon={Wallet01Icon} size={13} />
              <span>{balanceLabel(balance.label)}</span>
              <b className="k-num">{amountOf(balance)}</b>
            </span>
          ))}
          {credits && (
            <span className="k-u-plan__strip-credits" title={creditsText!}>
              <Icon icon={ArrowReloadHorizontalIcon} size={13} />
              <span className="k-num">{t('resets.left', { count: credits.count })}</span>
              {credits.each && (
                <button
                  type="button"
                  className="k-u-plan__use"
                  onClick={(event) => {
                    event.stopPropagation()
                    setSpending(true)
                  }}
                >
                  {t('resets.useShort')}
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
        data-strip={hasStrip || undefined}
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
          delay={180}
          closeDelay={100}
          render={
            <article
              tabIndex={0}
              aria-label={cardLabel}
              className="k-u-card k-u-plan"
              data-double={double || undefined}
              data-failed={failed || undefined}
              data-strip={hasStrip || undefined}
            />
          }
        >
          {face}
        </HoverCardTrigger>
        <HoverCardContent side="bottom" align="start" sideOffset={6} className="w-80">
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-1.5 text-hint">
            <span className="col-span-3 truncate font-medium text-primary">{hoverTitle}</span>
            {card.rings.map((ring) => {
              const pace = windowPace(ring.limit, now)
              return (
                <span key={ring.limit.window} className="contents">
                  <span className="text-tertiary">{limitLabel(ring.limit)}</span>
                  <span className="text-right font-medium text-primary tabular-nums">
                    {shownPercent(ring.percent, view)}%
                  </span>
                  <span className="text-right whitespace-nowrap text-secondary">
                    {ring.limit.resetsAt === null
                      ? ''
                      : (planReset(ring.limit.resetsAt, now) ?? '')}
                  </span>
                  {pace && !ring.reached && (
                    <span
                      className="col-span-3 -mt-1 truncate text-tertiary data-warn:text-(--plan-warn-text)"
                      data-warn={pace.outAt !== null || undefined}
                    >
                      <PaceText pace={pace} ring={ring} now={now} />
                    </span>
                  )}
                </span>
              )
            })}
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

/** 单组同心环与其右侧对齐的窗口行：不绘制高心智负担的深浅双轨，每行仅展示唯一时间槽。 */
function RingSectionBlock({
  rings,
  inDoubleCard,
  rowNames,
  now,
}: {
  rings: readonly CardRing[]
  inDoubleCard: boolean
  rowNames: readonly string[]
  now: number
}) {
  const { t } = useTranslation('usage')
  const view = useLimitView()
  const metrics = compactRingMetrics(rings.length)

  return (
    <div className="k-u-plan__row">
      <PlanRings
        rings={[...rings].reverse().map((ring) => ({
          id: ring.limit.window,
          percent: shownPercent(ring.percent, view),
          level: ring.level,
        }))}
        size={RING_SIZE}
        stroke={metrics.stroke}
        gap={metrics.gap}
        className="k-u-rings"
      />
      <div className="k-u-plan__grid">
        {rings.map((ring) => {
          const label = rowLabel(ring, inDoubleCard)
          const fullName = limitLabel(ring.limit)
          const percent = shownPercent(ring.percent, view)
          const resetsAt = ring.limit.resetsAt
          const reached = ring.reached && resetsAt !== null && resetsAt > now
          const whenText = reached
            ? t('limits.backIn', { time: countdown(resetsAt - now)! })
            : resetsAt !== null && resetsAt > now
              ? (planResetShort(resetsAt, now) ?? '')
              : resetsAt === null && !ring.limit.amount
                ? t('limits.notStarted')
                : ''
          return (
            <div key={ring.limit.window} className="k-u-plan__line">
              <span aria-hidden className="k-u-plan__col-name">
                {rowNames.map((name) => (
                  <i key={name} aria-hidden>
                    {name}
                  </i>
                ))}
                <span>{label}</span>
              </span>
              <span aria-hidden className="k-u-plan__col-pct">
                <i aria-hidden className="k-num">
                  100%
                </i>
                <b className="k-num" data-level={ring.level}>
                  {percent}%
                </b>
              </span>
              <span
                aria-hidden
                className="k-u-plan__when"
                data-tone={reached ? 'bad' : undefined}
                title={resetsAt !== null ? monthDayTime(resetsAt) : undefined}
              >
                {whenText}
              </span>
              <span className="sr-only">
                {t(view === 'left' ? 'limits.windowLeft' : 'limits.windowUsed', {
                  window: fullName,
                  percent,
                })}
                {whenText ? ` ${whenText}` : ''}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** Hover 详情内的速率说明：温和呈现已过周期比例与达到门槛后的预计耗尽时间。 */
function PaceText({ pace, ring, now }: { pace: WindowPace; ring: CardRing; now: number }) {
  const { t } = useTranslation('usage')
  const passed = t('limits.pace.passed', { share: wholePercent(pace.passed) })
  if (pace.outAt !== null && ring.limit.resetsAt !== null) {
    return (
      <>
        {passed} ·{' '}
        {t('limits.pace.out', {
          time: roughly(pace.outAt - now),
          back: resetTime(ring.limit.resetsAt, now),
        })}
      </>
    )
  }
  if (pace.projected === null) return <>{passed}</>
  return (
    <>
      {passed} · {t('limits.pace.heads', { percent: Math.round(Math.min(100, pace.projected)) })}
    </>
  )
}
