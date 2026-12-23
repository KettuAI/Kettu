// All 11 real menu bar panel widgets (across all supported sizes and edge states), the Host Down
// banner, and the built-in 340px Add Widget drawer.

import { useContext } from 'react'
import Alert02Icon from '@hugeicons/core-free-icons/Alert02Icon'
import AlignBoxTopCenterIcon from '@hugeicons/core-free-icons/AlignBoxTopCenterIcon'
import ArrowRight01Icon from '@hugeicons/core-free-icons/ArrowRight01Icon'
import ArrowUpRight01Icon from '@hugeicons/core-free-icons/ArrowUpRight01Icon'
import Coffee01Icon from '@hugeicons/core-free-icons/Coffee01Icon'
import Coins01Icon from '@hugeicons/core-free-icons/Coins01Icon'
import ComputerIcon from '@hugeicons/core-free-icons/ComputerIcon'
import ComputerPhoneSyncIcon from '@hugeicons/core-free-icons/ComputerPhoneSyncIcon'
import DarkModeIcon from '@hugeicons/core-free-icons/DarkModeIcon'
import Moon02Icon from '@hugeicons/core-free-icons/Moon02Icon'
import PencilEdit02Icon from '@hugeicons/core-free-icons/PencilEdit02Icon'
import PieChartIcon from '@hugeicons/core-free-icons/PieChartIcon'
import PlusSignIcon from '@hugeicons/core-free-icons/PlusSignIcon'
import PuzzleIcon from '@hugeicons/core-free-icons/PuzzleIcon'
import StackStarIcon from '@hugeicons/core-free-icons/StackStarIcon'
import Store01Icon from '@hugeicons/core-free-icons/Store01Icon'
import Sun03Icon from '@hugeicons/core-free-icons/Sun03Icon'
import TimeScheduleIcon from '@hugeicons/core-free-icons/TimeScheduleIcon'
import VolumeHighIcon from '@hugeicons/core-free-icons/VolumeHighIcon'
import VolumeOffIcon from '@hugeicons/core-free-icons/VolumeOffIcon'
import type { IconSvgElement } from '@hugeicons/react'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import type { PluginViewTone } from '@shared/plugin-views'
import {
  matchingTrayPreset,
  pluginWidgetMeta,
  TRAY_WIDGET_CATALOG,
  type KettuTrayWidgetKind,
  type TrayPage,
  type TrayPresetId,
  type TraySwitch,
  type TrayWidgetItem,
  type TrayWidgetKind,
  type TrayWidgetSize,
} from '@shared/tray'
import { PlanRings } from '@renderer/components/plan-rings'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { pluginIcon } from '@renderer/features/slots/plugin-icon'
import { windowPace } from '@renderer/features/usage/plan-cards'
import { shownPercent, type LimitLevel, type LimitView } from '@renderer/lib/plan-limit'
import {
  agoText,
  amountText,
  clockTime,
  compactTokens,
  compactWindowLabel,
  hourBucketLabel,
  untilText,
  usdText,
  weekdayLabel,
  windowLabel,
} from './format'
import { t } from './i18n'
import { Mark, TrayColorDot, TrayDot } from './mark'
import {
  buildTrayUsageView,
  islandAction,
  islandTile,
  LIMITS_FADE_MS,
  limitsView,
  remoteAction,
  remoteTile,
  routineMark,
  routinesSummary,
  trayPages,
  trayUsageBounds,
  type LimitCell,
  type TrayUsageBar,
  type TrayUsageRange,
} from './model'
import { ControllerContext, PanelApiContext, useTip } from './context'
import { trayUsageDisplay, usageScopeOf, useTrayStore } from './store'

const cx = (...parts: (string | false | null | undefined)[]): string =>
  parts.filter(Boolean).join(' ')

const PAGE_ICON: Record<TrayPage, IconSvgElement> = {
  usage: PieChartIcon,
  routines: TimeScheduleIcon,
  artifacts: StackStarIcon,
  marketplace: Store01Icon,
}

const WIDGET_ICON: Record<KettuTrayWidgetKind, IconSvgElement> = {
  'new-session': PencilEdit02Icon,
  'open-kettu': ComputerIcon,
  pages: Store01Icon,
  remote: ComputerPhoneSyncIcon,
  island: AlignBoxTopCenterIcon,
  sound: VolumeHighIcon,
  'prevent-sleep': Coffee01Icon,
  theme: DarkModeIcon,
  usage: Coins01Icon,
  limits: PieChartIcon,
  routines: TimeScheduleIcon,
}

function sizeChip(size: TrayWidgetSize): string {
  return size === '4x2-bars' ? t('widgets.sizeBars') : size.replace('x', '×')
}

function percentText(percent: number, view: LimitView): string {
  return t(view === 'left' ? 'limits.left' : 'limits.used', {
    percent: shownPercent(percent, view),
  })
}

const PERCENT_CLASS: Record<LimitLevel, string> = {
  ok: 'tray-limit-pct',
  warn: 'tray-limit-pct--warn',
  bad: 'tray-limit-pct--bad',
}

/* ===== Action Widgets ===== */

function NewSessionWidget({ size, editing }: { size: TrayWidgetSize; editing: boolean }) {
  const api = useContext(PanelApiContext)!
  const onClick = () => {
    if (!editing) api.tray.open({ kind: 'new-session' })
  }
  if (size === '4x1') {
    return (
      <button type="button" onClick={onClick} className="tray-tile tray-click tray-bar-4x1">
        <span className="tray-bar-left">
          <span className="tray-sw-icon">
            <Glyph icon={PencilEdit02Icon} size={15} />
          </span>
          <span className="tray-bar-title">{t('newSession')}</span>
        </span>
        <span className="tray-kbd">⌘N</span>
      </button>
    )
  }
  if (size === '1x1') {
    return (
      <button type="button" onClick={onClick} className="tray-tile tray-click tray-tile-1x1">
        <span className="tray-sw-icon">
          <Glyph icon={PencilEdit02Icon} size={16} />
        </span>
        <span className="tray-mini-label">{t('widgets.newSessionShort')}</span>
      </button>
    )
  }
  return (
    <button type="button" onClick={onClick} className="tray-tile tray-click tray-tile-2x1">
      <span className="tray-sw-icon">
        <Glyph icon={PencilEdit02Icon} size={16} />
      </span>
      <span className="tray-sw-text">
        <span className="tray-sw-title">{t('newSession')}</span>
        <span className="tray-sw-note">
          <span className="tray-mono">⌘N</span>
        </span>
      </span>
    </button>
  )
}

