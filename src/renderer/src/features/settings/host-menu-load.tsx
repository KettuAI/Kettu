// A host's load in New session's host menu, and the battery that Settings' rows show too. Apart from
// `host-load.tsx`, so that the window does not read the Settings rows as it opens.

import { useTranslation } from 'react-i18next'
import type { HostLoad } from '@shared/host-load'
import { Icon } from '@renderer/components/affect/app-shell'
import type { LimitLevel } from '@renderer/lib/plan-limit'
import { cn } from '@renderer/lib/utils'
import { useLiveLoad, useLoadUnsupported, useLoadWatch } from '@renderer/stores/host-load'
import { batteryIcon, batteryLevel, memoryLevel, memoryShare } from './host-load-text'

/** The battery's icon and percent while the computer runs on it, in its level's color. */
export function OnBattery({ load, className }: { load: HostLoad; className?: string }) {
  const { t } = useTranslation('settings')
  const battery = load.battery
  if (!battery?.onBattery) return null
  const label =
    battery.percent === undefined
      ? t('hosts.load.onBattery')
      : t('hosts.load.onBatteryPercent', { percent: battery.percent })
  return (
    <span
      role="img"
      className={cn('k-load-battery k-num', className)}
      data-level={batteryLevel(battery)}
      aria-label={label}
    >
      <Icon icon={batteryIcon(battery)} size={13} />
      {battery.percent === undefined ? null : `${battery.percent}%`}
    </span>
  )
}

/**
 * One of New session's host menu figures in its fixed column: a placeholder until the first
 * reading, whose figure then fades in, or a dash for a host too old to report its load.
 */
function MenuFigure({
  value,
  level,
  unsupported,
  label,
}: {
  value: number | null
  level?: LimitLevel
  unsupported: boolean
  label: string
}) {
  if (value === null) {
    return (
      <span
        key="wait"
        className="k-load-menu__value"
        data-wait={unsupported ? undefined : ''}
        aria-hidden
      >
        {unsupported ? '\u2013' : null}
      </span>
    )
  }
  const whole = value > 0 && value < 1 ? '<1' : String(Math.round(value))
  return (
    <span
      key="figure"
      role="img"
      aria-label={`${label} ${whole}%`}
      className="k-load-menu__value k-load-menu__figure"
      data-level={level}
    >
      {whole}
      <span className="k-load-menu__unit">%</span>
    </span>
  )
}

/**
 * The end of a host's row in New session's host menu: its battery while it runs on one, then its
 * CPU and memory in fixed columns under the menu's header, so a reading never widens the menu.
 * Mounted only while the menu is open, which is when it is read; `watch` is false while the host
 * is not yet online.
 */
export function HostMenuLoad({ hostId, watch = true }: { hostId: string | null; watch?: boolean }) {
  const { t } = useTranslation('settings')
  useLoadWatch(hostId, watch)
  const load = useLiveLoad(hostId)?.load ?? null
  const unsupported = useLoadUnsupported(hostId)
  return (
    <span className="k-load-menu k-num">
      {load && <OnBattery load={load} />}
      <MenuFigure
        value={load ? load.cpu.percent : null}
        unsupported={unsupported}
        label={t('hosts.load.cpuLabel')}
      />
      <MenuFigure
        value={load ? memoryShare(load) : null}
        level={load ? memoryLevel(load) : undefined}
        unsupported={unsupported}
        label={t('hosts.load.memoryLabel')}
      />
    </span>
  )
}
