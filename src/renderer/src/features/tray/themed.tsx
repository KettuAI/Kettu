// The panel's widgets and accounts drawn from the theme's templates. Loaded with the first theme that
// has one of them: `theme-parts.ts` brings it in. Kettu keeps the grid, the handles and what a press
// does; a template that fails leaves its place to Kettu's own drawing.

import './themed.css'

import { useContext, type ReactNode } from 'react'
import Coins01Icon from '@hugeicons/core-free-icons/Coins01Icon'
import ComputerIcon from '@hugeicons/core-free-icons/ComputerIcon'
import PencilEdit02Icon from '@hugeicons/core-free-icons/PencilEdit02Icon'
import PieChartIcon from '@hugeicons/core-free-icons/PieChartIcon'
import Store01Icon from '@hugeicons/core-free-icons/Store01Icon'
import TimeScheduleIcon from '@hugeicons/core-free-icons/TimeScheduleIcon'
import type { IconSvgElement } from '@hugeicons/react'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { TraySwitch } from '@shared/tray'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import type { ActiveComponent, ThemedProps } from '@renderer/features/theme-components/active'
import { known } from '@renderer/features/theme-components/data'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { Themed } from '@renderer/features/theme-components/themed'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { LimitsPart } from '@renderer/features/usage/limits-part'
import { windowPace } from '@renderer/features/usage/plan-cards'
import { shownPercent } from '@renderer/lib/plan-limit'
import { MiniBars } from './bars'
import { ControllerContext, PanelApiContext, useTip } from './context'
import {
  agoText,
  amountText,
  clockTime,
  compactTokens,
  compactWindowLabel,
  percentText,
  usdText,
} from './format'
import { t } from './i18n'
import {
  AccountMiniRing,
  AccountRings,
  LimitAccounts,
  LimitTip,
  type AccountProps,
} from './limit-cells'
import { Mark } from './mark'
import { routineMark } from './model'
import { useTrayStore } from './store'
import { SWITCHES, type SwitchTileView } from './switches'
import {
  barTexts,
  PAGE_ICON,
  useLimits,
  usePlugin,
  useRoutines,
  useShownPages,
  useUsage,
} from './views'
import type { TrayWidgetProps } from './widgets'

type Data = ComponentData<'tray.widget'>
type Kind = 'plugin' | Exclude<TrayWidgetProps['item']['kind'], PluginSlotKey>

interface PartProps extends TrayWidgetProps {
  of: ActiveComponent<'tray.widget'>
  children: ReactNode
}

/** What a widget hands its template, over the fields it has nothing to say in. */
function Draw({
  of,
  item,
  kind = item.kind as Kind,
  data,
  onPress,
  tip,
  children,
  ...rest
}: Pick<PartProps, 'of' | 'item' | 'children'> & {
  kind?: Kind
  data: Pick<Data, 'state' | 'title' | 'short'> & Partial<Data>
  /** What a press on the whole widget does; none where several things can be pressed. */
  onPress?: () => void
  tip?: object
} & Pick<ThemedProps<'tray.widget'>, 'actions' | 'actionOf' | 'parts' | 'partOf'>) {
  return (
    <Themed
      of={of}
      data={{
        kind,
        size: item.size,
        refreshing: false,
        pages: [],
        ranges: [],
        bars: [],
        agents: [],
        ...data,
      }}
      {...rest}
      root={{
        render: (
          <div
            data-low={(item.kind === 'limits' && data.state === 'empty') || undefined}
            {...(onPress ? opensOnPress(onPress) : {})}
            {...tip}
          />
        ),
      }}
      fallback={children}
    />
  )
}

/** The widget's icon, or moving dots while it is busy. */
const iconPart =
  (icon: IconSvgElement, busy = false, color = '') =>
  (size = 16) =>
    busy ? (
      <TurnDots
        phase="working"
        className={`${size <= 10 ? 'size-2.5' : size <= 12 ? 'size-3' : 'size-3.5'} ${color}`}
      />
    ) : (
      <Glyph icon={icon} size={size} />
    )

function ActionPart({ item, ...props }: PartProps) {
  const api = useContext(PanelApiContext)!
  const fresh = item.kind === 'new-session'
  const open = () => api.tray.open({ kind: fresh ? 'new-session' : 'app' })
  return (
    <Draw
      {...props}
      item={item}
      data={{
        state: 'ready',
        title: t(fresh ? 'newSession' : 'openKettu'),
        short: fresh ? t('widgets.newSessionShort') : 'Kettu',
        shortcut: fresh ? '⌘N' : '⌘O',
      }}
      onPress={open}
      actions={{ open }}
      parts={{ icon: iconPart(fresh ? PencilEdit02Icon : ComputerIcon) }}
    />
  )
}