function OpenKettuWidget({ size, editing }: { size: TrayWidgetSize; editing: boolean }) {
  const api = useContext(PanelApiContext)!
  const onClick = () => {
    if (!editing) api.tray.open({ kind: 'app' })
  }
  if (size === '1x1') {
    return (
      <button type="button" onClick={onClick} className="tray-tile tray-click tray-tile-1x1">
        <span className="tray-sw-icon">
          <Glyph icon={ComputerIcon} size={16} />
        </span>
        <span className="tray-mini-label">Kettu</span>
      </button>
    )
  }
  return (
    <button type="button" onClick={onClick} className="tray-tile tray-click tray-tile-2x1">
      <span className="tray-sw-icon">
        <Glyph icon={ComputerIcon} size={16} />
      </span>
      <span className="tray-sw-text">
        <span className="tray-sw-title">{t('openKettu')}</span>
        <span className="tray-sw-note">
          <span className="tray-mono">⌘O</span>
        </span>
      </span>
    </button>
  )
}

function QuickPagesWidget({ editing }: { editing: boolean }) {
  const api = useContext(PanelApiContext)!
  const order = useTrayStore((s) => s.settings!.appearance.sidebarOrder)
  const hidden = useTrayStore((s) => s.settings!.appearance.sidebarHidden)
  const routines = useTrayStore((s) => s.routines)
  const visible = trayPages(order, hidden)
  const pages: TrayPage[] =
    visible.length > 0 ? visible : ['usage', 'routines', 'artifacts', 'marketplace']
  const signal = routineMark(Object.values(routines))

  return (
    <div
      className="tray-tile tray-pages-bar"
      style={{ gridTemplateColumns: `repeat(${pages.length}, minmax(0, 1fr))` }}
      aria-label={t('pages.label')}
    >
      {pages.map((page) => {
        const dotClass =
          page === 'routines' && signal
            ? signal.kind === 'failed'
              ? 'tray-page-dot tray-page-dot--danger'
              : signal.kind === 'unread'
                ? 'tray-page-dot tray-page-dot--accent'
                : 'tray-page-dot'
            : null
        return (
          <button
            key={page}
            type="button"
            className="tray-page-cell"
            onClick={() => {
              if (!editing) api.tray.open({ kind: 'page', page })
            }}
          >
            {dotClass && <span className={dotClass} aria-hidden />}
            <Glyph icon={PAGE_ICON[page]} size={15} />
            <span>{t(`pages.${page}`)}</span>
          </button>
        )
      })}
    </div>
  )
}

/* ===== Shared Switch Surface (unified hover + trailing settings chevron) ===== */

interface SwitchTileView {
  tone: 'off' | 'on' | 'warn' | 'danger' | 'busy'
  icon: IconSvgElement
  title: string
  short: string
  note: string
  noDot?: boolean
  tip?: string | null
  settingRow: TraySwitch
  onActivate(): void
}

function SwitchTile({
  size,
  editing,
  view,
}: {
  size: TrayWidgetSize
  editing: boolean
  view: SwitchTileView
}) {
  const api = useContext(PanelApiContext)!
  const tipHandlers = useTip(`sw-${view.settingRow}`, () => <div>{view.tip}</div>)
  const extraTip = !editing && view.tip ? tipHandlers : {}
  const toneClass =
    view.tone === 'on'
      ? 'is-on'
      : view.tone === 'warn'
        ? 'is-warn'
        : view.tone === 'danger'
          ? 'is-danger'
          : view.tone === 'busy'
            ? 'is-busy'
            : ''

  const handleTileClick = () => {
    if (!editing && view.tone !== 'busy') view.onActivate()
  }

  const iconNode =
    view.tone === 'busy' ? (
      <TurnDots phase="working" className="size-3.5 text-(--tray-accent)" />
    ) : (
      <Glyph icon={view.icon} size={16} />
    )

  if (size === '1x1') {
    return (
      <button
        type="button"
        onClick={handleTileClick}
        className={cx('tray-tile tray-click tray-tile-1x1', toneClass)}
        {...extraTip}
      >
        {!view.noDot && view.tone !== 'busy' && <span className="tray-sw-dot" aria-hidden />}
        <span className="tray-sw-icon">{iconNode}</span>
        <span className="tray-mini-label">{view.short}</span>
      </button>
    )
  }

  return (
    <div
      role="button"
      tabIndex={editing ? -1 : 0}
      onClick={handleTileClick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (!editing && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          handleTileClick()
        }
      }}
      className={cx('tray-tile tray-click tray-tile-2x1', toneClass)}
      {...extraTip}
    >
      <span className="tray-sw-icon">{iconNode}</span>
      <span className="tray-sw-text">
        <span className="tray-sw-title">{view.title}</span>
        <span className="tray-sw-note">
          {!view.noDot && view.tone !== 'busy' && <span className="tray-sw-dot" aria-hidden />}
          <span className="tray-sw-note-txt">{view.note}</span>
        </span>
      </span>
      {!editing && (
        <button
          type="button"
          className="tray-gear"
          aria-label={t('widgets.openSetting', { name: view.title })}
          title={t('widgets.openSetting', { name: view.title })}
          onClick={(e) => {
            e.stopPropagation()
            api.tray.open({ kind: 'setting', row: view.settingRow })
          }}
        >
          <Glyph icon={ArrowRight01Icon} size={13} />
        </button>
      )}
    </div>
  )
}

function RemoteWidget({ size, editing }: { size: TrayWidgetSize; editing: boolean }) {
  const controller = useContext(ControllerContext)!
  const remote = useTrayStore((s) => s.remote)
  const enabled = useTrayStore((s) => s.settings!.remote.enabled)
  const cloudOff = useTrayStore((s) => !s.settings!.cloud.enabled)
  const retrying = useTrayStore((s) => s.remoteRetrying)
  const tile = retrying ? ({ kind: 'starting' } as const) : remoteTile(remote, enabled, cloudOff)
  const action = remoteAction(tile)

  let tone: SwitchTileView['tone'] = 'off'
  let note = t('remote.off')
  let short = t('widgets.remoteShort')
  let tip = t('remote.hint.off')

  switch (tile.kind) {
    case 'starting':
      tone = 'busy'
      note = t('remote.starting')
      tip = t('remote.hint.starting')
      break
    case 'connecting':
      tone = 'busy'
      note = t('remote.connecting')
      tip = t('remote.hint.connecting')
      break
    case 'on':
      tone = 'on'
      note =
        tile.online > 0
          ? t('remote.online', { count: tile.online })
          : tile.devices > 0
            ? t('remote.devices', { count: tile.devices })
            : t('remote.noDevices')
      tip =
        tile.online > 0
          ? t('remote.hint.online', { count: tile.online })
          : tile.devices > 0
            ? t('remote.hint.noneOnline')
            : t('remote.hint.noDevices')
      break
    case 'relay-failed':
      tone = 'warn'
      note = t('remote.relayFailed')
      tip = t('remote.hint.relayFailed')
      break
    case 'conflict':
      tone = 'warn'
      note = t('remote.conflict')
      tip = t('remote.hint.conflict')
      break
    case 'failed':
      tone = 'danger'
      note = t('remote.failed')
      short = t('widgets.retryShort')
      tip = t('remote.hint.failed')
      break
  }

  return (
    <SwitchTile
      size={size}
      editing={editing}
      view={{
        tone,
        icon: ComputerPhoneSyncIcon,
        title: t('remote.title'),
        short,
        note,
        tip,
        settingRow: 'remote',
        onActivate: () => {
          if (action) controller.toggle('remote', action)
        },
      }}
    />
  )
}

