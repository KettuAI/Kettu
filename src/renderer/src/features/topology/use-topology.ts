import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { DiscoveredHosts } from '@shared/remote/discovery'
import { sshIdleTimeoutMinutes } from '@shared/remote/hosts'
import { STATUS_LIVE_MS, type RemoteStatus } from '@shared/remote/status'
import { pollInTurn } from '@shared/remote/poll'
import { withSessions } from '@shared/remote/sessions'
import {
  fleetTopology,
  localTopology,
  type TopoComputer,
  type Topology,
} from '@shared/remote/topology'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { isWeb } from '@renderer/lib/platform'
import {
  useHomeHost,
  useHostsStore,
  useOtherHost,
  useOtherHosts,
  type OtherHost,
} from '@renderer/stores/hosts'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { useRemoteStore } from '@renderer/stores/remote'
import type { TopologyScope } from '@renderer/stores/topology'
import { mainRelayOrigin } from '../settings/host-text'
import { useDiscoveredHosts, useRereadDiscovered } from '../settings/use-discovered'

/** How often the all-computers view reads the other computers' sessions while it is open. */
const FLEET_POLL_MS = 3_000

/** How long after a read of the status the next one keeps its numbers live. */
const STATUS_RENEW_MS = STATUS_LIVE_MS - 10_000

function otherComputer(host: OtherHost, status: RemoteStatus | null): TopoComputer {
  return {
    hostId: host.id,
    name: host.name,
    platform: host.platform,
    online: host.connection.state === 'online',
    status,
    // A connection of this browser's, which the page's own computer has no part in.
    ...(isWeb ? {} : { connection: host.connection }),
    lastOnlineAt: host.lastOnlineAt,
    ...(host.ssh ? { ssh: true } : {}),
    ...(host.deviceId ? { deviceId: host.deviceId } : {}),
  }
}

/** This computer's name and system, as the hosts' status names it. */
function useSelf(): { name: string; platform: string; deviceId: string | null } {
  const { t } = useTranslation('settings')
  const self = useHostsStore((s) => s.status?.self ?? null)
  const hostName = useRemoteStore((s) => s.status?.hostName ?? null)
  const name = self?.name || hostName || t('remote.topology.thisComputer')
  const platform = self?.platform ?? 'darwin'
  const deviceId = self?.deviceId ?? null
  return useMemo(() => ({ name, platform, deviceId }), [name, platform, deviceId])
}

/** Whether the window's own computer is reachable: always in the desktop app. */
function useSelfOnline(): boolean {
  const home = useHomeHost()
  return !home || home.connection.state === 'online'
}

/**
 * The local view: `hostId`'s computer at the center, or this one when it is null, with the
 * computers `account` lists around this one.
 */
export function useLocalTopology(
  hostId: string | null,
  account: DiscoveredHosts | null = null,
): Topology {
  const self = useSelf()
  const localStatus = useRemoteStore((s) => s.status)
  const targetStatus = scopeOfHost(hostId).useRemoteStore((s) => s.status)
  const others = useOtherHosts()
  const online = useSelfOnline()
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const clientP2p = useHostsStore((s) => s.status?.p2p ?? null)
  return useMemo(() => {
    const me: TopoComputer = {
      hostId: null,
      name: self.name,
      platform: self.platform,
      online,
      self: true,
      status: localStatus,
    }
    const target = hostId === null ? null : others.find((host) => host.id === hostId)
    const computers: TopoComputer[] = target
      ? // Another computer at the center: its devices, and this one among them.
        [otherComputer(target, targetStatus), ...(isWeb ? [] : [{ ...me, status: null }])]
      : isWeb
        ? [me]
        : [me, ...others.map((host) => otherComputer(host, null))]
    return localTopology({
      computers,
      relayNodes,
      mainRelayUrl: mainRelayOrigin(relayNodes),
      selfDeviceId: self.deviceId,
      // What the account lists is about this computer, not about the one at the center.
      account: target ? null : account,
      p2p: clientP2p,
    })
  }, [hostId, localStatus, targetStatus, others, online, relayNodes, clientP2p, self, account])
}

/**
 * Keeps the round trips and byte counters in the status of `hostId`'s computer, or of this one when
 * it is null, live while the page is in view: a change of those alone comes at once only to who
 * reads the status. It comes as any other change does, so the answers are not used.
 */
