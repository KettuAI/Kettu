import { create } from 'zustand'
import type { Platform } from '@shared/platform'
import type { HostInfo } from '@shared/remote/host-admin'
import type { ClientRelayNodes, HostConnection } from '@shared/remote/hosts'
import type { LinkState } from '@shared/remote/link'
import type { DirectAddress } from '@shared/remote/protocol'

// The web client's own host: the one that served its page, or the one a page of several opened with,
// beside which `useHostsStore` lists the others. The web
// client's entry keeps it up to date; the desktop app has none. Loaded before `window.kettu` is
// set, so it reads nothing from it as it loads.

export interface WebHost {
  /** The host's key as this browser paired with it, the same at every address that reaches it. */
  id: string
  name: string
  /** As the last welcome said; null before the first one. */
  platform: Platform | null
  version: string | null
  /** The page's own address, which this browser reaches the host at; null through the relay. */
  address: DirectAddress | null
  connection: HostConnection
  /** When the connection last opened or ended; null before either. */
  lastOnlineAt: number | null
  /** This browser on the host: its id there once welcomed, and the name the host lists it by. */
  device: { id: string | null; name: string }
  /** 所连主机登录的 Kettu 云账号 ID；未登录为 null，首次握手完成前为 undefined。 */
  account?: string | null
}

/** What this browser can do about the host, which the web client's entry provides. */
export interface WebHostActions {
  /** Asks the host to list this browser under `name`; the host's answer renames it here. */
  rename(name: string): void
  /** Clears what this browser keeps for the host and goes back to pairing. */
  forget(): Promise<void>
  /** The hosted client's and a relay page's: goes to pairing for another host, and back. */
  add?(): void
}

interface WebHostStore {
  host: WebHost | null
  /** The host's facts and what it offers beyond its sessions, read at each connection. */
  info: HostInfo | null
  actions: WebHostActions | null
  /** How many of the hosted client's hosts belong to another account, folded away. */
  otherAccount: number
  /** Client-side relay nodes and preference in hosted web sessions; null outside hosted mode. */
  relayNodes: ClientRelayNodes | null
  /** Updates the hosted web client's preferred relay node and triggers route re-evaluation. */
  setRelayPreference: ((preference: string) => void) | null
  /** Re-probes latency across all selectable relay nodes in hosted web sessions. */
  measureRelays: (() => Promise<void>) | null
}

export const useWebHostStore = create<WebHostStore>()(() => ({
  host: null,
  info: null,
  actions: null,
  otherAccount: 0,
  relayNodes: null,
  setRelayPreference: null,
  measureRelays: null,
}))

/** The relay the host is reached through, and whether it is one the owner runs. */
export interface WebHostRelay {
  relay: string
  own?: true
}

export type WebHostRoute = WebHostRelay | { peer: true }

/** The connection to the host moved to another relay or upgraded to P2P. */
export function webHostMoved(route: WebHostRoute): void {
  const { host } = useWebHostStore.getState()
  if (
    host?.connection.state !== 'online' ||
    (!('relay' in host.connection) && !('peer' in host.connection))
  ) {
    return
  }
  const { terminal, features, rtt, standbyRelay, standbyOwn } = host.connection
  const nextStandbyRelay =
    'peer' in route
      ? (standbyRelay ?? ('relay' in host.connection ? host.connection.relay : undefined))
      : undefined
  const nextStandbyOwn =
    'peer' in route
      ? (standbyOwn ?? ('relay' in host.connection && host.connection.own ? true : undefined))
      : undefined
  const extra = {
    ...(terminal ? { terminal: true as const } : {}),
    ...(features ? { features } : {}),
    ...(rtt !== undefined ? { rtt } : {}),
    ...(nextStandbyRelay !== undefined ? { standbyRelay: nextStandbyRelay } : {}),
    ...(nextStandbyOwn ? { standbyOwn: true as const } : {}),
  }
  const connection: HostConnection =
    'peer' in route
      ? { state: 'online', peer: true, ...extra }
      : { state: 'online', relay: route.relay, ...(route.own ? { own: true } : {}), ...extra }
  useWebHostStore.setState({ host: { ...host, connection } })
}

/** 根据远端连接状态更新 WebHost 快照（纯函数，含握手 `welcome.account` 登录态同步）。 */
export function reduceWebHost(
  previous: WebHost,
  state: LinkState,
  now: number,
  route: WebHostRoute,
): WebHost {
  switch (state.kind) {
    case 'connecting':
      return previous
    case 'connected': {
      const { host, device, account, features } = state.welcome
      const onlineFeatures = features.length > 0 ? { features: [...features] } : {}
      return {
        ...previous,
        name: host.name,
        platform: host.platform,
        version: host.version,
        connection: previous.address
          ? { state: 'online', address: previous.address, ...onlineFeatures }
          : 'peer' in route
            ? { state: 'online', peer: true, ...onlineFeatures }
            : { state: 'online', ...route, ...onlineFeatures },
        lastOnlineAt: now,
        device: { id: device.id, name: device.name },
        account: account ?? null,
      }
    }
    case 'reconnecting':
      return {
        ...previous,
        connection: { state: 'offline' },
        lastOnlineAt: previous.connection.state === 'online' ? now : previous.lastOnlineAt,
      }
    case 'stopped':
      return { ...previous, connection: { state: 'stopped', reason: state.reason } }
  }
}
