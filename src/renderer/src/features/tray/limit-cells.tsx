// The accounts of the plan limits widget as each of its sizes arranges them. A theme that draws
// `usage.limits` draws each account in its place here too.

import { useContext, type ReactNode } from 'react'
import type { TrayWidgetSize } from '@shared/tray'
import { PlanRings } from '@renderer/components/plan-rings'
import { windowPace } from '@renderer/features/usage/plan-cards'
import { shownPercent, type LimitLevel, type LimitView } from '@renderer/lib/plan-limit'
import { PanelApiContext, useTip } from './context'
import {
  amountText,
  clockTime,
  compactWindowLabel,
  percentText,
  untilText,
  windowLabel,
} from './format'
import { t } from './i18n'
import { Mark, TrayColorDot, TrayDot } from './mark'
import type { LimitCell, LimitsView } from './model'
import { useTrayStore } from './store'
import { useThemeParts } from './theme-parts'

const cx = (...parts: (string | false | null | undefined)[]): string =>
  parts.filter(Boolean).join(' ')

export type LimitsSize = '4x1' | '4x2' | '4x2-bars'

export interface AccountProps {
  cell: LimitCell
  size: LimitsSize
  view: LimitView
  now: number
  editing: boolean
  onClick(): void
}

const PERCENT_CLASS: Record<LimitLevel, string> = {
  ok: 'tray-limit-pct',
  warn: 'tray-limit-pct--warn',
  bad: 'tray-limit-pct--bad',
}

export function LimitTip({ cell, view, now }: { cell: LimitCell; view: LimitView; now: number }) {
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

export function AccountRings({
  cell,
  view,
  now,
}: {
  cell: LimitCell
  view: LimitView
  now: number
}) {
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

function AccountCell({ cell, view, now, editing, onClick }: AccountProps) {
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

function AccountBarRow({ cell, view, now, editing, onClick }: AccountProps) {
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

export function AccountMiniRing({ cell, view }: { cell: LimitCell; view: LimitView }) {
  const ring = cell.headline ? [cell.headline] : cell.rings.slice(0, 1)
  return (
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
  )
}

function AccountMiniCol({ cell, view, now, editing, onClick }: AccountProps) {
  const tip = useTip(`mini-${cell.key}`, () => <LimitTip cell={cell} view={view} now={now} />)
  const top = cell.headline
  return (
    <button type="button" onClick={onClick} className="tray-limit-mini" {...(editing ? {} : tip)}>
      <AccountMiniRing cell={cell} view={view} />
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

const CELLS = { '4x1': AccountMiniCol, '4x2': AccountCell, '4x2-bars': AccountBarRow }

/** One account, as Kettu draws it in this size or as the theme does. */
function Account(props: AccountProps) {
  const themed = useThemeParts((s) => s.views)
  const Cell = CELLS[props.size]
  const own: ReactNode = <Cell {...props} />
  return themed ? <themed.Account {...props}>{own}</themed.Account> : own
}

export function LimitAccounts({
  size: given,
  limits,
  stale,
  now,
  editing,
}: {
  size: TrayWidgetSize
  limits: LimitsView
  stale: boolean
  now: number
  editing: boolean
}) {
  const api = useContext(PanelApiContext)!
  const view = useTrayStore((s) => s.settings!.usage.limits)
  const size: LimitsSize = given === '4x1' || given === '4x2-bars' ? given : '4x2'
  const openUsage = () => {
    if (!editing) api.tray.open({ kind: 'page', page: 'usage' })
  }
  const draw = (cell: LimitCell) => (
    <Account
      key={cell.key}
      cell={cell}
      size={size}
      view={view}
      now={now}
      editing={editing}
      onClick={openUsage}
    />
  )
  if (size === '4x1') {
    const shown = limits.cells.slice(0, 4)
    return (
      <div
        className="tray-limits-strip"
        style={{ gridTemplateColumns: `repeat(${shown.length}, minmax(0, 1fr))` }}
      >
        {shown.map(draw)}
      </div>
    )
  }
  if (size === '4x2-bars') {
    return (
      <div className={cx('tray-limits-bars', stale && 'is-stale')}>{limits.cells.map(draw)}</div>
    )
  }
  return (
    <div className={cx('tray-limits-grid', stale && 'is-stale')}>
      {limits.cells.map(draw)}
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
  )
}