function useLiveStatus(hostId: string | null): void {
  const selfOnline = useSelfOnline()
  const host = useOtherHost(hostId)
  const online = hostId === null ? selfOnline : host?.connection.state === 'online'
  // Each read counts as use, so going on would keep such a computer from disconnecting when idle.
  const idles = sshIdleTimeoutMinutes(host?.ssh) > 0
  useEffect(() => {
    if (!online) return
    const read = async (): Promise<void> => {
      await scopeOfHost(hostId).api.remote.status()
    }
    let stop: (() => void) | undefined
    const follow = (hidden: boolean): void => {
      stop?.()
      stop = undefined
      if (hidden) return
      if (idles) void read().catch(() => {})
      else stop = pollInTurn(read, STATUS_RENEW_MS)
    }
    follow(isPageHidden())
    const unsubscribe = subscribePageVisibility(follow)
    return () => {
      unsubscribe()
      stop?.()
    }
  }, [hostId, online, idles])
}

/** The other computers' remote access status, read while `active`, by host id. */
function useFleetStatuses(active: boolean, hostIds: string[]): Record<string, RemoteStatus> {
  const [statuses, setStatuses] = useState<Record<string, RemoteStatus>>({})
  const key = hostIds.join(',')
  useEffect(() => {
    if (!active || key === '') return
    let stopped = false
    const read = async (id: string): Promise<void> => {
      const status = (await window.kettu.hosts.request(
        id,
        'remote.status',
        undefined,
      )) as RemoteStatus | null
      if (stopped) return
      if (!status || typeof status !== 'object' || !Array.isArray(status.devices)) return
      // It came from another computer: keep only sessions that check out.
      const checked = { ...status }
      delete checked.sessions
      delete checked.p2p
      setStatuses((before) => ({
        ...before,
        [id]: { ...checked, ...withSessions(status.sessions, status.p2p) },
      }))
    }
    // Each computer on its own, so a slow one does not hold back the others.
    const stops = key.split(',').map((id) => pollInTurn(() => read(id), FLEET_POLL_MS))
    return () => {
      stopped = true
      for (const stop of stops) stop()
    }
  }, [active, key])
  return statuses
}

/** Every computer this client added, each with the sessions it reports, and the account's others. */
export function useFleetTopology(
  active: boolean,
  account: DiscoveredHosts | null = null,
): Topology {
  const self = useSelf()
  const localStatus = useRemoteStore((s) => s.status)
  const others = useOtherHosts()
  const online = useSelfOnline()
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const clientP2p = useHostsStore((s) => s.status?.p2p ?? null)
  const onlineIds = useMemo(
    () => others.filter((host) => host.connection.state === 'online').map((host) => host.id),
    [others],
  )
  const statuses = useFleetStatuses(active, onlineIds)
  return useMemo(() => {
    const computers: TopoComputer[] = [
      {
        hostId: null,
        name: self.name,
        platform: self.platform,
        online,
        self: true,
        status: localStatus,
      },
      ...others.map((host) =>
        otherComputer(
          host,
          host.connection.state === 'online' ? (statuses[host.id] ?? null) : null,
        ),
      ),
    ]
    return fleetTopology({
      computers,
      relayNodes,
      mainRelayUrl: mainRelayOrigin(relayNodes),
      selfDeviceId: self.deviceId,
      account,
      p2p: clientP2p,
    })
  }, [localStatus, others, online, relayNodes, clientP2p, self, statuses, account])
}

/**
 * Shared live topology data source used by both the compact `TopologyCard` and the expanded
 * `TopologyOverlay` so discovery, paired-host status, and remote access state always stay in sync.
 */
export function useLiveTopology(
  hostId: string | null,
  scope: TopologyScope = 'local',
): {
  account: DiscoveredHosts | null
  local: Topology
  topology: Topology
  remoteOn: boolean
} {
  const fleet = scope === 'fleet'
  const account = useDiscoveredHosts()
  useRereadDiscovered()
  useLiveStatus(fleet ? null : hostId)
  const local = useLocalTopology(hostId, account)
  const all = useFleetTopology(fleet, account)
  const remoteOn = scopeOfHost(hostId).useRemoteStore((s) => s.status?.state === 'on')
  return { account, local, topology: fleet ? all : local, remoteOn }
}
