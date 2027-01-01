import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { connectionText } from '@renderer/features/settings/host-text'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { isHosted, isWeb } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import { useOtherHosts } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  resolveHostedHostBadge,
  resolveHostSwitcherMode,
  type HostDotState,
  type HostNoteKind,
} from './host-switcher-model'
import { useThisComputerName } from './use-account'

/**
 * The hosted web client's read-only mark at the top of the sidebar while it knows one computer
 * alone: its name, its system and whether it is connected. Several computers are switched from the
 * computer button's panel instead, as in the desktop app, and the direct web client names its host
 * in the account row.
 */
export function HostSwitcher() {
  const otherHostCount = useOtherHosts().length
  const mode = resolveHostSwitcherMode({ isWeb, isHosted, otherHostCount })
  if (mode !== 'hosted-readonly') return null
  return <HostedHostBadge />
}

/** 托管 Web 端顶部常驻的只读主机标识：展示当前所连远端主机的系统图标、主机名与连接态。 */
function HostedHostBadge() {
  const { t: ts } = useTranslation('settings')
  const webHost = useWebHostStore((s) => s.host)
  const fallbackName = useThisComputerName()
  const statusText = useClock((now) => (webHost ? connectionText(ts, webHost, now) : ''))

  const badge = resolveHostedHostBadge({
    host: webHost,
    fallbackName,
    statusText,
  })
  const note = noteTextOf(ts, badge.indicator.noteKind)
  const rootRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const ws = rootRef.current?.closest('.ui-as-side__ws')
    if (!ws) return
    ws.setAttribute('data-has-host-switcher', '')
    return () => {
      ws.removeAttribute('data-has-host-switcher')
    }
  }, [])

  return (
    <span
      ref={rootRef}
      className="ui-as-anchor kettu-host-switcher"
      data-readonly=""
      data-away={badge.indicator.away || undefined}
    >
      <div className="ui-as-side__workspace" title={badge.title}>
        <HostTile
          platform={badge.platform}
          state={badge.indicator.dotState}
          away={badge.indicator.away}
        />
        <span className="ui-as-side__name">{badge.name}</span>
        {note && <span className="kettu-host-switcher__note">{note}</span>}
        {!note && statusText && <span className="sr-only">{statusText}</span>}
      </div>
    </span>
  )
}

/** 渲染 App Shell 槽位内的主机系统图标，以及可选的在线/连接中角标圆点。 */
function HostTile({
  platform: system,
  icon,
  state,
  away,
  workspace,
}: {
  platform?: string
  icon?: ReactNode
  state?: HostDotState
  away?: boolean
  workspace?: boolean
}) {
  return (
    <span
      className="ui-as-side__logo kettu-host-mark kettu-host-tile"
      data-logo={system ? (systemLogoOf(system) ?? undefined) : undefined}
      data-away={away || undefined}
      data-workspace={workspace || undefined}
    >
      {icon ?? <HostIcon platform={system ?? ''} />}
      {state && <span aria-hidden className="kettu-host-mark__dot" data-state={state} />}
    </span>
  )
}

function noteTextOf(
  ts: ReturnType<typeof useTranslation<'settings'>>['t'],
  kind: HostNoteKind | undefined,
): string | undefined {
  if (kind === 'connecting') return ts('hosts.state.connecting')
  if (kind === 'offline') return ts('hosts.state.offline')
  return undefined
}
