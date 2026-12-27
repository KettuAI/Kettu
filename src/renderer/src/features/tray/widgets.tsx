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
import PencilEdit02Icon from '@hugeicons/core-free-icons/PencilEdit02Icon'
import PieChartIcon from '@hugeicons/core-free-icons/PieChartIcon'
import PlusSignIcon from '@hugeicons/core-free-icons/PlusSignIcon'
import Store01Icon from '@hugeicons/core-free-icons/Store01Icon'
import TimeScheduleIcon from '@hugeicons/core-free-icons/TimeScheduleIcon'
import VolumeHighIcon from '@hugeicons/core-free-icons/VolumeHighIcon'
import type { IconSvgElement } from '@hugeicons/react'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import type { PluginViewTone } from '@shared/plugin-views'
import {
  matchingTrayPreset,
  pluginWidgetMeta,
  TRAY_WIDGET_CATALOG,
  type KettuTrayWidgetKind,
  type TrayPresetId,
  type TraySwitch,
  type TrayWidgetItem,
  type TrayWidgetKind,
  type TrayWidgetSize,
} from '@shared/tray'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { pluginIcon } from '@renderer/features/slots/plugin-icon'
import { MiniBars } from './bars'
import { ControllerContext, PanelApiContext, useTip } from './context'
import { agoText, clockTime, compactTokens, usdText } from './format'
import { t } from './i18n'
import { LimitAccounts } from './limit-cells'
import { Mark } from './mark'
import { routineMark, type TrayUsageRange } from './model'
import { useTrayStore } from './store'
import { SWITCHES } from './switches'
import { useThemeParts } from './theme-parts'
import { PAGE_ICON, useLimits, usePlugin, useRoutines, useShownPages, useUsage } from './views'

const cx = (...parts: (string | false | null | undefined)[]): string =>
  parts.filter(Boolean).join(' ')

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
  const pages = useShownPages()
  const routines = useTrayStore((s) => s.routines)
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

function SwitchTile({
  kind,
  size,
  editing,
}: {
  kind: TraySwitch
  size: TrayWidgetSize
  editing: boolean
}) {
  const api = useContext(PanelApiContext)!
  const useView = SWITCHES[kind]
  const view = useView()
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

/* ===== Usage Widget (4x2 / 2x2 / 4x1 + loading / unpriced / empty edge states) ===== */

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
  const {
    tokenUnit,
    scanning,
    todayView,
    weekView,
    active,
    activeInfo,
    activeError,
    todayError,
    showingLoading,
  } = useUsage(size, range, now)

  const openUsage = () => {
    if (!editing) api.tray.open({ kind: 'page', page: 'usage' })
  }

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
  const { limits, stale } = useLimits(now)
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

  const accounts = (
    <LimitAccounts size={size} limits={limits} stale={stale} now={now} editing={editing} />
  )
  if (size === '4x1') return <div className="tray-tile">{accounts}</div>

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

      {accounts}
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
  const { summary, nextText, status, sub } = useRoutines(now)
  const openRoutines = () => {
    if (!editing) api.tray.open({ kind: 'page', page: 'routines' })
  }

  const pillClass =
    summary.kind === 'waiting'
      ? 'tray-pill tray-pill--fox'
      : summary.kind === 'running'
        ? 'tray-pill tray-pill--accent'
        : summary.kind === 'failed'
          ? 'tray-pill tray-pill--danger'
          : 'tray-pill tray-pill--muted'

  const iconNode =
    summary.kind === 'running' ? (
      <TurnDots phase="working" className="size-3.5" />
    ) : (
      <Glyph icon={TimeScheduleIcon} size={size === '4x1' ? 15 : 16} />
    )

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
        <span className={pillClass}>{status}</span>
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
            {status}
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

/** A widget as Kettu draws it, or as the theme does. */
export function TrayWidgetView(props: TrayWidgetProps) {
  const themed = useThemeParts((s) => s.views)
  const own = <OwnWidget {...props} />
  return themed ? <themed.Widget {...props}>{own}</themed.Widget> : own
}

export interface TrayWidgetProps {
  item: TrayWidgetItem
  editing: boolean
  usageRange: TrayUsageRange
  onUsageRange(next: TrayUsageRange): void
  now: number
}

function OwnWidget({ item, editing, usageRange, onUsageRange, now }: TrayWidgetProps) {
  switch (item.kind) {
    case 'new-session':
      return <NewSessionWidget size={item.size} editing={editing} />
    case 'open-kettu':
      return <OpenKettuWidget size={item.size} editing={editing} />
    case 'pages':
      return <QuickPagesWidget editing={editing} />
    case 'remote':
    case 'island':
    case 'sound':
    case 'prevent-sleep':
    case 'theme':
      return <SwitchTile kind={item.kind} size={item.size} editing={editing} />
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
  const { icon, title, note, value, progress, tone, tip, open } = usePlugin(kind)
  const color = tone && TILE_TONE[tone]
  const onClick = () => {
    if (!editing) open()
  }
  const glyph = (
    <span className="tray-sw-icon">
      <Glyph icon={icon} size={size === '4x1' ? 15 : 16} />
    </span>
  )
  const bar = progress !== undefined && (
    <span className="tray-plugin-bar" aria-hidden>
      <i style={{ width: `${progress}%`, background: color }} />
    </span>
  )
  if (size === '4x1') {
    return (
      <button
        type="button"
        title={tip}
        onClick={onClick}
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
    <button
      type="button"
      title={tip}
      onClick={onClick}
      className="tray-tile tray-click tray-tile-2x1"
    >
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

/** The agent host stopped, or runs without answering; what a restart ends then, the window asks. */
export function HostDownBar({ silent }: { silent: boolean }) {
  const api = useContext(PanelApiContext)!
  return (
    <div className="tray-host-down">
      <div className="tray-host-down-left">
        <span className="tray-host-down-icon">
          <Glyph icon={Alert02Icon} size={17} />
        </span>
        <div style={{ minWidth: 0 }}>
          <div className="tray-host-down-title">
            {t(silent ? 'hostSilent.title' : 'hostDown.title')}
          </div>
          <div className="tray-host-down-sub">
            {t(silent ? 'hostSilent.body' : 'hostDown.body')}
          </div>
        </div>
      </div>
      <button
        type="button"
        className="tray-restart-btn"
        onClick={() => (silent ? api.tray.open({ kind: 'app' }) : void api.agents.restart())}
      >
        {t(silent ? 'hostSilent.open' : 'hostDown.restart')}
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