function PagesPart(props: PartProps) {
  const api = useContext(PanelApiContext)!
  const pages = useShownPages()
  const signal = useTrayStore((s) => routineMark(Object.values(s.routines))?.kind)
  const page = (name: string) => pages.find((one) => one === name)
  return (
    <Draw
      {...props}
      data={{
        state: 'ready',
        title: t('pages.label'),
        short: t('pages.label'),
        pages: pages.map((id) => ({
          id,
          label: t(`pages.${id}`),
          ...known({ mark: id === 'routines' ? signal : null }),
        })),
      }}
      actionOf={(name) => {
        const open = page(name)
        return open && (() => api.tray.open({ kind: 'page', page: open }))
      }}
      parts={{ icon: iconPart(Store01Icon) }}
      partOf={(name) => {
        const shown = page(name)
        return shown && ((size = 15) => <Glyph icon={PAGE_ICON[shown]} size={size} />)
      }}
    />
  )
}

const SWITCH_STATE: Readonly<Record<SwitchTileView['tone'], string>> = {
  off: 'off',
  on: 'on',
  warn: 'warning',
  danger: 'failed',
  busy: 'busy',
}

function SwitchPart({ item, ...props }: PartProps) {
  const api = useContext(PanelApiContext)!
  const useView = SWITCHES[item.kind as TraySwitch]
  const { tone, icon, title, short, note, noDot, tip, settingRow, onActivate } = useView()
  const said = useTip(`sw-${settingRow}`, () => <div>{tip}</div>)
  const busy = tone === 'busy'
  const press = () => {
    if (!busy) onActivate()
  }
  return (
    <Draw
      {...props}
      item={item}
      data={{
        state: noDot ? 'ready' : SWITCH_STATE[tone],
        title,
        short,
        note,
        settings: t('widgets.openSetting', { name: title }),
      }}
      onPress={press}
      tip={tip ? said : undefined}
      actions={{
        open: press,
        settings: () => api.tray.open({ kind: 'setting', row: settingRow }),
      }}
      parts={{ icon: iconPart(icon, busy, 'text-(--tray-accent)') }}
    />
  )
}

