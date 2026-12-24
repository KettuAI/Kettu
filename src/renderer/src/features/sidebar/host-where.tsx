import { HostIcon } from '@renderer/features/settings/remote-parts'
import { hostPlatform } from '@renderer/lib/platform'
import { useHomeHost, useOtherHost } from '@renderer/stores/hosts'
import { HostStateText } from './host-groups'
import { useHostLabel } from './host-label'
import { useThisDeviceText } from './this-device'

/** How a computer is reached right now: this computer's name for itself, or the route or state. */
export function HostRoute({ hostId }: { hostId: string | null }) {
  const home = useHomeHost()
  const other = useOtherHost(hostId)
  const thisDevice = useThisDeviceText()
  const host = hostId === null ? home : other
  if (!host) return <span>{thisDevice}</span>
  return <HostStateText host={host} />
}

/** A computer's system mark, name and route on one line: "Studio · ● LAN". */
export function HostWhere({ hostId, className }: { hostId: string | null; className?: string }) {
  const host = useOtherHost(hostId)
  const label = useHostLabel(hostId)
  return (
    <span className={className ?? 'kettu-host-where'}>
      <HostIcon platform={hostId === null ? hostPlatform() : (host?.platform ?? '')} />
      <b>{label}</b>
      <span aria-hidden className="kettu-host-where__dot">
        ·
      </span>
      <span className="kettu-host-where__route">
        <HostRoute hostId={hostId} />
      </span>
    </span>
  )
}
