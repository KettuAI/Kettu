import { useTranslation } from 'react-i18next'
import type { DeviceInfo } from '@shared/device-host'
import { isExternalStarter } from '@shared/external-mcp'
import { isWorkingSessionStatus } from '@shared/bots'
import { Badge } from '@renderer/components/ui/badge'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { cn } from '@renderer/lib/utils'
import { pluginNameOf } from '@renderer/stores/plugin-names'
import { useSessionsStore } from '@renderer/stores/sessions'
import { markOf, rowOf } from './device-marks'

const DOT_COLOR = {
  neutral: 'text-tertiary',
  info: 'text-info',
  warning: 'text-warning',
  error: 'text-danger',
} as const

/** A state as a badge, with a dot for one that is happening now. */
function State({
  variant,
  dot,
  compact,
  children,
}: {
  variant: 'neutral' | 'info' | 'warning' | 'error'
  dot?: 'still' | 'live'
  /** Only a dot in the state's color, where a tab has no room for the words. */
  compact?: boolean
  children: string
}) {
  if (compact) {
    return (
      <span
        role="img"
        aria-label={children}
        className={cn('kp-tab__dot kp-device-dot', DOT_COLOR[variant])}
      />
    )
  }
  return (
    <Badge variant={variant} className="kp-device-state">
      {dot && <span aria-hidden data-live={dot === 'live' || undefined} />}
      {children}
    </Badge>
  )
}

const ROW_VARIANT = {
  shutdown: 'neutral',
  unavailable: 'neutral',
  plugIn: 'warning',
  notAllowed: 'warning',
  elsewhere: 'info',
} as const

type HolderStatusKey =
  | 'starting'
  | 'auth_required'
  | 'ready'
  | 'running'
  | 'awaiting_permission'
  | 'failed'
  | 'closed'
  | 'archived'
  | 'external'
  | 'unknown'

function holderVariant(status: HolderStatusKey): 'neutral' | 'info' | 'warning' | 'error' {
  if (status === 'failed') return 'error'
  if (status === 'auth_required' || status === 'awaiting_permission') return 'warning'
  if (status === 'running' || status === 'starting' || status === 'external') return 'info'
  return 'neutral'
}

/** A device's row in the add menu and in the empty pane: its mark, name, state, and lease holder. */
export function DeviceRow({ device }: { device: DeviceInfo }) {
  const { t } = useTranslation('devices')
  const { state } = rowOf(device)
  const holderId = device.sessionId
  const holderSummary = useSessionsStore((s) => (holderId ? s.byId[holderId] : undefined))

  if (state === 'elsewhere' && holderId) {
    const statusKey: HolderStatusKey = holderSummary
      ? holderSummary.archivedAt !== null
        ? 'archived'
        : holderSummary.status
      : isExternalStarter(holderId)
        ? 'external'
        : 'unknown'
    const holderTitle = holderSummary
      ? holderSummary.title?.trim() || t('row.holderUntitled')
      : isExternalStarter(holderId)
        ? t('row.holderExternal')
        : (pluginNameOf(holderId, null) ?? t('row.holderUnknown'))
    const statusLabel = t(`row.holderStatus.${statusKey}`)
    const tooltip = `${holderTitle} · ${statusLabel} · ${holderId}`
    const live = isWorkingSessionStatus(statusKey)
    return (
      <>
        <PaneIcon icon={markOf(device)} size={16} className="mt-0.5 shrink-0" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate" title={device.name}>
              {device.name}
            </span>
            <State variant={holderVariant(statusKey)} dot={live ? 'live' : undefined}>
              {statusLabel}
            </State>
            <span className="kp-device-move shrink-0">{t('row.move')}</span>
          </span>
          <span className="kp-devrow__holder" title={tooltip}>
            <span className="min-w-0 truncate">{holderTitle}</span>
            <span aria-hidden className="shrink-0">
              ·
            </span>
            <span className="kp-devrow__id font-mono">{holderId}</span>
          </span>
        </span>
      </>
    )
  }

  return (
    <>
      <PaneIcon icon={markOf(device)} size={16} />
      <span className="min-w-0 flex-1 truncate" title={device.name}>
        {device.name}
      </span>
      {state && <State variant={ROW_VARIANT[state]}>{t(`row.${state}`)}</State>}
    </>
  )
}
