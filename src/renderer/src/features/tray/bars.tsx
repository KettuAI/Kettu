// The usage widget's bars, and what each says when pointed at.

import { useTip } from './context'
import type { TrayUsageBar, TrayUsageRange } from './model'
import { barTexts } from './views'

export function MiniBars({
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
      const { label, value, detail } = barTexts(bar, range, unit, tokenUnit)
      return (
        <div className="tray-tip-row">
          <span className="tray-tip-label">{label}</span>
          <span className="tray-tip-val tabular">{value}</span>
          {detail && <span className="tray-tip-time tabular">{detail}</span>}
        </div>
      )
    },
    true,
  )
  return (
    <div className="tray-bar-col" {...(editing ? {} : tipHandlers)}>
      <div
        className={`tray-bar ${compact ? 'tray-bar--sm' : ''} ${bar.peak ? 'is-peak' : ''}`}
        style={{ height }}
      />
    </div>
  )
}
