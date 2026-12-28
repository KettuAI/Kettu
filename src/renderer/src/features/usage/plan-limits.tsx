// Plan quota view, summary tile, toolbar, and bar account cards for the Usage page.

import {
  Fragment,
  useCallback,
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { DragDropProvider, PointerSensor, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Clock01Icon,
  ComputerIcon,
  DashboardSpeed02Icon,
  InformationCircleIcon,
  PlugSocketIcon,
  ServerStack01Icon,
  SortingDownIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { MergedQuotaProvenance } from '@shared/external-quotas'
import { associatedProfilesSummary } from '@shared/plan-accounts'
import {
  classifyQuotaReadError,
  projectedAtResetDisplay,
  windowLength,
  type QuotaReadErrorKind,
  type QuotaSortMode,
  type QuotaWindowGroup,
} from '@shared/plan-quota'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { GlideList } from '@renderer/components/glide-list'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { PlanRings } from '@renderer/components/plan-rings'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Spinner } from '@renderer/components/ui/spinner'
import { countdown, planReset, planResetShort } from '@renderer/features/sidebar/plan-usage'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import {
  balanceLabel,
  calendarDate,
  clockTime,
  limitLength,
  longAgo,
  monthDay,
  monthDayTime,
  planAmount,
  planBalance,
  shortAgo,
} from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { shownPercent, type LimitLevel, type LimitView } from '@renderer/lib/plan-limit'
import { agentsOn, isRunnableHarness, useAgentsStore } from '@renderer/stores/agents'
import { useOverlayPresence } from '@renderer/stores/overlays'
import {
  movePlanCard,
  setPlanCardOrder,
  setPlanQuotaSort,
  usePlanOrderStore,
} from '@renderer/stores/plan-order'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { openUsageAccount } from '@renderer/stores/usage'
import {
  openHostSettingsItem,
  openHostSettingsRow,
} from '@renderer/features/settings/host-sections'
import { openMarketplace, openProviderSettings, openSettings } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import type { LimitFacts } from './limits-data'
import { LimitsPart } from './limits-part'
import type { WindowChoice } from './model'
import type { UsageCard } from './plan-cards'
import { quotaRange } from './quota-windows'
import { SpendResetDialog } from './spend-reset'
import type {
  ExternalQuotaSectionModel,
  PlanQuotaState,
  QuotaCardModel,
  QuotaWindowItem,
} from './use-plan-quota'

/** A reading older than this displays its age in the card header. */
const STALE = 60 * 60_000
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
/** With more accounts than this, the last place in the tile says how many are left out. */
const MAX_TILE_RINGS = 5
/** The lines the tile has under an account's name. */
const TILE_LINES = 4

const pointerDefaults = PointerSensor.defaults.activationConstraints
const CARD_DRAG_SENSORS = [
  PointerSensor.configure({
    activationConstraints: (event, source) => {
      const constraints =
        typeof pointerDefaults === 'function' ? pointerDefaults(event, source) : pointerDefaults
      // Distance-only for mouse so clicking buttons inside a card never triggers a drag.
      return event.pointerType === 'mouse' ? constraints?.slice(1) : constraints
    },
  }),
]

/** A time ahead in one or two units, rounded to the hour past one: "37m", "2h", "4d 12h". */
function roughly(ms: number): string {
  return (ms < HOUR ? countdown(ms) : countdown(Math.round(ms / HOUR) * HOUR)) ?? ''
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

/** A moment as its time today, else with its day. */
const momentText = (at: number, now: number): string =>
  sameLocalDay(at, now) ? clockTime(at) : monthDayTime(at)

/** Exact reset timestamp with weekday in the active locale. */
function resetWithWeekday(at: number, locale: string): string {
  if (locale.startsWith('zh')) {
    const wd = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(at)
    return `${monthDay(at)}（${wd}）${clockTime(at)}`
  }
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(at)
}

function formatUnit(unit: string, t: TFunction<'usage'>): string {
  if (unit === 'credits') return t('limits.units.credits')
  if (unit === 'requests') return t('limits.units.premiumRequests')
  return unit
}

/** Whether a saved reset can be spent now. */
const canSpendReset = (resets: UsageCard['resets']): boolean =>
  Boolean(resets?.each?.length) && (resets!.error === null || resets!.error === 'failed')

const GOOGLE_VERIFY_FALLBACK_URL = 'https://myaccount.google.com/security'

interface CardFailureSummary {
  kind: QuotaReadErrorKind | null
  summary: string
  title: string | null
  verifyUrl: string | null
  verifyFallback: boolean
  learnMoreUrl: string | null
}

function formatCardFailure(card: UsageCard, t: TFunction<'usage'>): CardFailureSummary {
  const classified = classifyQuotaReadError(card.limitsError ?? card.externalSource?.error, {
    action: card.limitsErrorAction,
    harnessId: card.harnessId,
  })
  if (!classified) {
    return {
      kind: null,
      summary: t('limits.failedNote'),
      title: null,
      verifyUrl: null,
      verifyFallback: false,
      learnMoreUrl: null,
    }
  }
  let summary: string
  switch (classified.kind) {
    case 'network':
      summary = classified.host
        ? t('quota.failure.networkHost', { host: classified.host })
        : t('quota.failure.network')
      break
    case 'verify-account':
      summary = t('quota.failure.verifyAccount')
      break
    case 'auth':
      summary = t('quota.failure.auth')
      break
    default:
      summary = classified.excerpt
        ? t('quota.failure.detail', { detail: classified.excerpt })
        : t('limits.failedNote')
      break
  }
  const isAntigravity = card.harnessId === 'antigravity'
  const verifyUrl =
    classified.kind === 'verify-account'
      ? (classified.verifyUrl ?? (isAntigravity ? GOOGLE_VERIFY_FALLBACK_URL : null))
      : null
  const verifyFallback =
    classified.kind === 'verify-account' &&
    isAntigravity &&
    verifyUrl === GOOGLE_VERIFY_FALLBACK_URL
  return {
    kind: classified.kind,
    summary,
    title: classified.detail,
    verifyUrl,
    verifyFallback,
    learnMoreUrl: classified.learnMoreUrl,
  }
}

/** Quota summary tile sitting beside the Usage summary tile as a tab switch. */
export function QuotaSummaryTile({
  quota,
  selected,
  id,
  panelId,
  buttonRef,
  onSelect,
  onKeyDown,
}: {
  quota: PlanQuotaState
  selected: boolean
  id: string
  panelId: string
  buttonRef?: RefObject<HTMLButtonElement | null>
  onSelect: () => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const { t } = useTranslation('usage')
  const view = useLimitView()
  const { summary, summaryCards: cards, now } = quota
  const [readKey, setReadKey] = useState<string | null>(null)
  const extra = cards.length > MAX_TILE_RINGS ? cards.length - MAX_TILE_RINGS + 1 : 0
  const shown = extra > 0 ? cards.slice(0, -extra) : cards
  // One account has its windows beside its ring already.
  const alone = shown.length === 1 ? shown[0]! : null
  const read = alone ? undefined : shown.find((item) => item.key === readKey)

  let num: ReactNode
  let foot: ReactNode
  let viz: ReactNode

  if (summary.kind === 'none') {
    num = (
      <span className="k-u-tile__word" data-muted="">
        {t('quota.tile.none')}
      </span>
    )
    foot = t('quota.tile.noneFoot')
    viz = (
      <span aria-hidden className="k-u-ring">
        <span className="k-u-ring__dial" data-empty="" />
      </span>
    )
  } else if (summary.kind === 'loading') {
    num = <span aria-hidden className="k-u-tile__sknum" />
    foot = <span aria-hidden className="k-u-tile__skfoot" />
    const slots = Math.min(Math.max(summary.count, 4), MAX_TILE_RINGS)
    viz = (
      <span aria-hidden className="k-u-rings">
        {Array.from({ length: slots }, (_, i) => (
          <span key={i} className="k-u-ring">
            <span className="k-u-ring__dial" data-skeleton="" />
          </span>
        ))}
      </span>
    )
  } else {
    const resetShort = summary.nextResetAt ? planResetShort(summary.nextResetAt, now) : null
    if (summary.kind === 'reached') {
      num = (
        <>
          <span data-tone="bad">{summary.reachedCount}</span>
          <em>{t('quota.tile.reachedUnit', { count: summary.reachedCount })}</em>
        </>
      )
      const parts: ReactNode[] = []
      if (summary.outCount > 0) {
        parts.push(
          <Trans
            key="out"
            t={t}
            i18nKey="quota.tile.outShort"
            values={{ count: summary.outCount }}
            components={{ b: <b /> }}
          />,
        )
      }
      if (resetShort) {
        parts.push(
          <Trans
            key="reset"
            t={t}
            i18nKey="quota.tile.nextReset"
            values={{ time: resetShort }}
            components={{ b: <b /> }}
          />,
        )
      }
      foot =
        parts.length === 2 ? (
          <>
            {parts[0]} · {parts[1]}
          </>
        ) : (
          (parts[0] ?? t('limits.accounts', { count: cards.length }))
        )
    } else if (summary.kind === 'paceOut') {
      num = (
        <>
          <span data-tone="warn">{summary.outCount}</span>
          <em>{t('quota.tile.paceOutUnit', { count: summary.outCount })}</em>
        </>
      )
      foot = resetShort ? (
        <Trans
          t={t}
          i18nKey="quota.tile.nextReset"
          values={{ time: resetShort }}
          components={{ b: <b /> }}
        />
      ) : (
        t('limits.accounts', { count: cards.length })
      )
    } else {
      num = <span className="k-u-tile__word">{t('quota.tile.ok')}</span>
      const parts: ReactNode[] = []
      if (summary.tightestPercent !== null) {
        parts.push(
          <Trans
            key="tight"
            t={t}
            i18nKey="quota.tile.tightest"
            values={{ percent: summary.tightestPercent }}
            components={{ b: <b /> }}
          />,
        )
      }
      if (resetShort) {
        parts.push(
          <Trans
            key="reset"
            t={t}
            i18nKey="quota.tile.nextReset"
            values={{ time: resetShort }}
            components={{ b: <b /> }}
          />,
        )
      }
      foot =
        parts.length === 2 ? (
          <>
            {parts[0]} · {parts[1]}
          </>
        ) : (
          (parts[0] ?? t('limits.accounts', { count: summary.accountCount }))
        )
    }

    viz = (
      <span
        aria-hidden
        className="k-u-rings"
        data-reading={read ? '' : undefined}
        onPointerLeave={() => setReadKey(null)}
      >
        {shown.map((item) => (
          <AccountRing
            key={item.key}
            model={item}
            view={view}
            on={item === read}
            onRead={() => setReadKey(item.key)}
          />
        ))}
        {extra > 0 && (
          <span className="k-u-ring" onPointerEnter={() => setReadKey(null)}>
            <span className="k-u-ring__dial" data-more="">
              +{extra}
            </span>
            <b>{t('quota.tile.more')}</b>
          </span>
        )}
      </span>
    )
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      id={id}
      aria-selected={selected}
      aria-controls={panelId}
      tabIndex={selected ? 0 : -1}
      className="k-u-tile k-u-tile--quota"
      data-alone={alone ? '' : undefined}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      {read ? (
        <span className="k-u-tile__txt">
          <span className="k-u-tile__head k-u-who">
            <AccountMark card={read.card} size={15} />
            <b>{read.name}</b>
            {read.tier && <span>{read.tier}</span>}
          </span>
          <AccountWindows model={read} view={view} now={now} />
        </span>
      ) : (
        <span className="k-u-tile__txt">
          <span className="k-u-tile__head">
            <Icon icon={DashboardSpeed02Icon} size={15} />
            <b>{t('quota.title')}</b>
            {!selected && (
              <span className="k-u-tile__go">
                <Icon icon={ArrowRight01Icon} size={14} />
              </span>
            )}
          </span>
          <span className="k-u-tile__num k-num">{num}</span>
          <span className="k-u-tile__foot">{foot}</span>
        </span>
      )}
      {alone && summary.kind !== 'loading' && (
        <span className="k-u-tile__alone">
          <span className="k-u-who">
            <b>{alone.name}</b>
            {alone.tier && <span>{alone.tier}</span>}
          </span>
          <AccountWindows model={alone} view={view} now={now} />
        </span>
      )}
      <span className="k-u-tile__viz">{viz}</span>
    </button>
  )
}

function AccountMark({ card, size }: { card: UsageCard; size: number }) {
  return card.externalSource ? (
    <ProviderMark id={card.externalBrand ?? undefined} name={card.name} size={size} />
  ) : (
    <AgentMark agent={card.agentId} hostId={card.hostId} size={size} />
  )
}

const LEVEL_RANK: Record<LimitLevel, number> = { ok: 0, warn: 1, bad: 2 }

/**
 * An account's circles in the tile, innermost first: its longest windows are the outer one and the
 * shorter ones the inner, each at the fullest of its windows and in the color of the worst. Extra
 * usage counts only without a window of the plan's own.
 */
function accountCircles(
  windows: readonly QuotaWindowItem[],
): { id: string; percent: number; level: LimitLevel }[] {
  const own = windows.filter((item) => !item.analysis.isOverage)
  const timed = (own.length > 0 ? own : windows).map((item) => ({
    item,
    length: windowLength(item.ring.limit),
  }))
  const longest = Math.max(0, ...timed.map((w) => w.length ?? 0))
  const isLong = (w: { length: number | null }) => w.length === null || w.length === longest
  return [
    { id: 'short', group: timed.filter((w) => !isLong(w)) },
    { id: 'long', group: timed.filter(isLong) },
  ]
    .filter(({ group }) => group.length > 0)
    .map(({ id, group }) => ({
      id,
      percent: Math.max(...group.map((w) => w.item.percent)),
      level: group
        .map((w) => w.item.analysis.ringLevel)
        .reduce((worst, level) => (LEVEL_RANK[level] > LEVEL_RANK[worst] ? level : worst)),
    }))
}

/** An account in the Quota summary tile: its circles around its agent's icon, its fullest window. */
function AccountRing({
  model,
  view,
  on,
  onRead,
}: {
  model: QuotaCardModel
  view: LimitView
  on: boolean
  onRead: () => void
}) {
  const { card, windows } = model
  const circles = useMemo(() => accountCircles(windows), [windows])
  return (
    <span className="k-u-ring" data-on={on || undefined} onPointerEnter={onRead}>
      <span
        className="k-u-ring__dial"
        data-skeleton={circles.length === 0 && card.state === 'reading' ? '' : undefined}
        data-empty={circles.length === 0 && card.state !== 'reading' ? '' : undefined}
      >
        {circles.length > 0 && (
          <PlanRings
            rings={circles.map((c) => ({ ...c, percent: shownPercent(c.percent, view) }))}
            size={44}
            stroke={3.2}
            gap={1.8}
            track="neutral"
          />
        )}
        <AccountMark card={card} size={16} />
      </span>
      <b className="k-num">
        {circles.length > 0
          ? `${shownPercent(Math.max(...circles.map((c) => c.percent)), view)}%`
          : '—'}
      </b>
    </span>
  )
}

/** An account's windows in the tile, a line each: how much is used and what comes next. */
function AccountWindows({
  model,
  view,
  now,
}: {
  model: QuotaCardModel
  view: LimitView
  now: number
}) {
  const { t } = useTranslation('usage')
  const { card, groups } = model
  const failure = card.state === 'failed' ? formatCardFailure(card, t) : null
  const items = groups.flatMap((group) => group.items.map((item) => ({ item, group })))
  const wallets = card.totals?.length ? card.totals : (card.balances ?? [])
  if (items.length === 0) {
    if (!failure && wallets.length > 0) {
      return (
        <span className="k-u-wins__note">
          {t('limits.balance')}{' '}
          <span className="k-num">
            {wallets
              .map((w) => planBalance(w.amount, w.currency, formatUnit(w.currency, t)))
              .join(' · ')}
          </span>
        </span>
      )
    }
    return (
      <span className="k-u-wins__note" data-tone={failure ? 'bad' : undefined}>
        {failure
          ? failure.summary
          : t(card.state === 'reading' ? 'limits.readingShort' : 'limits.notYet')}
      </span>
    )
  }
  const lines = failure ? TILE_LINES - 1 : TILE_LINES
  const listed =
    items.length > lines
      ? [...items].sort((a, b) => b.item.percent - a.item.percent).slice(0, lines - 1)
      : items
  return (
    <span className="k-u-wins">
      {listed.map(({ item, group }) => {
        const length = limitLength(item.ring.limit)
        const status = tileStatus(item, now, t)
        return (
          <Fragment key={item.ring.limit.window}>
            <span className="k-u-wins__name">
              {group.kind === 'overage' ? (
                <i>{t('limits.extraUsage')}</i>
              ) : (
                <>
                  {group.name && <i>{group.name}</i>} {length}
                </>
              )}
            </span>
            <b className="k-num">{shownPercent(item.percent, view)}%</b>
            <em data-tone={status.tone || undefined}>{status.text}</em>
          </Fragment>
        )
      })}
      {listed.length < items.length && (
        <span className="k-u-wins__line">
          {t('quota.tile.moreWindows', { count: items.length - listed.length })}
        </span>
      )}
      {failure && (
        <span className="k-u-wins__line" data-tone="bad">
          {failure.summary}
        </span>
      )}
    </span>
  )
}

/** `formatRowStatus` for the tile, which has room for a time in one unit: "5h", "3d". */
function tileStatus(
  item: QuotaWindowItem,
  now: number,
  t: TFunction<'usage'>,
): ReturnType<typeof formatRowStatus> {
  const { status } = item.analysis
  const ahead = (at: number): number => {
    const unit = at - now >= DAY ? DAY : at - now >= HOUR ? HOUR : 60_000
    return Math.max(1, Math.round((at - now) / unit)) * unit
  }
  if (status.kind === 'paceOut') {
    const time = countdown(ahead(status.outAt))
    if (time) return { text: t('quota.tile.outIn', { time }), tone: status.tone }
  } else if (status.kind === 'reset') {
    return { text: planReset(now + ahead(status.resetsAt), now) ?? '', tone: '' }
  } else if (status.kind === 'recover' && status.resetsAt !== null) {
    const time = countdown(ahead(status.resetsAt))
    if (time) return { text: t('limits.recoverIn', { time }), tone: 'bad' }
  }
  return formatRowStatus(item, now, t)
}

/** Sticky toolbar for the Quota view: Used/Left switch, sort picker, and what the bars' tick means. */
export function QuotaToolbar({ quota, away }: { quota: PlanQuotaState; away: boolean }) {
  const { t } = useTranslation('usage')
  const hasAny = quota.cards.length > 0 || quota.externalSections.length > 0
  if (!hasAny) return null
  return (
    <div className="k-u-bar__inner" inert={away || undefined} data-away={away || undefined}>
      <LimitViewSwitch size="md" />
      <span aria-hidden className="k-u-vr" />
      <SortPicker sort={quota.sort} cards={quota.cards} />
      <span className="k-u-bar__end">
        <span className="k-u-key">
          <Icon icon={InformationCircleIcon} size={13} />
          <span>{t('quota.tickHint')}</span>
        </span>
      </span>
    </div>
  )
}

function SortPicker({ sort, cards }: { sort: QuotaSortMode; cards: readonly QuotaCardModel[] }) {
  const { t } = useTranslation('usage')
  const labelOf = (mode: QuotaSortMode) => t(`quota.sort.${mode}`)
  const select = (next: QuotaSortMode) => {
    if (next === 'custom' && usePlanOrderStore.getState().order.length === 0 && cards.length > 0) {
      // Seed custom order from the current visible order so cards do not jump on entry.
      setPlanCardOrder(cards.map((c) => c.key))
    }
    setPlanQuotaSort(next)
  }
  return (
    <Dropdown
      align="start"
      title={t('quota.sort.label')}
      items={[
        {
          label: labelOf('risk'),
          checked: sort === 'risk',
          onSelect: () => select('risk'),
        },
        {
          label: labelOf('reset'),
          checked: sort === 'reset',
          onSelect: () => select('reset'),
        },
        {
          label: labelOf('name'),
          checked: sort === 'name',
          onSelect: () => select('name'),
        },
        {
          label: labelOf('custom'),
          description: t('quota.sort.customHint'),
          divider: true,
          checked: sort === 'custom',
          onSelect: () => select('custom'),
        },
      ]}
      trigger={({ open, toggle }) => (
        <SortTrigger
          open={open}
          toggle={toggle}
          ariaLabel={`${t('quota.sort.label')}: ${labelOf(sort)}`}
          text={labelOf(sort)}
        />
      )}
    />
  )
}

function SortTrigger({
  open,
  toggle,
  ariaLabel,
  text,
}: {
  open: boolean
  toggle: () => void
  ariaLabel: string
  text: string
}) {
  useOverlayPresence(open, { dismissible: true })
  return (
    <button
      type="button"
      className="k-u-qpick"
      aria-label={ariaLabel}
      aria-expanded={open}
      aria-haspopup="menu"
      data-open={open || undefined}
      onClick={toggle}
    >
      <Icon icon={SortingDownIcon} size={14} />
      <b>{text}</b>
      <span aria-hidden className="k-u-qpick__chev">
        <Icon icon={ArrowDown01Icon} size={13} />
      </span>
    </button>
  )
}

/** Quota view body: empty state card, or 2-column grid of bar account cards + bottom info line. */
export function QuotaView({ quota, away }: { quota: PlanQuotaState; away: boolean }) {
  const { t } = useTranslation('usage')
  const locale = currentLocale()
  const [draggedCards, setDraggedCards] = useState<QuotaCardModel[] | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const sortHintId = useId()
  const shown = draggedCards ?? quota.cards
  const sortable = !away && quota.sort === 'custom' && shown.length > 1

  const handleMove = useCallback(
    (from: number, to: number) => {
      if (from === to || !shown[from] || !shown[to]) return
      movePlanCard(
        shown.map((c) => c.key),
        from,
        to,
      )
      setAnnouncement(t('quota.cardMoved', { name: shown[from]!.name, position: to + 1 }))
    },
    [shown, t],
  )

  const handleDragEnd = (event: DragEndEvent) => {
    setDraggedCards(null)
    const source = event.operation.source
    if (!event.canceled && isSortable(source)) {
      handleMove(source.initialIndex, source.index)
    }
  }

  const hasExternalSections = quota.externalSections.length > 0
  const hasVisibleContent = shown.length > 0 || hasExternalSections

  if (!hasVisibleContent) {
    return (
      <section className="k-u-qempty" aria-label={t('quota.title')}>
        <span className="k-u-qempty__ic">
          <Icon icon={DashboardSpeed02Icon} size={22} />
        </span>
        <h3>{t('quota.empty.title')}</h3>
        <p>{t('quota.empty.description')}</p>
        <div className="k-u-qempty__acts">
          <button
            type="button"
            className="k-u-qbtn k-u-qbtn--lg"
            onClick={() => openSettings('agents')}
          >
            {t('quota.empty.openSettings')}
          </button>
        </div>
      </section>
    )
  }

  const listFormat = new Intl.ListFormat(locale, { type: 'conjunction' })
  const unreportedNote =
    quota.unreported.length > 0
      ? t('quota.footer.withUnreported', {
          name: listFormat.format(quota.unreported.map((a) => a.name)),
          count: quota.unreported.length,
        })
      : t('quota.footer.apiKeyOnly')
  const limitsOffNote =
    quota.limitsOff.length > 0
      ? t('limits.limitsOff', { name: listFormat.format(quota.limitsOff.map((a) => a.name)) })
      : null
  const hiddenMergedNote =
    quota.hiddenMergedSources.length > 0
      ? t('quota.external.hiddenMergedNote', {
          sources: listFormat.format(quota.hiddenMergedSources.map((g) => g.source.title)),
          count: quota.hiddenMergedSources.length,
        })
      : null
  const footerNote = [unreportedNote, limitsOffNote, hiddenMergedNote]
    .filter(Boolean)
    .join(locale.startsWith('zh') ? '' : ' ')

  const nativeGrid = (
    <DragDropProvider
      sensors={CARD_DRAG_SENSORS}
      onDragStart={() => {
        if (sortable) setDraggedCards(quota.cards)
      }}
      onDragEnd={handleDragEnd}
    >
      <section className="k-u-qcards" aria-label={t('quota.cardsLabel')}>
        {shown.map((model, index) => (
          <QuotaAccountCard
            key={model.key}
            model={model}
            index={index}
            total={shown.length}
            named={quota.named}
            now={quota.now}
            away={away}
            sortable={sortable}
            sortHintId={sortable ? sortHintId : undefined}
            dragging={draggedCards !== null}
            onMove={handleMove}
            onRetry={() => quota.retryCard(model.key)}
          />
        ))}
      </section>
    </DragDropProvider>
  )

  return (
    <div className="k-u-qview">
      {sortable && (
        <span id={sortHintId} className="sr-only">
          {t('quota.reorderHint')}
        </span>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>
      {shown.length > 0 &&
        (hasExternalSections ? (
          <div className="k-u-qsec">
            <header className="k-u-qsec__head">
              <span className="k-u-qsec__title">
                <b>{t('quota.sections.native')}</b>
                <span className="k-u-qsec__count k-num">{shown.length}</span>
              </span>
            </header>
            {nativeGrid}
          </div>
        ) : (
          nativeGrid
        ))}
      {quota.externalSections.map((section) => (
        <ExternalQuotaSection
          key={section.prefKey}
          section={section}
          named={quota.named}
          now={quota.now}
          away={away}
          onRetry={() => quota.retryExternalSource(section.hostId, section.source.sourceKey)}
          onToggleInRing={() => quota.toggleExternalInRing(section.prefKey)}
          onToggleCollapsed={() => quota.toggleExternalCollapsed(section.prefKey)}
        />
      ))}
      <p className="k-u-qnone">
        <Icon icon={InformationCircleIcon} size={13} />
        <span>{footerNote}</span>
      </p>
    </div>
  )
}

function ExternalQuotaSection({
  section,
  named,
  now,
  away,
  onRetry,
  onToggleInRing,
  onToggleCollapsed,
}: {
  section: ExternalQuotaSectionModel
  named: boolean
  now: number
  away: boolean
  onRetry: () => void
  onToggleInRing: () => void
  onToggleCollapsed: () => void
}) {
  const { t } = useTranslation('usage')
  const hostName = useHostName()
  const { source, cards, mergedCount, inRing, autoInRing, collapsed } = section
  const isPlugin = source.kind === 'plugin'

  const openManage = () => {
    if (isPlugin && source.pluginId) {
      openMarketplace({ item: source.pluginId, hostId: section.hostId })
    } else if (source.providerId) {
      openProviderSettings(source.providerId)
    } else {
      openSettings('providers')
    }
  }

  return (
    <div className="k-u-qsec" data-collapsed={collapsed || undefined}>
      <header className="k-u-qsec__head">
        <button
          type="button"
          className="k-u-qsec__toggle"
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
        >
          <span aria-hidden className="k-u-qsec__chev" data-collapsed={collapsed || undefined}>
            <Icon icon={ArrowDown01Icon} size={13} />
          </span>
          <Icon icon={isPlugin ? PlugSocketIcon : ServerStack01Icon} size={14} />
          <b className="k-u-qsec__name">{source.title}</b>
          <span className="k-u-qtier">
            {isPlugin ? t('quota.external.kindPlugin') : t('quota.external.kindProvider')}
          </span>
          {named && (
            <span className="k-u-qsec__meta">
              <Icon icon={ComputerIcon} size={12} />
              <span>{hostName(section.hostId)}</span>
            </span>
          )}
          {cards.length > 0 && <span className="k-u-qsec__count k-num">{cards.length}</span>}
          {mergedCount > 0 && (
            <span className="k-u-qsec__meta">
              {t('quota.external.mergedCount', { count: mergedCount })}
            </span>
          )}
        </button>

        <span className="k-u-qsec__end">
          {autoInRing ? (
            <span className="k-u-qsec__auto">{t('quota.external.inRingAuto')}</span>
          ) : (
            <label className="k-u-qsec__ring">
              <span>{t('quota.external.includeInRing')}</span>
              <button
                type="button"
                role="switch"
                aria-checked={inRing}
                aria-label={t('quota.external.includeInRingAria', { source: source.title })}
                className="k-u-qswitch"
                onClick={onToggleInRing}
              />
            </label>
          )}
          <button type="button" className="k-u-qsec__link" onClick={openManage}>
            <span>{t('quota.external.manage')}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </button>
        </span>
      </header>

      {!collapsed && (
        <>
          {cards.length > 0 && (
            <section className="k-u-qcards" aria-label={source.title}>
              {cards.map((model, index) => (
                <QuotaAccountCard
                  key={model.key}
                  model={model}
                  index={index}
                  total={cards.length}
                  named={false}
                  now={now}
                  away={away}
                  sortable={false}
                  sortHintId={undefined}
                  dragging={false}
                  onMove={() => {}}
                  onRetry={onRetry}
                />
              ))}
            </section>
          )}
          {source.state === 'error' && (
            <div className="k-u-qsec__banner" data-tone="bad">
              <Icon icon={Alert02Icon} size={14} />
              <span className="k-u-qsec__btxt">{source.error || t('limits.failedNote')}</span>
              {!away && (
                <button type="button" className="k-u-qbtn" onClick={onRetry}>
                  {t('error.retry')}
                </button>
              )}
            </div>
          )}
          {cards.length === 0 && source.state === 'needs_setup' && (
            <div className="k-u-qsec__banner">
              <Icon icon={InformationCircleIcon} size={14} />
              <span className="k-u-qsec__btxt">{t('quota.external.needsSetup')}</span>
              <button type="button" className="k-u-qbtn" onClick={openManage}>
                {t('quota.external.configure')}
              </button>
            </div>
          )}
          {cards.length === 0 && source.state === 'reading' && (
            <div className="k-u-qsec__banner">
              <Spinner className="k-u-qreading__spin" />
              <span className="k-u-qsec__btxt">{t('limits.readingShort')}</span>
            </div>
          )}
          {cards.length === 0 && source.state === 'ready' && (
            <div className="k-u-qsec__banner">
              <Icon icon={InformationCircleIcon} size={14} />
              <span className="k-u-qsec__btxt">{t('quota.external.noCards')}</span>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function MergedProvenanceBadge({
  provenance,
  now,
}: {
  provenance: readonly MergedQuotaProvenance[]
  now: number
}) {
  const { t } = useTranslation('usage')
  const [open, setOpen] = useState(false)
  return (
    <HoverCard open={open} onOpenChange={setOpen}>
      <HoverCardTrigger
        delay={80}
        closeDelay={60}
        render={
          <span className="k-u-qtier k-u-qtier--merged" tabIndex={0}>
            {t('quota.external.mergedBadge', { count: provenance.length })}
          </span>
        }
      />
      <HoverCardContent
        side="bottom"
        align="start"
        sideOffset={6}
        className="w-auto min-w-[calc(236px*var(--ui-scale))] max-w-[calc(320px*var(--ui-scale))] p-2.5"
      >
        <div className="k-u-qtip">
          <div className="k-u-qtip__title">
            <span>{t('quota.external.provenanceTitle')}</span>
          </div>
          {provenance.map((entry) => {
            const kindLabel =
              entry.kind === 'native'
                ? t('quota.external.kindNative')
                : entry.kind === 'plugin'
                  ? t('quota.external.kindPlugin')
                  : t('quota.external.kindProvider')
            return (
              <div
                key={`${entry.kind}:${entry.sourceKey}:${entry.hostId ?? ''}`}
                className="k-u-qtip__r"
              >
                <span>
                  {entry.title} · {kindLabel}
                </span>
                <b className="k-num">
                  {entry.winner ? t('quota.external.provenanceLatest') : ''}
                  {entry.winner && entry.observedAt ? ' · ' : ''}
                  {entry.observedAt ? shortAgo(entry.observedAt, now) : ''}
                </b>
              </div>
            )
          })}
        </div>
      </HoverCardContent>
    </HoverCard>
  )
}

function groupHeadingText(group: QuotaWindowGroup<QuotaWindowItem>, t: TFunction<'usage'>): string {
  if (group.kind === 'overage') return t('limits.extraUsage')
  if (group.kind === 'all') return t('quota.allModels')
  return group.name ?? t('quota.allModels')
}

function formatRowStatus(
  item: QuotaWindowItem,
  now: number,
  t: TFunction<'usage'>,
): { text: string; tone: '' | 'idle' | 'warn' | 'bad' } {
  const { status } = item.analysis
  switch (status.kind) {
    case 'idle':
      return { text: t('limits.notStarted'), tone: 'idle' }
    case 'covered':
      return {
        text:
          status.coveredBy === 'resourcePack'
            ? t('quota.usingResourcePack')
            : status.coveredBy === 'credits'
              ? t('quota.usingCredits')
              : t('quota.usingExtraUsage'),
        tone: status.tone === 'neutral' ? '' : 'warn',
      }
    case 'amount': {
      const amt = item.ring.limit.amount!
      return {
        text: planAmount(amt.used, amt.total, amt.unit, formatUnit(amt.unit, t)),
        tone: status.tone === 'bad' ? 'bad' : '',
      }
    }
    case 'recover': {
      if (status.resetsAt !== null) {
        const time = planResetShort(status.resetsAt, now)
        if (time) return { text: t('limits.recoverIn', { time }), tone: 'bad' }
      }
      return { text: t('limits.reached'), tone: 'bad' }
    }
    case 'paceOut': {
      const time = roughly(status.outAt - now)
      return {
        text: time
          ? t('limits.outIn', { time })
          : (planReset(item.ring.limit.resetsAt!, now) ?? ''),
        tone: status.tone,
      }
    }
    case 'reset':
      return { text: planReset(status.resetsAt, now) ?? '', tone: '' }
    default:
      return { text: '', tone: '' }
  }
}

/** One account card: header, model-grouped 4-column window bars, and conditional footer. */
function QuotaAccountCard({
  model,
  index,
  total,
  named,
  now,
  away,
  sortable,
  sortHintId,
  dragging,
  onMove,
  onRetry,
}: {
  model: QuotaCardModel
  index: number
  total: number
  named: boolean
  now: number
  away: boolean
  sortable: boolean
  sortHintId: string | undefined
  dragging: boolean
  onMove: (from: number, to: number) => void
  onRetry: () => void
}) {
  const { t } = useTranslation('usage')
  const hostName = useHostName()
  const { card, windows, groups } = model
  const installed = useAgentsStore((s) => {
    const agent = agentsOn(s, card.hostId).byId[card.agentId]
    return agent ? isRunnableHarness(agent) : true
  })
  const [spending, setSpending] = useState(false)
  const { ref: sortableRef, isDragging } = useSortable({
    id: card.key,
    index,
    disabled: !sortable,
    transition: prefersReducedMotion() ? null : undefined,
  })

  const failed = card.state === 'failed'
  const failure = useMemo(() => (failed ? formatCardFailure(card, t) : null), [card, failed, t])
  const reading = card.state === 'reading'
  const where = [...new Set(card.places.map((place) => hostName(place.hostId)))]
  const profiles = associatedProfilesSummary(card.places, hostName)
  const nameTooltip = profiles
    ? `${card.name}\n${profiles.entries
        .map((entry) => (entry.hostName ? `${entry.hostName} · ${entry.name}` : entry.name))
        .join('\n')}`
    : card.places.length > 1
      ? `${card.name}\n${card.places
          .map((place) => `${hostName(place.hostId)} · ${place.agentName}`)
          .join('\n')}`
      : card.name
  const placesTooltip =
    card.places.length > 1
      ? card.places.map((place) => `${hostName(place.hostId)} · ${place.agentName}`).join('\n')
      : undefined
  const staleAge =
    !failed && card.readAt !== null && now - card.readAt > STALE ? shortAgo(card.readAt, now) : null
  const canJumpUsage = !reading && !away && !card.externalSource && card.places.length > 0

  const openUsage = (window?: WindowChoice) => {
    openUsageAccount(
      {
        card: card.key,
        name: card.name,
        tier: card.tier,
        agentId: card.agentId,
        hostId: card.hostId,
        places: card.places,
      },
      window,
    )
  }

  const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!sortable || !event.altKey || event.target !== event.currentTarget) return
    const step = { ArrowRight: 1, ArrowDown: 2, ArrowLeft: -1, ArrowUp: -2 }[event.key]
    if (!step) return
    const target = Math.max(0, Math.min(total - 1, index + step))
    if (target === index) return
    event.preventDefault()
    onMove(index, target)
  }

  const unmeasured = card.unmeasured ?? []
  const balances = [
    ...(card.totals ?? []).map((total) => ({ label: 'Balance', ...total })),
    ...(card.balances ?? []),
  ]
  const resets = card.resets
  const hasUncoveredReached = windows.some((w) => w.analysis.reached && !w.analysis.covered)
  const hasWindowBody =
    reading || card.state === 'notYet' || windows.length > 0 || unmeasured.length > 0
  const awaitsRun = card.awaitsRun ? t('limits.awaitsRun', { name: card.awaitsRun }) : null
  // Nothing to show yet takes one line, with the reason.
  const nothingYet =
    card.state === 'notYet' &&
    windows.length === 0 &&
    unmeasured.length === 0 &&
    balances.length === 0
      ? (awaitsRun ?? t(card.noPlanUsage ? 'quota.noPlanUsage' : 'quota.notYetLong'))
      : null
  const footNote = nothingYet === null ? awaitsRun : null
  const hasFooter = resets !== null || balances.length > 0 || failed || footNote !== null

  const shortcuts = sortable ? 'Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight' : undefined
  const tags = [
    card.externalSource?.pooledCount &&
      t('quota.external.pooled', { count: card.externalSource.pooledCount }),
    card.externalSource?.activeRoute && t('quota.external.activeRoute'),
  ].filter((tag) => typeof tag === 'string')
  const factsOf = (limit: PlanLimit): LimitFacts => {
    const item = windows.find((one) => one.ring.limit === limit)
    if (!item) return {}
    const { pace, passed, idle, isOverage, reached } = item.analysis
    return {
      label: isOverage ? t('quota.thisMonth') : null,
      status: formatRowStatus(item, now, t).text,
      passed: passed === null ? null : Math.round(passed * 100),
      forecast:
        pace && pace.outAt !== null && !idle && !reached
          ? t('quota.tip.runsOutAt', { time: momentText(pace.outAt, now) })
          : null,
    }
  }
  const openWindow = (window: string) => {
    const item = windows.find((one) => one.ring.limit.window === window)
    const range = item && canJumpUsage ? quotaRange(card.key, item.ring.limit, now) : null
    return range ? () => openUsage(range.choice) : null
  }

  // One of several workspaces of an email already has the plan in its name.
  const tier = card.tier && card.name.includes(` \u00b7 ${card.tier}`) ? null : card.tier
  const cardLabel = [card.name, card.plan ?? tier, named ? where.join(' · ') : null]
    .filter(Boolean)
    .join(', ')

  return (
    <>
      {spending && resets?.each && resets.each.length > 0 && (
        <SpendResetDialog
          account={card.email ?? card.name}
          resets={resets}
          each={resets.each}
          onSpent={onRetry}
          onClose={() => setSpending(false)}
        />
      )}
      <LimitsPart
        place="usage"
        name={card.name}
        agent={card.agentId}
        plan={card.tier}
        host={named ? where.join(' · ') : null}
        state={reading || failed || card.state === 'notYet' ? card.state : 'ready'}
        status={
          failed
            ? t('limits.failed')
            : reading
              ? t('limits.reading')
              : card.state === 'notYet'
                ? (nothingYet ?? t('quota.notYetLong'))
                : awaitsRun
        }
        error={failure?.summary}
        age={staleAge}
        tags={tags}
        limits={[...windows.map((item) => item.ring.limit), ...unmeasured]}
        factsOf={factsOf}
        balances={balances}
        resets={resets}
        mark={<AccountMark card={card} size={16} />}
        help={failed && failureHelp(card, failure, away, t)}
        onOpen={canJumpUsage ? () => openUsage() : undefined}
        openWindow={openWindow}
        onRetry={away ? undefined : onRetry}
        onReset={!away && canSpendReset(resets) ? () => setSpending(true) : undefined}
        root={
          <article
            ref={sortable ? sortableRef : undefined}
            data-kettu-slot="card"
            tabIndex={0}
            aria-label={cardLabel}
            aria-describedby={sortHintId}
            aria-keyshortcuts={shortcuts}
            data-sortable={sortable || undefined}
            data-dragging={isDragging || undefined}
            onKeyDown={handleCardKeyDown}
          />
        }
      >
        <article
          ref={sortable ? sortableRef : undefined}
          data-kettu-slot="card"
          tabIndex={0}
          aria-label={cardLabel}
          aria-describedby={sortHintId}
          aria-keyshortcuts={shortcuts}
          className="k-u-qcard"
          data-sortable={sortable || undefined}
          data-dragging={isDragging || undefined}
          data-failed={failed || undefined}
          data-line={(nothingYet !== null && !hasFooter) || undefined}
          onKeyDown={handleCardKeyDown}
        >
          <header className="k-u-qcard__head">
            <span className="k-u-qcard__mk">
              {card.externalSource ? (
                <ProviderMark id={card.externalBrand ?? undefined} name={card.name} size={16} />
              ) : (
                <AgentMark agent={card.agentId} hostId={card.hostId} size={16} mono={!installed} />
              )}
            </span>
            <b className="k-u-qcard__name" title={nameTooltip}>
              {card.name}
            </b>
            {reading ? (
              <span className="k-u-qreading">
                <Spinner className="k-u-qreading__spin" />
                <span>{t('limits.readingShort')}</span>
              </span>
            ) : failed ? (
              <span className="k-u-qtier" data-tone="bad" title={failure?.title ?? undefined}>
                {t('limits.failed')}
              </span>
            ) : (
              tier && <span className="k-u-qtier">{tier}</span>
            )}
            {card.externalSource?.pooledCount ? (
              <span className="k-u-qtier">
                {t('quota.external.pooled', { count: card.externalSource.pooledCount })}
              </span>
            ) : null}
            {card.externalSource?.activeRoute ? (
              <span className="k-u-qtier" data-tone="accent">
                {t('quota.external.activeRoute')}
              </span>
            ) : null}
            {card.provenance && card.provenance.length > 1 ? (
              <MergedProvenanceBadge provenance={card.provenance} now={now} />
            ) : null}
            {nothingYet && (
              <span className="k-u-qnotyet" title={nothingYet}>
                {nothingYet}
              </span>
            )}
            <span className="k-u-qcard__end">
              {(named || staleAge) && (
                <span className="k-u-qcard__meta">
                  {named && (
                    <span className="k-u-qcard__where" title={placesTooltip}>
                      <Icon icon={ComputerIcon} size={12} />
                      <span>{where.join(' · ')}</span>
                    </span>
                  )}
                  {staleAge && (
                    <span
                      className="k-u-qcard__age"
                      title={t('limits.read', { ago: longAgo(card.readAt!, now) })}
                    >
                      <Icon icon={Clock01Icon} size={11} />
                      <span>{staleAge}</span>
                    </span>
                  )}
                </span>
              )}
              {canJumpUsage && (
                <button type="button" className="k-u-qcard__go" onClick={() => openUsage()}>
                  <span>{t('quota.viewAccountUsage')}</span>
                  <Icon icon={ArrowRight01Icon} size={13} />
                </button>
              )}
            </span>
          </header>

          {reading && windows.length === 0 ? (
            <div aria-busy className="k-u-qtbl k-u-qsk">
              <span className="sr-only">{t('limits.reading')}</span>
              {[0, 1, 2].map((i) => (
                <div key={i} aria-hidden className="contents">
                  <i className="k-u-qsk__n" />
                  <i className="k-u-qsk__b" />
                  <i className="k-u-qsk__p" />
                  <i className="k-u-qsk__t" />
                </div>
              ))}
            </div>
          ) : windows.length > 0 || unmeasured.length > 0 ? (
            <GlideList
              rows=".k-u-qrow[role='button']"
              className="k-u-qtbl"
              data-faded={failed || undefined}
            >
              {groups.map((group) => (
                <div key={group.key} className="contents">
                  {model.showGroupHeadings && (
                    <span className="k-u-qgh">{groupHeadingText(group, t)}</span>
                  )}
                  {group.items.map((item) => (
                    <QuotaBarRow
                      key={item.ring.limit.window}
                      card={card}
                      item={item}
                      groupName={model.showGroupHeadings ? groupHeadingText(group, t) : null}
                      now={now}
                      dragging={dragging}
                      onOpen={canJumpUsage ? openUsage : undefined}
                    />
                  ))}
                </div>
              ))}
              {unmeasured.map((limit) => (
                <RemainingOnlyRow key={limit.window} limit={limit} />
              ))}
            </GlideList>
          ) : null}

          {hasFooter && (
            <QuotaCardFooter
              card={card}
              resets={resets}
              balances={balances}
              failed={failed}
              failure={failure}
              note={footNote}
              hasBodyAbove={hasWindowBody}
              hasUncoveredReached={hasUncoveredReached}
              now={now}
              away={away}
              onSpendReset={() => setSpending(true)}
              onRetry={onRetry}
            />
          )}
        </article>
      </LimitsPart>
    </>
  )
}

/**
 * One window row: 4-column bar layout, time gone always drawn; hover or focus opens the tooltip,
 * and a window under way opens the account's usage over it.
 */
function QuotaBarRow({
  card,
  item,
  groupName,
  now,
  dragging,
  onOpen,
}: {
  card: UsageCard
  item: QuotaWindowItem
  groupName: string | null
  now: number
  dragging: boolean
  onOpen: ((window: WindowChoice) => void) | undefined
}) {
  const { t } = useTranslation('usage')
  const locale = currentLocale()
  const view = useLimitView()
  const [active, setActive] = useState(false)
  const left = view === 'left'
  const { ring, analysis } = item

  const range = onOpen ? quotaRange(card.key, ring.limit, now) : null
  const open = range && onOpen ? () => onOpen(range.choice) : undefined

  const winName = analysis.isOverage ? t('quota.thisMonth') : limitLength(ring.limit)
  const usedShare = Math.min(100, Math.max(0, item.percent)) / 100
  const fillShare = left ? 1 - usedShare : usedShare
  const shownPct = shownPercent(item.percent, view)
  const timeMark =
    analysis.showTimeGone && analysis.passed !== null
      ? left
        ? 1 - analysis.passed
        : analysis.passed
      : null
  const status = formatRowStatus(item, now, t)

  const tipTitle = groupName ? `${groupName} · ${winName}` : winName
  const amt = ring.limit.amount
  const amountText = amt ? planAmount(amt.used, amt.total, amt.unit, formatUnit(amt.unit, t)) : null
  const passedPercent =
    analysis.passed !== null
      ? Math.round((left ? 1 - analysis.passed : analysis.passed) * 100)
      : null

  const pace = analysis.pace
  let paceValue: string | null = null
  let paceTone: '' | 'warn' | 'bad' = ''
  if (pace && !analysis.idle && !analysis.reached) {
    if (pace.outAt !== null) {
      paceValue = t('quota.tip.runsOutAt', { time: momentText(pace.outAt, now) })
      paceTone = analysis.tone === 'bad' ? 'bad' : 'warn'
    } else if (pace.projected !== null) {
      const projected = projectedAtResetDisplay(pace.projected, view)
      paceValue = t(
        projected.mode === 'left'
          ? 'quota.tip.projectedLeftAtReset'
          : 'quota.tip.projectedUsedAtReset',
        { percent: projected.percent },
      )
    }
  }

  const resetExact =
    ring.limit.resetsAt !== null && ring.limit.resetsAt > now
      ? resetWithWeekday(ring.limit.resetsAt, locale)
      : null

  const srText = [
    tipTitle,
    t(left ? 'limits.percentLeft' : 'limits.percentUsed', { percent: shownPct }),
    status.text,
    open ? t('window.open') : null,
  ]
    .filter(Boolean)
    .join(', ')

  return (
    <HoverCard open={active && !dragging} onOpenChange={setActive}>
      <HoverCardTrigger
        delay={40}
        closeDelay={40}
        render={
          // Not a button element, which a card could not be dragged by.
          <div
            role={open ? 'button' : 'group'}
            tabIndex={0}
            aria-label={srText}
            className="k-u-qrow"
            data-active={active || undefined}
            onPointerEnter={() => setActive(true)}
            onPointerLeave={() => setActive(false)}
            onFocus={() => setActive(true)}
            onBlur={() => setActive(false)}
            onClick={open}
            onKeyDown={(event) => {
              if (!open || (event.key !== 'Enter' && event.key !== ' ')) return
              event.preventDefault()
              open()
            }}
          />
        }
      >
        <span aria-hidden className="k-u-qrow__n">
          {winName}
        </span>
        <span
          aria-hidden
          className="k-u-qbar"
          data-tone={analysis.tone}
          data-hl={active || undefined}
        >
          {timeMark !== null && <s style={{ width: `${(timeMark * 100).toFixed(1)}%` }} />}
          {fillShare > 0.001 && <i style={{ width: `${(fillShare * 100).toFixed(1)}%` }} />}
          {timeMark !== null && <b style={{ left: `${(timeMark * 100).toFixed(1)}%` }} />}
        </span>
        <b aria-hidden className="k-u-qrow__p k-num">
          {shownPct}%
        </b>
        <span aria-hidden className="k-u-qrow__t k-num" data-tone={status.tone || undefined}>
          {status.text}
        </span>
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align="center"
        sideOffset={6}
        className="pointer-events-none w-auto min-w-[calc(236px*var(--ui-scale))] max-w-[calc(320px*var(--ui-scale))] p-2.5"
      >
        <div className="k-u-qtip">
          <div className="k-u-qtip__title">
            <AccountMark card={card} size={13} />
            <span>{tipTitle}</span>
          </div>
          <div className="k-u-qtip__r">
            <span>{t(left ? 'quota.tip.left' : 'quota.tip.used')}</span>
            <b className="k-num">{amountText ? `${shownPct}% · ${amountText}` : `${shownPct}%`}</b>
          </div>
          {passedPercent !== null && !analysis.idle && !analysis.reached && (
            <div className="k-u-qtip__r">
              <span>{t(left ? 'quota.tip.windowLeft' : 'quota.tip.windowPassed')}</span>
              <b className="k-num">{passedPercent}%</b>
            </div>
          )}
          {paceValue && (
            <div className="k-u-qtip__r" data-tone={paceTone || undefined}>
              <span>{t('quota.tip.atPace')}</span>
              <b className="k-num">{paceValue}</b>
            </div>
          )}
          {analysis.idle && (
            <div className="k-u-qtip__r">
              <span>{t('quota.tip.status')}</span>
              <b>{t('limits.notStarted')}</b>
            </div>
          )}
          {analysis.covered && (
            <div className="k-u-qtip__r" data-tone={status.tone || undefined}>
              <span>{t('quota.tip.status')}</span>
              <b>{status.text}</b>
            </div>
          )}
          {resetExact && (
            <div className="k-u-qtip__r">
              <span>{t('quota.tip.resets')}</span>
              <b className="k-num">{resetExact}</b>
            </div>
          )}
          {open && <div className="k-u-qtip__empty">{t('window.open')}</div>}
        </div>
      </HoverCardContent>
    </HoverCard>
  )
}

/** Remaining-only window without a total/percentage: no bar, just the window name and remaining amount. */
function RemainingOnlyRow({ limit }: { limit: PlanLimit }) {
  const { t } = useTranslation('usage')
  const winName = limitLength(limit)
  const amt = limit.amount
  if (!amt) return null
  const remaining = Math.max(0, amt.total > 0 ? amt.total - amt.used : amt.used)
  const text = planBalance(remaining, amt.unit, formatUnit(amt.unit, t))
  return (
    <div className="k-u-qrow k-u-qrow--plain">
      <span className="k-u-qrow__n">{winName}</span>
      <span className="k-u-qrow__rem k-num">{t('quota.remainingOnly', { amount: text })}</span>
    </div>
  )
}

/** Card footer below a hairline: reset cards, balances, and failed-read retry. */
/** What to do about a failed reading, with where to do it; null when there is nothing. */
function failureHelp(
  card: UsageCard,
  failure: CardFailureSummary | null,
  away: boolean,
  t: TFunction<'usage'>,
): ReactNode {
  if (!failure) return null
  const isNativeAgent = !card.externalSource
  if (failure.kind === 'network' && isNativeAgent) {
    return (
      <Trans
        t={t}
        i18nKey="quota.failure.proxyHint"
        components={{
          link: !away ? (
            <button
              type="button"
              className="k-u-qfoot__link"
              onClick={() => openHostSettingsRow(card.hostId, 'agents', card.agentId, 'proxy')}
            />
          ) : (
            <span />
          ),
        }}
      />
    )
  }
  if (failure.kind === 'verify-account') {
    if (failure.verifyUrl) {
      return (
        <>
          <a href={failure.verifyUrl} target="_blank" rel="noreferrer" className="k-u-qfoot__link">
            {t('quota.failure.verifyAction')}
          </a>
          {failure.verifyFallback && (
            <>
              {' · '}
              <Trans
                t={t}
                i18nKey="quota.failure.verifyFallbackHint"
                components={{ code: <code className="k-code" /> }}
              />
            </>
          )}
        </>
      )
    }
    if (failure.learnMoreUrl) {
      return (
        <a href={failure.learnMoreUrl} target="_blank" rel="noreferrer" className="k-u-qfoot__link">
          {t('quota.failure.learnMore')}
        </a>
      )
    }
    if (isNativeAgent && !away) {
      return (
        <button
          type="button"
          className="k-u-qfoot__link"
          onClick={() => openHostSettingsItem(card.hostId, 'agents', card.agentId)}
        >
          {t('quota.failure.openAgentSettings')}
        </button>
      )
    }
  }
  if (failure.kind === 'auth' && isNativeAgent && !away) {
    return (
      <button
        type="button"
        className="k-u-qfoot__link"
        onClick={() => openHostSettingsItem(card.hostId, 'agents', card.agentId)}
      >
        {t('quota.failure.openAgentSettings')}
      </button>
    )
  }
  return null
}

function QuotaCardFooter({
  card,
  resets,
  balances,
  failed,
  failure,
  note: footNote,
  hasBodyAbove,
  hasUncoveredReached,
  now,
  away,
  onSpendReset,
  onRetry,
}: {
  card: UsageCard
  resets: UsageCard['resets']
  balances: readonly ProviderBalance[]
  failed: boolean
  failure: CardFailureSummary | null
  /** What the readings wait for, which is no failure. */
  note: string | null
  hasBodyAbove: boolean
  hasUncoveredReached: boolean
  now: number
  away: boolean
  onSpendReset: () => void
  onRetry: () => void
}) {
  const { t } = useTranslation('usage')
  const locale = currentLocale()
  const decimalFormat = useMemo(
    () => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }),
    [locale],
  )

  const failureGuidance = failureHelp(card, failure, away, t)

  const lastReadNote =
    failed && card.readAt !== null
      ? card.rings.length > 0
        ? t('quota.failedLastReadKept', { ago: longAgo(card.readAt, now) })
        : t('limits.lastRead', { ago: longAgo(card.readAt, now) })
      : null

  return (
    <footer className="k-u-qfoot" data-bare={!hasBodyAbove || undefined}>
      {resets && <ResetFooterRow resets={resets} away={away} onSpend={onSpendReset} />}
      {balances.map((balance) => {
        const isCredits = balance.currency === 'credits'
        const isGenericCredits = balance.label === 'Balance' && isCredits
        const label = isGenericCredits ? t('limits.units.credits') : balanceLabel(balance.label)
        const value = isGenericCredits
          ? decimalFormat.format(balance.amount)
          : planBalance(balance.amount, balance.currency, formatUnit(balance.currency, t))
        const depleted = balance.amount <= 0
        // One empty wallet of several says nothing: the total tells whether money is left.
        const part = balance.label !== 'Balance' && (card.totals?.length ?? 0) > 0
        const expiryNote =
          balance.expiresAt != null && balance.expiresAt > 0
            ? t(balance.expiresAt <= now ? 'limits.expiredOn' : 'limits.expiresOn', {
                date: calendarDate(balance.expiresAt),
              })
            : null
        let statusNote: string | null = null
        if (card.harnessId === 'codex' && isCredits) {
          if (depleted) {
            statusNote = hasUncoveredReached ? t('quota.creditsOutWaiting') : t('limits.reached')
          } else {
            statusNote = t('quota.creditsNote')
          }
        }
        const note = [statusNote, expiryNote].filter(Boolean).join(' · ') || null
        return (
          <div key={`${balance.label}/${balance.currency}`} className="contents">
            <span className="k-u-qfoot__l">{label}</span>
            <span className="k-u-qfoot__v">
              <b className="k-num" data-tone={depleted && !part ? 'bad' : undefined}>
                {value}
              </b>
              {note && <span title={note}>{note}</span>}
            </span>
            <span aria-hidden />
          </div>
        )
      })}
      {footNote && (
        <div className="contents">
          <div className="k-u-qfoot__err">
            <span className="k-u-qfoot__hint">
              <span>{footNote}</span>
              {card.readAt !== null && (
                <>
                  <span aria-hidden>·</span>
                  <span>{t('limits.lastRead', { ago: longAgo(card.readAt, now) })}</span>
                </>
              )}
            </span>
          </div>
          <span aria-hidden />
        </div>
      )}
      {failed && (
        <div className="contents">
          <div className="k-u-qfoot__err">
            <span className="k-u-qfoot__reason" data-tone="bad" title={failure?.title ?? undefined}>
              {failure?.summary ?? t('limits.failedNote')}
            </span>
            {(failureGuidance || lastReadNote) && (
              <span className="k-u-qfoot__hint">
                {failureGuidance && <span>{failureGuidance}</span>}
                {failureGuidance && lastReadNote && <span aria-hidden>·</span>}
                {lastReadNote && <span>{lastReadNote}</span>}
              </span>
            )}
          </div>
          {!away ? (
            <button type="button" className="k-u-qbtn" onClick={onRetry}>
              {t('error.retry')}
            </button>
          ) : (
            <span aria-hidden />
          )}
        </div>
      )}
    </footer>
  )
}

function ResetFooterRow({
  resets,
  away,
  onSpend,
}: {
  resets: NonNullable<UsageCard['resets']>
  away: boolean
  onSpend: () => void
}) {
  const { t } = useTranslation('usage')
  const countText = resets.count > 0 ? t('resets.cardsCount', { count: resets.count }) : null
  let note: ReactNode = null
  let canSpend = false

  if (resets.error === 'sign-in-expired') {
    note = <span data-tone="warn">{t('resets.error.sign-in-expired')}</span>
  } else if (resets.error === 'details') {
    note = <span>{t('resets.error.detailsShort')}</span>
  } else if (resets.error === 'failed') {
    note = <span>{t('resets.error.failed')}</span>
    canSpend = Boolean(resets.each && resets.each.length > 0)
  } else if (resets.each && resets.each.length > 0) {
    const first = resets.each[0]!
    note = (
      <span>
        {first.until === null
          ? t('resets.never')
          : resets.count > 1
            ? t('resets.earliestUntil', { time: monthDayTime(first.until) })
            : t('resets.until', { time: monthDayTime(first.until) })}
      </span>
    )
    canSpend = true
  } else if (resets.count > 0) {
    note = <span>{t('resets.error.detailsShort')}</span>
  }

  return (
    <div className="contents">
      <span className="k-u-qfoot__l">{t('resets.label')}</span>
      <span className="k-u-qfoot__v">
        {countText && <b className="k-num">{countText}</b>}
        {note}
      </span>
      {canSpend && !away ? (
        <button type="button" className="k-u-qbtn" onClick={onSpend}>
          {t('resets.use')}
        </button>
      ) : (
        <span aria-hidden />
      )}
    </div>
  )
}