function UsagePart({ item, usageRange, onUsageRange, now, editing, ...props }: PartProps) {
  const api = useContext(PanelApiContext)!
  const controller = useContext(ControllerContext)!
  const { size } = item
  const usage = useUsage(size, usageRange, now)
  const { active, activeInfo, tokenUnit, scanning } = usage
  const large = size === '4x2'
  const range = large ? usageRange : '7d'
  const chart = large ? active : usage.weekView
  const open = () => api.tray.open({ kind: 'page', page: 'usage' })
  const retry = () => controller.refreshUsage()
  const failed = usage.activeError
  const busy = usage.showingLoading
  const empty = active.empty && !busy && !failed
  const tokens = compactTokens(active.tokens, tokenUnit)
  const byTokens = active.unit === 'tokens'
  const unpriced = t(active.unpricedOnly ? 'usage.unpricedHint' : 'usage.partlyUnpriced')
  const cached = active.cachePct
  const highest = Math.max(...chart.bars.map((bar) => bar.value), 0.0001)
  return (
    <Draw
      {...props}
      item={item}
      data={{
        state: busy ? 'busy' : failed ? 'failed' : empty ? 'empty' : 'ready',
        title: t('usage.title'),
        short: t('usage.title'),
        refreshing: scanning && !busy,
        unit: byTokens ? t('usage.tokensToday') : t('usage.today'),
        ranges: large
          ? (['today', '7d'] as const).map((id) => ({
              id,
              label: t(id === 'today' ? 'usage.today' : 'usage.week'),
              selected: id === usageRange,
            }))
          : [],
        bars: chart.bars.map((bar) => {
          const { detail, ...said } = barTexts(bar, range, chart.unit, tokenUnit)
          return { ...said, ...known({ detail }), share: bar.value / highest, peak: bar.peak }
        }),
        agents: active.agents.map((row) => ({
          id: row.agentId,
          name: row.name,
          tokens: compactTokens(row.tokens, tokenUnit),
          cost: row.cost === null ? t('usage.noPrice') : usdText(row.cost),
          share: row.share / 100,
          color: row.color,
        })),
        ...known({
          value:
            busy || failed ? null : empty ? '$0.00' : byTokens ? tokens : usdText(active.cost ?? 0),
          detail:
            busy || failed || empty
              ? null
              : size === '2x2'
                ? tokens
                : byTokens
                  ? unpriced
                  : large
                    ? tokens
                    : `${tokens} · ${t('usage.turns', { count: active.turns || active.requests })}`,
          saved:
            busy || failed || empty
              ? null
              : size === '4x1'
                ? !byTokens && active.cacheSaved >= 0.01
                  ? `-${usdText(active.cacheSaved)}`
                  : null
                : cached === null
                  ? null
                  : large
                    ? t('usage.cachePct', { percent: cached })
                    : `${cached}%`,
          age:
            activeInfo.error && activeInfo.summary
              ? t('usage.staleData', { time: clockTime(activeInfo.readAt ?? now, now) })
              : null,
          message: busy
            ? t('usage.scanning')
            : failed
              ? t('usage.loadError')
              : !empty
                ? null
                : range === 'today' || !large
                  ? t('usage.emptyTitle')
                  : t('usage.emptyWeekTitle'),
          hint: failed ? t('usage.loadErrorSub') : empty ? t('usage.emptySub') : null,
          button: failed || activeInfo.error ? t('usage.retry') : empty ? t('usage.open') : null,
        }),
      }}
      onPress={large ? undefined : failed ? retry : open}
      actions={{ open, retry }}
      actionOf={(name) =>
        large && (name === 'today' || name === '7d') ? () => onUsageRange(name) : null
      }
      parts={{
        icon: iconPart(Coins01Icon, busy || scanning),
        chart: (
          <MiniBars
            bars={chart.bars}
            mode={large ? 'normal' : size === '4x1' ? 'compact' : 'wide'}
            range={range}
            editing={editing}
            tokenUnit={tokenUnit}
            unit={chart.unit}
          />
        ),
      }}
      partOf={(name) => {
        const row = active.agents.find(({ agentId }) => agentId === name)
        return row && ((mark = 12) => <Mark agent={row.agentId} dot={row.dot} size={mark} />)
      }}
    />
  )
}

function LimitsWidgetPart({ item, now, editing, ...props }: PartProps) {
  const api = useContext(PanelApiContext)!
  const { limits, stale } = useLimits(now)
  const empty = limits.cells.length === 0
  return (
    <Draw
      {...props}
      item={item}
      data={{
        state: empty ? 'empty' : 'ready',
        title: t('limits.title'),
        short: t('limits.title'),
        ...known({
          age:
            stale && limits.readAt !== null
              ? t('limits.updated', { ago: agoText(limits.readAt, now) })
              : null,
          message: empty ? t('limits.emptyTitle') : null,
          hint: empty ? t('limits.emptySub') : null,
          button: empty ? t('limits.seeUsage') : null,
        }),
      }}
      actions={{ open: () => api.tray.open({ kind: 'page', page: 'usage' }) }}
      parts={{
        icon: iconPart(PieChartIcon),
        accounts: empty ? null : (
          <LimitAccounts
            size={item.size}
            limits={limits}
            stale={stale}
            now={now}
            editing={editing}
          />
        ),
      }}
    />
  )
}

function RoutinesPart({ item, now, ...props }: PartProps) {
  const api = useContext(PanelApiContext)!
  const { summary, nextText, status, sub } = useRoutines(now)
  const busy = summary.kind === 'running'
  const open = () => api.tray.open({ kind: 'page', page: 'routines' })
  return (
    <Draw
      {...props}
      item={item}
      data={{
        state: busy ? 'busy' : summary.kind === 'idle' ? 'ready' : summary.kind,
        title: t('pages.routines'),
        short: t('pages.routines'),
        note: status,
        ...known({ detail: sub, next: nextText }),
      }}
      onPress={open}
      actions={{ open }}
      parts={{ icon: iconPart(TimeScheduleIcon, busy) }}
    />
  )
}