function IslandWidget({ size, editing }: { size: TrayWidgetSize; editing: boolean }) {
  const controller = useContext(ControllerContext)!
  const island = useTrayStore((s) => s.island)
  const enabled = useTrayStore((s) => s.settings!.notifications.island)
  const tile = islandTile(island, enabled)
  const action = islandAction(tile)

  const tone: SwitchTileView['tone'] =
    tile.kind === 'on' ? 'on' : tile.kind === 'failed' ? 'danger' : 'off'
  const note =
    tile.kind === 'on'
      ? t('island.on')
      : tile.kind === 'failed'
        ? t('island.failed')
        : t('island.off')
  const tip = tile.kind === 'failed' ? t(`island.hint.${tile.reason}`) : null

  return (
    <SwitchTile
      size={size}
      editing={editing}
      view={{
        tone,
        icon: AlignBoxTopCenterIcon,
        title: t('island.title'),
        short: tile.kind === 'failed' ? t('widgets.retryShort') : t('widgets.islandShort'),
        note,
        tip,
        settingRow: 'island',
        onActivate: () => controller.toggle('island', action),
      }}
    />
  )
}

function SoundWidget({ size, editing }: { size: TrayWidgetSize; editing: boolean }) {
  const controller = useContext(ControllerContext)!
  const enabled = useTrayStore((s) => s.settings!.notifications.sound)

  return (
    <SwitchTile
      size={size}
      editing={editing}
      view={{
        tone: enabled ? 'on' : 'off',
        icon: enabled ? VolumeHighIcon : VolumeOffIcon,
        title: t('sound.title'),
        short: t('sound.short'),
        note: enabled ? t('sound.on') : t('sound.muted'),
        settingRow: 'sound',
        onActivate: () => controller.toggle('sound', enabled ? 'off' : 'on'),
      }}
    />
  )
}

function PreventSleepWidget({ size, editing }: { size: TrayWidgetSize; editing: boolean }) {
  const controller = useContext(ControllerContext)!
  const mode = useTrayStore((s) => s.settings!.remote.preventSleep)

  return (
    <SwitchTile
      size={size}
      editing={editing}
      view={{
        tone: mode === 'off' ? 'off' : 'on',
        icon: Coffee01Icon,
        title: t('awake.title'),
        short: t(`awake.short.${mode}`),
        note: t(`awake.mode.${mode}`),
        settingRow: 'prevent-sleep',
        onActivate: () => controller.toggle('prevent-sleep', 'cycle'),
      }}
    />
  )
}

function ThemeWidget({ size, editing }: { size: TrayWidgetSize; editing: boolean }) {
  const controller = useContext(ControllerContext)!
  const mode = useTrayStore((s) => s.settings!.appearance.theme)
  const icon = mode === 'dark' ? Moon02Icon : mode === 'light' ? Sun03Icon : DarkModeIcon

  return (
    <SwitchTile
      size={size}
      editing={editing}
      view={{
        tone: 'off',
        noDot: true,
        icon,
        title: t('theme.title'),
        short: t(`theme.short.${mode}`),
        note: t(`theme.mode.${mode}`),
        settingRow: 'theme',
        onActivate: () => controller.toggle('theme', 'cycle'),
      }}
    />
  )
}

/* ===== Usage Widget (4x2 / 2x2 / 4x1 + loading / unpriced / empty edge states) ===== */

function MiniBars({
  bars,
  mode,
  range,
  editing,
  tokenUnit,
  unit,
}: {
  bars: readonly TrayUsageBar[]
  mode: 'normal' | 'compact' | 'wide'
  range: TrayUsageRange
  editing: boolean
  tokenUnit: 'locale' | 'kmb'
  unit: 'cost' | 'tokens'
}) {
  const max = Math.max(...bars.map((b) => b.value), 0.0001)
  const maxH = mode === 'compact' ? 20 : mode === 'wide' ? 22 : 28
  const cls =
    mode === 'compact'
      ? 'tray-bars tray-bars--compact'
      : mode === 'wide'
        ? 'tray-bars tray-bars--wide'
        : 'tray-bars'

  return (
    <div className={cls}>
      {bars.map((bar) => (
        <MiniBarCol
          key={bar.key}
          bar={bar}
          height={Math.max(3, Math.round((bar.value / max) * maxH))}
          compact={mode === 'compact'}
          range={range}
          editing={editing}
          tokenUnit={tokenUnit}
          unit={unit}
        />
      ))}
    </div>
  )
}

function MiniBarCol({
  bar,
  height,
  compact,
  range,
  editing,
  tokenUnit,
  unit,
}: {
  bar: TrayUsageBar
  height: number
  compact: boolean
  range: TrayUsageRange
  editing: boolean
  tokenUnit: 'locale' | 'kmb'
  unit: 'cost' | 'tokens'
}) {
  const tipHandlers = useTip(
    `bar-${range}-${bar.key}`,
    () => {
      const label = range === 'today' ? hourBucketLabel(bar.from) : weekdayLabel(bar.from)
      const val = unit === 'cost' ? usdText(bar.cost ?? 0) : compactTokens(bar.tokens, tokenUnit)
      const extra =
        unit === 'cost'
          ? compactTokens(bar.tokens, tokenUnit)
          : bar.cost !== null
            ? usdText(bar.cost)
            : bar.tokens > 0
              ? t('usage.noPrice')
              : ''
      return (
        <div className="tray-tip-row">
          <span className="tray-tip-label">{label}</span>
          <span className="tray-tip-val tabular">{val}</span>
          {extra && <span className="tray-tip-time tabular">{extra}</span>}
        </div>
      )
    },
    true,
  )
  return (
    <div className="tray-bar-col" {...(editing ? {} : tipHandlers)}>
      <div
        className={cx('tray-bar', compact && 'tray-bar--sm', bar.peak && 'is-peak')}
        style={{ height }}
      />
    </div>
  )
}

function UsageWidget({
  size,
  editing,
  range,
  onRange,
  now,
}: {
  size: TrayWidgetSize
  editing: boolean
  range: TrayUsageRange
  onRange(next: TrayUsageRange): void
  now: number
}) {
  const api = useContext(PanelApiContext)!
  const controller = useContext(ControllerContext)!
  const agents = useTrayStore((s) => s.agents)
  const scope = useTrayStore((s) => usageScopeOf(s.settings))
  const todaySlice = useTrayStore((s) => s.usageToday)
  const weekSlice = useTrayStore((s) => s.usageWeek)
  const usageStatus = useTrayStore((s) => s.usageStatus)
  const tokenUnit = useTrayStore((s) => s.settings!.usage.tokenUnit)
  const addedAgents = useTrayStore((s) => s.settings?.addedAgents)

  const openUsage = () => {
    if (!editing) api.tray.open({ kind: 'page', page: 'usage' })
  }

  const scanning = Boolean(usageStatus?.scanning)
  const todayStart = trayUsageBounds(now).todayStart
  const todayInfo = trayUsageDisplay(todaySlice, scope, todayStart)
  const weekInfo = trayUsageDisplay(weekSlice, scope, todayStart)
  const todayView = buildTrayUsageView(
    'today',
    weekInfo.summary,
    todayInfo.summary,
    agents,
    todayInfo.todayStart ?? todayStart,
    addedAgents,
  )
  const weekView = buildTrayUsageView(
    '7d',
    weekInfo.summary,
    todayInfo.summary,
    agents,
    weekInfo.todayStart ?? todayStart,
    addedAgents,
  )
  const active = size === '4x2' && range === '7d' ? weekView : todayView
  const activeInfo = size === '4x2' && range === '7d' ? weekInfo : todayInfo
  const activeError = activeInfo.error !== null && activeInfo.summary === null
  const todayError = todayInfo.error !== null && todayInfo.summary === null
  const showingLoading = (activeInfo.loading || scanning) && active.empty && !activeError

  // 2x2 compact Bento tile (108px high, aligns flush with two 50px switch rows)
  if (size === '2x2') {
    const primary = showingLoading
      ? '—'
      : todayError
        ? '—'
        : todayView.empty
          ? '$0.00'
          : todayView.unit === 'tokens'
            ? compactTokens(todayView.tokens, tokenUnit)
            : usdText(todayView.cost ?? 0)
    return (
      <button
        type="button"
        onClick={() => {
          if (todayError && !editing) controller.refreshUsage()
          else openUsage()
        }}
        className="tray-tile tray-click tray-usage-2x2"
      >
        <div>
          <div className="tray-usage-2x2-head">
            <span>{t('usage.title')}</span>
            {showingLoading ? (
              <TurnDots phase="working" className="size-2.5" />
            ) : (
              <Glyph icon={ArrowUpRight01Icon} size={12} />
            )}
          </div>
          <div className="tray-usage-2x2-val tabular">{primary}</div>
          <div className="tray-usage-2x2-sub tabular">
            {todayError ? (
              <span>{t('usage.loadError')}</span>
            ) : todayView.empty ? (
              <span>{t('usage.today')}</span>
            ) : (
              <>
                <span>{compactTokens(todayView.tokens, tokenUnit)}</span>
                {todayView.cachePct !== null && (
                  <>
                    <span>·</span>
                    <span className="tray-save-txt">{todayView.cachePct}%</span>
                  </>
                )}
              </>
            )}
          </div>
        </div>
        <MiniBars
          bars={weekView.bars}
          mode="wide"
          range="7d"
          editing={editing}
          tokenUnit={tokenUnit}
          unit={weekView.unit}
        />
      </button>
    )
  }

  // 4x1 compact strip (50px high)
  if (size === '4x1') {
    if (showingLoading) {
      return (
        <div className="tray-tile tray-usage-4x1">
          <div className="tray-bar-left">
            <TurnDots phase="working" className="size-3" />
            <span className="tray-bar-title">{t('usage.scanning')}</span>
          </div>
          <div className="tray-skel" style={{ width: 64, height: 18 }} />
        </div>
      )
    }
    if (todayError) {
      return (
        <button
          type="button"
          onClick={() => !editing && controller.refreshUsage()}
          className="tray-tile tray-click tray-usage-4x1"
        >
          <div>
            <div className="tray-empty-title">{t('usage.loadError')}</div>
            <div className="tray-empty-sub">{t('usage.retry')}</div>
          </div>
          <Glyph icon={ArrowUpRight01Icon} size={13} />
        </button>
      )
    }
    if (todayView.empty) {
      return (
        <button type="button" onClick={openUsage} className="tray-tile tray-click tray-usage-4x1">
          <div>
            <div className="tray-empty-title">{t('usage.emptyTitle')}</div>
            <div className="tray-empty-sub">{t('usage.today')}</div>
          </div>
          <Glyph icon={ArrowUpRight01Icon} size={13} />
        </button>
      )
    }
    const tokensUnit = todayView.unit === 'tokens'
    return (
      <button type="button" onClick={openUsage} className="tray-tile tray-click tray-usage-4x1">
        <div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
            <span className="tray-usage-4x1-val tabular">
              {tokensUnit
                ? compactTokens(todayView.tokens, tokenUnit)
                : usdText(todayView.cost ?? 0)}
            </span>
            <span style={{ fontSize: 11, color: 'var(--tray-ink-3)' }}>
              {tokensUnit ? t('usage.tokensToday') : t('usage.today')}
            </span>
            {!tokensUnit && todayView.cacheSaved >= 0.01 && (
              <span className="tray-save-txt tabular" style={{ fontSize: 10.5 }}>
                -{usdText(todayView.cacheSaved)}
              </span>
            )}
          </div>
          <div style={{ fontSize: 11, color: 'var(--tray-ink-3)' }} className="tabular">
            {tokensUnit
              ? todayView.unpricedOnly
                ? t('usage.unpricedHint')
                : t('usage.partlyUnpriced')
              : `${compactTokens(todayView.tokens, tokenUnit)} · ${t('usage.turns', {
                  count: todayView.turns || todayView.requests,
                })}`}
          </div>
        </div>
        <MiniBars
          bars={weekView.bars}
          mode="compact"
          range="7d"
          editing={editing}
          tokenUnit={tokenUnit}
          unit={weekView.unit}
        />
      </button>
    )
  }

  // 4x2 full card
  if (showingLoading) {
    return (
      <section className="tray-tile tray-card">
        <div className="tray-card-head">
          <span className="tray-card-head-left">
            <span className="tray-card-title">{t('usage.title')}</span>
            <TurnDots phase="working" className="size-2.5" />
            <span className="tray-card-age">{t('usage.scanning')}</span>
          </span>
          <button
            type="button"
            className="tray-card-link"
            onClick={openUsage}
            aria-label={t('pages.usage')}
          >
            <Glyph icon={ArrowUpRight01Icon} size={12} />
          </button>
        </div>
        <div className="tray-usage-hero">
          <div>
            <div className="tray-skel" style={{ width: 74, height: 22 }} />
            <div className="tray-skel" style={{ width: 116, height: 11, marginTop: 7 }} />
          </div>
          <div className="tray-bars">
            {[12, 20, 15, 26, 18, 22, 14].map((h, i) => (
              <div key={i} className="tray-skel" style={{ width: 5.5, height: h }} />
            ))}
          </div>
        </div>
        <div className="tray-skel" style={{ width: '100%', height: 3, marginTop: 11 }} />
      </section>
    )
  }

  if (activeError) {
    return (
      <section className="tray-tile tray-card">
        <div className="tray-card-head" style={{ marginBottom: 6 }}>
          <span className="tray-card-title">{t('usage.title')}</span>
          <div className="tray-tabs">
            <button
              type="button"
              className={range === 'today' ? 'is-active' : undefined}
              onClick={() => !editing && onRange('today')}
            >
              {t('usage.today')}
            </button>
            <button
              type="button"
              className={range === '7d' ? 'is-active' : undefined}
              onClick={() => !editing && onRange('7d')}
            >
              {t('usage.week')}
            </button>
          </div>
        </div>
        <div className="tray-empty">
          <div>
            <div className="tray-empty-title">{t('usage.loadError')}</div>
            <div className="tray-empty-sub">{t('usage.loadErrorSub')}</div>
          </div>
          <button
            type="button"
            className="tray-empty-btn"
            onClick={() => controller.refreshUsage()}
          >
            {t('usage.retry')}
          </button>
        </div>
      </section>
    )
  }

  if (active.empty) {
    return (
      <section className="tray-tile tray-card">
        <div className="tray-card-head" style={{ marginBottom: 6 }}>
          <span className="tray-card-title">{t('usage.title')}</span>
          <div className="tray-tabs">
            <button
              type="button"
              className={range === 'today' ? 'is-active' : undefined}
              onClick={() => !editing && onRange('today')}
            >
              {t('usage.today')}
            </button>
            <button
              type="button"
              className={range === '7d' ? 'is-active' : undefined}
              onClick={() => !editing && onRange('7d')}
            >
              {t('usage.week')}
            </button>
          </div>
        </div>
        <div className="tray-empty">
          <div>
            <div className="tray-empty-title">
              {range === 'today' ? t('usage.emptyTitle') : t('usage.emptyWeekTitle')}
            </div>
            <div className="tray-empty-sub">{t('usage.emptySub')}</div>
          </div>
          <button type="button" className="tray-empty-btn" onClick={openUsage}>
            {t('usage.open')}
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="tray-tile tray-card">
      <div className="tray-card-head">
        <span className="tray-card-head-left">
          <span className="tray-card-title">{t('usage.title')}</span>
          {scanning && <TurnDots phase="working" className="size-2.5" />}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div className="tray-tabs">
            <button
              type="button"
              className={range === 'today' ? 'is-active' : undefined}
              onClick={(e) => {
                e.stopPropagation()
                if (!editing) onRange('today')
              }}
            >
              {t('usage.today')}
            </button>
            <button
              type="button"
              className={range === '7d' ? 'is-active' : undefined}
              onClick={(e) => {
                e.stopPropagation()
                if (!editing) onRange('7d')
              }}
            >
              {t('usage.week')}
            </button>
          </div>
          <button
            type="button"
            className="tray-card-link"
            onClick={openUsage}
            aria-label={t('pages.usage')}
          >
            <Glyph icon={ArrowUpRight01Icon} size={12} />
          </button>
        </div>
      </div>

      <div className="tray-usage-hero">
        <div>
          <div className="tray-usage-big tabular">
            {active.unit === 'tokens'
              ? compactTokens(active.tokens, tokenUnit)
              : usdText(active.cost ?? 0)}
          </div>
          <div className="tray-usage-sub tabular">
            <span>
              {active.unit === 'cost'
                ? compactTokens(active.tokens, tokenUnit)
                : active.unpricedOnly
                  ? t('usage.unpricedHint')
                  : t('usage.partlyUnpriced')}
            </span>
            {active.cachePct !== null && (
              <>
                <span>·</span>
                <span className="tray-save-txt">
                  {t('usage.cachePct', { percent: active.cachePct })}
                </span>
              </>
            )}
          </div>
        </div>
        <MiniBars
          bars={active.bars}
          mode="normal"
          range={range}
          editing={editing}
          tokenUnit={tokenUnit}
          unit={active.unit}
        />
      </div>

      {activeInfo.error && activeInfo.summary && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            marginTop: 6,
            fontSize: 10.5,
            color: 'var(--tray-ink-3)',
          }}
        >
          <span>{t('usage.staleData', { time: clockTime(activeInfo.readAt ?? now, now) })}</span>
          <button
            type="button"
            className="tray-card-link"
            onClick={() => controller.refreshUsage()}
          >
            {t('usage.retry')}
          </button>
        </div>
      )}

      {active.agents.length > 0 && (
        <>
          <div className="tray-seg-bar">
            {active.agents.map((row) => (
              <span
                key={row.agentId}
                className="tray-seg-slice"
                style={{ flexGrow: row.share, background: row.color }}
              />
            ))}
          </div>
          <div className="tray-agent-rows">
            {active.agents.map((row) => (
              <button
                key={row.agentId}
                type="button"
                className="tray-agent-row"
                onClick={openUsage}
              >
                <span className="tray-agent-left">
                  <Mark agent={row.agentId} dot={row.dot} size={12} />
                  <span className="tray-agent-name">{row.name}</span>
                </span>
                <span className="tray-agent-right tabular">
                  <span className="tray-agent-tokens">{compactTokens(row.tokens, tokenUnit)}</span>
                  <span className="tray-agent-cost">
                    {row.cost !== null ? usdText(row.cost) : t('usage.noPrice')}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  )
}

/* ===== Plan Limits Widget (4x2 rings / 4x2-bars / 4x1 strip + edge states) ===== */

function LimitTip({ cell, view, now }: { cell: LimitCell; view: LimitView; now: number }) {
  return (
    <>
      <div className="tray-tip-head">
        {cell.dot && <TrayColorDot dot={cell.dot} size={6} />}
        <strong>{cell.name}</strong>
        {cell.plan && <span>{cell.plan}</span>}
      </div>
      {cell.rings.map((ring) => {
        const at = ring.limit.resetsAt
        return (
          <div key={ring.limit.window} className="tray-tip-row">
            <span className="tray-tip-label">{windowLabel(ring.limit)}</span>
            <span className="tray-tip-val tabular">
              {ring.reached ? t('limits.usedUp') : percentText(ring.percent, view)}
            </span>
            <span className="tray-tip-time tabular">
              {/* 重置时刻已过时不再展示倒计时，避免误显示 "in 1m" */}
              {at === null || at <= now
                ? null
                : ring.reached
                  ? t('limits.resetsAt', { time: clockTime(at, now) })
                  : untilText(at, now)}
            </span>
          </div>
        )
      })}
      {cell.balance && (
        <div className="tray-tip-row">
          <span className="tray-tip-val tabular">
            {amountText(cell.balance.amount, cell.balance.currency)}
          </span>
        </div>
      )}
      <div className="tray-tip-foot">{t('limits.openUsage')}</div>
    </>
  )
}

function AccountRings({ cell, view, now }: { cell: LimitCell; view: LimitView; now: number }) {
  if (cell.rings.length === 0) {
    return (
      <span className="tray-ring-halo">
        <Mark agent={cell.agentId} dot={null} size={12} />
        {cell.dot && <TrayDot dot={cell.dot} size={28} />}
      </span>
    )
  }
  const many = cell.rings.length > 2
  return (
    <span className="tray-ring-wrap">
      <PlanRings
        size={28}
        stroke={cell.rings.length > 3 ? 1.7 : many ? 1.9 : 2.1}
        gap={cell.rings.length > 3 ? 0.9 : 1.3}
        rings={[...cell.rings].reverse().map((ring) => ({
          id: ring.limit.window,
          percent: shownPercent(ring.percent, view),
          level: ring.level,
          passed: view === 'used' ? windowPace(ring.limit, now)?.passed : null,
        }))}
      />
      <span className="tray-ring-center">
        <Mark agent={cell.agentId} dot={null} size={many ? 10 : 11} />
      </span>
      {cell.dot && <TrayDot dot={cell.dot} size={28} />}
    </span>
  )
}

function AccountCell({
  cell,
  view,
  now,
  editing,
  onClick,
}: {
  cell: LimitCell
  view: LimitView
  now: number
  editing: boolean
  onClick(): void
}) {
  const tip = useTip(cell.key, () => <LimitTip cell={cell} view={view} now={now} />)
  const top = cell.headline
  return (
    <button type="button" onClick={onClick} className="tray-limit-cell" {...(editing ? {} : tip)}>
      <AccountRings cell={cell} view={view} now={now} />
      <span className="tray-limit-meta">
        <span className="tray-limit-name">{cell.name}</span>
        {!top ? (
          <span className="tray-limit-stat">
            <span className="tray-limit-pct tabular">
              {cell.balance ? amountText(cell.balance.amount, cell.balance.currency) : '—'}
            </span>
          </span>
        ) : top.reached && top.limit.resetsAt !== null ? (
          <span className="tray-limit-stat">
            <span className="tray-limit-pct--bad">
              {t('limits.resets', { time: clockTime(top.limit.resetsAt, now) })}
            </span>
          </span>
        ) : (
          <span className="tray-limit-stat">
            <span className={cx('tabular', PERCENT_CLASS[top.level])}>
              {percentText(top.percent, view)}
            </span>
            <span className="tray-limit-win">{compactWindowLabel(top.limit)}</span>
          </span>
        )}
      </span>
    </button>
  )
}

function AccountBarRow({
  cell,
  view,
  now,
  editing,
  onClick,
}: {
  cell: LimitCell
  view: LimitView
  now: number
  editing: boolean
  onClick(): void
}) {
  const tip = useTip(`bar-${cell.key}`, () => <LimitTip cell={cell} view={view} now={now} />)
  const top = cell.headline
  const pct = top ? Math.min(100, Math.max(0, shownPercent(top.percent, view))) : 0
  const fillCls =
    top?.level === 'bad'
      ? 'tray-limit-fill tray-limit-fill--bad'
      : top?.level === 'warn'
        ? 'tray-limit-fill tray-limit-fill--warn'
        : 'tray-limit-fill'

  return (
    <button
      type="button"
      onClick={onClick}
      className="tray-limit-bar-item"
      {...(editing ? {} : tip)}
    >
      <div className="tray-limit-bar-top">
        <span className="tray-limit-bar-left">
          <Mark agent={cell.agentId} dot={cell.dot} size={11} />
          <span className="tray-limit-bar-name">{cell.name}</span>
        </span>
        <span className="tray-limit-bar-right tabular">
          {!top ? (
            <span className="tray-limit-pct">
              {cell.balance ? amountText(cell.balance.amount, cell.balance.currency) : '—'}
            </span>
          ) : top.reached && top.limit.resetsAt !== null ? (
            <span className="tray-limit-pct--bad">
              {t('limits.resets', { time: clockTime(top.limit.resetsAt, now) })}
            </span>
          ) : (
            <>
              <span className="tray-limit-win">{compactWindowLabel(top.limit)}</span>
              <span className={cx('tray-mono', PERCENT_CLASS[top.level])}>
                {percentText(top.percent, view)}
              </span>
            </>
          )}
        </span>
      </div>
      <div className="tray-limit-track">
        <div className={fillCls} style={{ width: `${pct}%` }} />
      </div>
    </button>
  )
}

function AccountMiniCol({
  cell,
  view,
  now,
  editing,
  onClick,
}: {
  cell: LimitCell
  view: LimitView
  now: number
  editing: boolean
  onClick(): void
}) {
  const tip = useTip(`mini-${cell.key}`, () => <LimitTip cell={cell} view={view} now={now} />)
  const top = cell.headline
  const ring = top ? [top] : cell.rings.slice(0, 1)
  return (
    <button type="button" onClick={onClick} className="tray-limit-mini" {...(editing ? {} : tip)}>
      <span className="tray-ring-wrap">
        {ring.length > 0 ? (
          <PlanRings
            size={22}
            stroke={2.2}
            gap={1}
            rings={ring.map((r) => ({
              id: r.limit.window,
              percent: shownPercent(r.percent, view),
              level: r.level,
            }))}
          />
        ) : (
          <span className="tray-ring-halo" style={{ width: 22, height: 22 }} />
        )}
        <span className="tray-ring-center">
          <Mark agent={cell.agentId} dot={null} size={9} />
        </span>
        {cell.dot && <TrayDot dot={cell.dot} size={22} />}
      </span>
      <span
        className={cx(
          'tray-limit-mini-pct tabular',
          top?.level === 'bad' && 'tray-limit-mini-pct--bad',
        )}
      >
        {top
          ? `${shownPercent(top.percent, view)}%`
          : cell.balance
            ? amountText(cell.balance.amount, cell.balance.currency)
            : '—'}
      </span>
    </button>
  )
}

function PlanLimitsWidget({
  size,
  editing,
  now,
}: {
  size: TrayWidgetSize
  editing: boolean
  now: number
}) {
  const api = useContext(PanelApiContext)!
  const agents = useTrayStore((s) => s.agents)
  const others = useTrayStore((s) => s.hostAgents)
  const limitView = useTrayStore((s) => s.settings!.usage.limits)
  const addedAgents = useTrayStore((s) => s.settings?.addedAgents)
  const limits = limitsView(agents, others, now, addedAgents)
  const stale = limits.readAt !== null && now - limits.readAt >= LIMITS_FADE_MS

  const openUsage = () => {
    if (!editing) api.tray.open({ kind: 'page', page: 'usage' })
  }

  if (limits.cells.length === 0) {
    if (size === '4x1') {
      return (
        <button type="button" onClick={openUsage} className="tray-tile tray-click tray-bar-4x1">
          <span className="tray-bar-left">
            <span className="tray-sw-icon">
              <Glyph icon={PieChartIcon} size={15} />
            </span>
            <span className="tray-bar-title">{t('limits.emptyTitle')}</span>
          </span>
          <Glyph icon={ArrowUpRight01Icon} size={12} />
        </button>
      )
    }
    return (
      <section className="tray-tile tray-card">
        <div className="tray-card-head" style={{ marginBottom: 4 }}>
          <span className="tray-card-title">{t('limits.title')}</span>
        </div>
        <div className="tray-empty">
          <div>
            <div className="tray-empty-title">{t('limits.emptyTitle')}</div>
            <div className="tray-empty-sub">{t('limits.emptySub')}</div>
          </div>
          <button type="button" className="tray-empty-btn" onClick={openUsage}>
            {t('limits.seeUsage')}
          </button>
        </div>
      </section>
    )
  }

  if (size === '4x1') {
    const shown = limits.cells.slice(0, 4)
    return (
      <div
        className="tray-tile tray-limits-strip"
        style={{ gridTemplateColumns: `repeat(${shown.length}, minmax(0, 1fr))` }}
      >
        {shown.map((cell) => (
          <AccountMiniCol
            key={cell.key}
            cell={cell}
            view={limitView}
            now={now}
            editing={editing}
            onClick={openUsage}
          />
        ))}
      </div>
    )
  }

  return (
    <section className="tray-tile tray-card">
      <div className="tray-card-head">
        <span className="tray-card-head-left">
          <span className="tray-card-title">{t('limits.title')}</span>
          {stale && limits.readAt !== null && (
            <span className="tray-card-age">
              {t('limits.updated', { ago: agoText(limits.readAt, now) })}
            </span>
          )}
        </span>
        <button
          type="button"
          className="tray-card-link"
          onClick={openUsage}
          aria-label={t('limits.seeUsage')}
        >
          <Glyph icon={ArrowUpRight01Icon} size={12} />
        </button>
      </div>

      {size === '4x2-bars' ? (
        <div className={cx('tray-limits-bars', stale && 'is-stale')}>
          {limits.cells.map((cell) => (
            <AccountBarRow
              key={cell.key}
              cell={cell}
              view={limitView}
              now={now}
              editing={editing}
              onClick={openUsage}
            />
          ))}
        </div>
      ) : (
        <div className={cx('tray-limits-grid', stale && 'is-stale')}>
          {limits.cells.map((cell) => (
            <AccountCell
              key={cell.key}
              cell={cell}
              view={limitView}
              now={now}
              editing={editing}
              onClick={openUsage}
            />
          ))}
          {limits.more > 0 && (
            <button type="button" onClick={openUsage} className="tray-limit-cell">
              <span className="tray-more-ring tabular">+{limits.more}</span>
              <span className="tray-limit-meta">
                <span className="tray-limit-name">{t('limits.more', { count: limits.more })}</span>
                <span
                  className="tray-limit-stat"
                  style={{ color: 'var(--tray-accent)', fontWeight: 560 }}
                >
                  <span>{t('limits.seeUsage')}</span>
                </span>
              </span>
            </button>
          )}
        </div>
      )}
    </section>
  )
}

/* ===== Routines Widget (4x1 / 2x1, 4 real states) ===== */

function RoutinesWidget({
  size,
  editing,
  now,
}: {
  size: TrayWidgetSize
  editing: boolean
  now: number
}) {
  const api = useContext(PanelApiContext)!
  const routines = useTrayStore((s) => s.routines)
  const summary = routinesSummary(Object.values(routines))
  const openRoutines = () => {
    if (!editing) api.tray.open({ kind: 'page', page: 'routines' })
  }

  const nextText =
    summary.nextRunAt !== null
      ? t('routines.next', { time: clockTime(summary.nextRunAt, now) })
      : null

  const pill =
    summary.kind === 'waiting'
      ? { cls: 'tray-pill tray-pill--fox', text: t('routines.waiting', { count: summary.count }) }
      : summary.kind === 'running'
        ? { cls: 'tray-pill tray-pill--accent', text: t('routines.running') }
        : summary.kind === 'failed'
          ? {
              cls: 'tray-pill tray-pill--danger',
              text: t('routines.failed', { count: summary.count }),
            }
          : {
              cls: 'tray-pill tray-pill--muted',
              text: t('routines.active', { count: summary.activeCount }),
            }

  const iconNode =
    summary.kind === 'running' ? (
      <TurnDots phase="working" className="size-3.5" />
    ) : (
      <Glyph icon={TimeScheduleIcon} size={size === '4x1' ? 15 : 16} />
    )

  const sub =
    summary.kind === 'running'
      ? summary.name
      : summary.kind === 'failed' && summary.name
        ? summary.name
        : (nextText ?? t('routines.noneScheduled'))

  if (size === '4x1') {
    return (
      <button
        type="button"
        onClick={openRoutines}
        className={cx(
          'tray-tile tray-click tray-bar-4x1',
          summary.kind === 'failed' && 'is-danger',
        )}
      >
        <span className="tray-bar-left">
          <span className="tray-sw-icon">{iconNode}</span>
          <span className="tray-bar-title">{t('pages.routines')}</span>
          <span className="tray-bar-sub">{sub}</span>
        </span>
        <span className={pill.cls}>{pill.text}</span>
      </button>
    )
  }

  return (
    <button
      type="button"
      onClick={openRoutines}
      className={cx('tray-tile tray-click tray-tile-2x1', summary.kind === 'failed' && 'is-danger')}
    >
      <span className="tray-sw-icon">{iconNode}</span>
      <span className="tray-sw-text">
        <span className="tray-sw-title">{t('pages.routines')}</span>
        <span className="tray-sw-note">
          <span
            style={{
              color:
                summary.kind === 'waiting'
                  ? 'var(--tray-fox)'
                  : summary.kind === 'failed'
                    ? 'var(--tray-danger)'
                    : summary.kind === 'running'
                      ? 'var(--tray-accent)'
                      : undefined,
              fontWeight: summary.kind === 'idle' ? undefined : 600,
            }}
          >
            {pill.text}
          </span>
          {summary.kind !== 'running' && nextText && (
            <span className="tray-sw-note-txt">· {nextText}</span>
          )}
        </span>
      </span>
    </button>
  )
}

/* ===== Dispatcher ===== */

export function TrayWidgetView({
  item,
  editing,
  usageRange,
  onUsageRange,
  now,
}: {
  item: TrayWidgetItem
  editing: boolean
  usageRange: TrayUsageRange
  onUsageRange(next: TrayUsageRange): void
  now: number
}) {
  switch (item.kind) {
    case 'new-session':
      return <NewSessionWidget size={item.size} editing={editing} />
    case 'open-kettu':
      return <OpenKettuWidget size={item.size} editing={editing} />
    case 'pages':
      return <QuickPagesWidget editing={editing} />
    case 'remote':
      return <RemoteWidget size={item.size} editing={editing} />
    case 'island':
      return <IslandWidget size={item.size} editing={editing} />
    case 'sound':
      return <SoundWidget size={item.size} editing={editing} />
    case 'prevent-sleep':
      return <PreventSleepWidget size={item.size} editing={editing} />
    case 'theme':
      return <ThemeWidget size={item.size} editing={editing} />
    case 'usage':
      return (
        <UsageWidget
          size={item.size}
          editing={editing}
          range={usageRange}
          onRange={onUsageRange}
          now={now}
        />
      )
    case 'limits':
      return <PlanLimitsWidget size={item.size} editing={editing} now={now} />
    case 'routines':
      return <RoutinesWidget size={item.size} editing={editing} now={now} />
    default:
      return <PluginWidget kind={item.kind} size={item.size} editing={editing} />
  }
}

/* ===== A Plugin's Tile ===== */

const TILE_TONE: Partial<Record<PluginViewTone, string>> = {
  info: 'var(--tray-accent)',
  success: 'var(--tray-accent)',
  warning: 'var(--tray-warn-ink)',
  danger: 'var(--tray-danger)',
}

/**
 * What a plugin's script says on its tile. One that says nothing keeps its name, one that failed
 * says so, and one whose plugin is off or gone waits for it, or to be taken off the panel.
 */
function PluginWidget({
  kind,
  size,
  editing,
}: {
  kind: PluginSlotKey
  size: TrayWidgetSize
  editing: boolean
}) {
  const api = useContext(PanelApiContext)!
  const entry = useTrayStore((s) => s.tiles.find((tile) => tile.key === kind))
  const shows = entry?.shows ?? null
  const item = shows?.ok ? shows.items[0] : undefined
  const failed = shows?.ok === false
  const title = item?.text ?? entry?.title ?? t('widgets.plugin')
  const note = failed
    ? t('widgets.pluginFailed')
    : entry
      ? (item?.detail ?? (item ? entry.title : entry.plugin))
      : t('widgets.pluginGone')
  const value =
    item?.value ?? (item?.progress === undefined ? undefined : `${Math.round(item.progress)}%`)
  const color = item?.tone && TILE_TONE[item.tone]
  const open = () => {
    if (editing || !entry) return
    api.tray.open({
      kind: 'plugin',
      entry: kind,
      ...(item?.id === undefined ? {} : { item: item.id }),
    })
  }
  const icon = item?.icon ?? entry?.icon
  const glyph = (
    <span className="tray-sw-icon">
      <Glyph
        icon={failed ? Alert02Icon : icon ? pluginIcon(icon) : PuzzleIcon}
        size={size === '4x1' ? 15 : 16}
      />
    </span>
  )
  const bar = item?.progress !== undefined && (
    <span className="tray-plugin-bar" aria-hidden>
      <i style={{ width: `${item.progress}%`, background: color }} />
    </span>
  )
  const tip = entry ? `${entry.plugin} · ${entry.title}` : undefined
  if (size === '4x1') {
    return (
      <button
        type="button"
        title={tip}
        onClick={open}
        className="tray-tile tray-click tray-bar-4x1"
      >
        <span className="tray-bar-left">
          {glyph}
          <span className="tray-bar-title">{title}</span>
          <span className="tray-bar-sub">{note}</span>
        </span>
        {value !== undefined && (
          <span className="tray-plugin-value" style={{ color }}>
            {value}
          </span>
        )}
        {bar}
      </button>
    )
  }
  return (
    <button type="button" title={tip} onClick={open} className="tray-tile tray-click tray-tile-2x1">
      {glyph}
      <span className="tray-sw-text">
        <span className="tray-sw-title">{title}</span>
        <span className="tray-sw-note">
          {value !== undefined && (
            <span className="tray-plugin-value" style={{ color }}>
              {value}
            </span>
          )}
          <span className="tray-plugin-note">{note}</span>
        </span>
      </span>
      {bar}
    </button>
  )
}

/* ===== Host Down Banner & Built-in 340px Add Widget Drawer ===== */

export function HostDownBar() {
  const api = useContext(PanelApiContext)!
  return (
    <div className="tray-host-down">
      <div className="tray-host-down-left">
        <span className="tray-host-down-icon">
          <Glyph icon={Alert02Icon} size={17} />
        </span>
        <div style={{ minWidth: 0 }}>
          <div className="tray-host-down-title">{t('hostDown.title')}</div>
          <div className="tray-host-down-sub">{t('hostDown.body')}</div>
        </div>
      </div>
      <button type="button" className="tray-restart-btn" onClick={() => void api.agents.restart()}>
        {t('hostDown.restart')}
      </button>
    </div>
  )
}

export function AddWidgetDrawer({
  items,
  onAdd,
  onPreset,
}: {
  items: readonly TrayWidgetItem[]
  onAdd(kind: TrayWidgetKind): void
  onPreset(preset: TrayPresetId): void
}) {
  const tiles = useTrayStore((s) => s.tiles)
  const placed = new Set(items.map((x) => x.kind))
  const available = [
    ...TRAY_WIDGET_CATALOG.map(({ kind, sizes }) => ({
      kind: kind as TrayWidgetKind,
      sizes,
      icon: WIDGET_ICON[kind],
      name: t(`catalog.${kind}.name`),
      desc: t(`catalog.${kind}.desc`),
    })),
    ...tiles.map(({ key, icon, title, plugin }) => ({
      kind: key as TrayWidgetKind,
      sizes: pluginWidgetMeta(key).sizes,
      icon: pluginIcon(icon),
      name: title,
      desc: t('widgets.fromPlugin', { plugin }),
    })),
  ].filter((widget) => !placed.has(widget.kind))
  const activePreset = matchingTrayPreset(items)

  return (
    <div className="tray-drawer">
      <div className="tray-drawer-presets">
        <span className="tray-drawer-label">{t('edit.presets')}</span>
        <div className="tray-drawer-preset-btns">
          {(['balanced', 'compact', 'power'] as const).map((id) => (
            <button
              key={id}
              type="button"
              className={cx('tray-preset-btn', activePreset === id && 'is-active')}
              onClick={() => onPreset(id)}
            >
              {t(`edit.preset.${id}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="tray-drawer-list">
        {available.length === 0 ? (
          <div className="tray-drawer-empty">{t('edit.allPlaced')}</div>
        ) : (
          available.map(({ kind, sizes, icon, name, desc }) => (
            <div key={kind} className="tray-drawer-row">
              <div className="tray-drawer-left">
                <span className="tray-sw-icon">
                  <Glyph icon={icon} size={15} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="tray-drawer-name">{name}</div>
                  <div className="tray-drawer-sub">{desc}</div>
                </div>
              </div>
              <div className="tray-drawer-right">
                <span className="tray-drawer-sizes">{sizes.map(sizeChip).join('·')}</span>
                <button
                  type="button"
                  className="tray-drawer-add"
                  aria-label={t('edit.addWidget', { name })}
                  onClick={() => onAdd(kind)}
                >
                  <Glyph icon={PlusSignIcon} size={12} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