function PluginPart({ item, ...props }: PartProps) {
  const { failed, gone, icon, title, note, value, progress, tone, tip, open } = usePlugin(
    item.kind as PluginSlotKey,
  )
  return (
    <Draw
      {...props}
      item={item}
      kind="plugin"
      data={{
        state: failed ? 'failed' : gone ? 'empty' : 'ready',
        title,
        short: title,
        note,
        ...known({ value, progress, tone: tone === 'neutral' ? null : tone }),
      }}
      onPress={open}
      tip={{ title: tip }}
      actions={{ open }}
      parts={{ icon: iconPart(icon) }}
    />
  )
}

const PARTS: Readonly<Record<Exclude<Kind, 'plugin'>, (props: PartProps) => ReactNode>> = {
  'new-session': ActionPart,
  'open-kettu': ActionPart,
  pages: PagesPart,
  remote: SwitchPart,
  island: SwitchPart,
  sound: SwitchPart,
  'prevent-sleep': SwitchPart,
  theme: SwitchPart,
  usage: UsagePart,
  limits: LimitsWidgetPart,
  routines: RoutinesPart,
}

/** Its bars are 40 pixels high where the other widgets' are 50. */
const LOW: ReadonlySet<string> = new Set(['new-session', 'routines'])

export function Widget({ children, ...props }: TrayWidgetProps & { children: ReactNode }) {
  const themed = useThemeComponent('tray.widget')
  const { kind, size } = props.item
  if (!themed) return children
  const Part = Object.hasOwn(PARTS, kind) ? PARTS[kind as keyof typeof PARTS] : PluginPart
  return (
    <ErrorBoundary label="tray.widget" resetKey={themed.by} fallback={() => children}>
      {/* While the widgets are arranged, a press anywhere on one is the grid's. */}
      <div
        className="tray-themed"
        data-size={size}
        data-low={LOW.has(kind) || Part === PluginPart || undefined}
        inert={props.editing}
      >
        <Part {...props} of={themed}>
          {children}
        </Part>
      </div>
    </ErrorBoundary>
  )
}

/** The panel's own colors of a limit, as the levels templates know. */
const LEVEL = { ok: 'ok', warn: 'high', bad: 'full' } as const

const knowsPanel = new WeakMap<ActiveComponent, boolean>()

/** Whether a template says how it looks in the panel; one written before cannot fit the strip. */
function drawsPanel(of: ActiveComponent): boolean {
  let knows = knowsPanel.get(of)
  if (knows === undefined) {
    knows = JSON.stringify(of.template.children).includes('"type":"field","name":"panel"')
    knowsPanel.set(of, knows)
  }
  return knows
}

export function Account({ children, ...props }: AccountProps & { children: ReactNode }) {
  const themed = useThemeComponent('usage.limits')
  const { cell, size, view, now, editing, onClick } = props
  const tip = useTip(`part-${cell.key}`, () => <LimitTip cell={cell} view={view} now={now} />)
  if (!themed || (size === '4x1' && !drawsPanel(themed))) return children
  const top = cell.headline
  const { balance } = cell
  const levels = new Map(
    [...cell.rings, ...(top ? [top] : [])].map((r) => [r.limit, LEVEL[r.level]]),
  )
  const summary = top
    ? size === '4x1'
      ? `${shownPercent(top.percent, view)}%`
      : top.reached && top.limit.resetsAt !== null
        ? t('limits.resets', { time: clockTime(top.limit.resetsAt, now) })
        : percentText(top.percent, view)
    : balance
      ? amountText(balance.amount, balance.currency)
      : '—'
  return (
    <ErrorBoundary label="usage.limits" resetKey={themed.by} fallback={() => children}>
      <div className="tray-themed" data-account={size} inert={editing}>
        <LimitsPart
          place="account"
          panel={size}
          summary={summary}
          name={cell.name}
          agent={cell.agentId}
          plan={cell.plan}
          limits={cell.rings.map(({ limit }) => limit)}
          tightest={top?.limit}
          factsOf={(limit) => ({
            label: compactWindowLabel(limit),
            passed: windowPace(limit, now)?.passed,
            level: levels.get(limit),
          })}
          balances={balance ? [{ label: '', ...balance }] : []}
          mark={(mark = 16) => <Mark agent={cell.agentId} dot={cell.dot} size={mark} />}
          rings={
            size === '4x1' ? (
              <AccountMiniRing cell={cell} view={view} />
            ) : (
              <AccountRings cell={cell} view={view} now={now} />
            )
          }
          onOpen={onClick}
          root={<div {...opensOnPress(onClick)} {...tip} />}
        >
          {children}
        </LimitsPart>
      </div>
    </ErrorBoundary>
  )
}
