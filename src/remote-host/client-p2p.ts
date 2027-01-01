// P2P controller for Desktop and Daemon `HostClient` links (`src/remote-host/client.ts`).
// Wraps `PeerConnector` + `ControlP2pUpgrader` to provide:
// 1. Single-`RTCPeerConnection` dual-channel sharing across Control Lane (`kettu`) and all Data
//    Lanes (`kettu-data`: Remote Desktop, File Transfer, Kettu Drop, Port Forwards, Sync, Plugins).
// 2. Non-disruptive background Control Lane upgrade off relays onto WebRTC P2P while keeping the
//    relay warm on Standby for instant <50ms failover.

import type { DeviceChannel } from '@shared/remote/device-channel'
import type { HostConnection } from '@shared/remote/hosts'
import { ControlP2pUpgrader, PeerConnector } from '@shared/remote/link-p2p'
import type { KeyPair } from '@shared/remote/noise'
import {
  P2P_DATA_LABEL,
  P2P_FEATURE,
  type P2pFailureReason,
  type P2pMessage,
  type PeerSystem,
} from '@shared/remote/p2p'
import type { PathTimes } from '@shared/remote/paths'
import type { Welcome } from '@shared/remote/protocol'
import type { DataLaneReport, P2pLinkStatus } from '@shared/remote/sessions'
import type { Transport } from '@shared/remote/transport'
import type { Via } from './dial'

export interface ClientP2pSessionLike {
  readonly open: boolean
  readonly via: Via
  readonly welcome: Welcome | null
  send(value: unknown): void
}

export interface ClientLinkP2pDeps {
  isClosed(): boolean
  currentSession(): ClientP2pSessionLike | null
  isTaking(): boolean
  canResume(): boolean
  comparingPromise(): Promise<boolean> | null
  hasDirectAddresses(): boolean
  hostKey(): Uint8Array | null
  deviceKey(): KeyPair
  peers(): PeerSystem | null
  punched(opened: boolean, reason?: P2pFailureReason): void
  times(): PathTimes
  handshakeTimeoutMs(): number
  compareAfterMs(): number
  now?: () => number
  onStateChange?(): void
  moveToPeer(channel: DeviceChannel): void
}

export class ClientLinkP2p {
  readonly connector: PeerConnector
  private readonly upgrader: ControlP2pUpgrader<ClientP2pSessionLike>

  constructor(private readonly deps: ClientLinkP2pDeps) {
    this.connector = new PeerConnector({
      now: deps.now,
      punched: (opened, reason) => deps.punched(opened, reason),
      onStateChange: () => deps.onStateChange?.(),
    })
    this.upgrader = new ControlP2pUpgrader<ClientP2pSessionLike>(this.connector, {
      isStopped: () => deps.isClosed(),
      currentSession: () => {
        const s = deps.currentSession()
        return s?.open && s.welcome ? s : null
      },
      isRelaySession: (s) => 'relay' in s.via,
      isTaking: () => deps.isTaking(),
      canResume: () => deps.canResume() && deps.hostKey() !== null,
      comparingPromise: () => deps.comparingPromise(),
      hasDirectRoutes: () => deps.hasDirectAddresses(),
      sessionFeatures: (s) => s.welcome?.features ?? [],
      sendSignal: (s, msg) => {
        if (deps.currentSession() === s && s.open) s.send(msg)
      },
      peers: () => deps.peers(),
      hostKey: () => deps.hostKey()!,
      deviceKey: () => deps.deviceKey(),
      times: () => deps.times(),
      handshakeTimeoutMs: () => deps.handshakeTimeoutMs(),
      defaultUpgradeDelayMs: () => deps.compareAfterMs(),
      moveToPeer: ({ channel }) => deps.moveToPeer(channel),
    })
  }

  get hasActivePeer(): boolean {
    return this.connector.hasActivePeer
  }

  get canAttempt(): boolean {
    return this.connector.canAttempt
  }

  linkStatus(onPeerControl: boolean): P2pLinkStatus {
    const base = this.connector.status(onPeerControl)
    if (base.state !== 'idle') return base
    if (this.upgrader.isRunning) return { state: 'punching' }
    const s = this.deps.currentSession()
    if (
      s?.open &&
      s.welcome &&
      'relay' in s.via &&
      (!s.welcome.features.includes(P2P_FEATURE) || !this.deps.peers())
    ) {
      return { state: 'failed', reason: 'unsupported' }
    }
    return base
  }

  retryNow(): void {
    this.upgrader.retryNow()
  }

  decorateConnection(
    connection: Extract<HostConnection, { state: 'online' }>,
    via: Via,
    rtt: number | null,
    standbyRelay: string | null,
    dl: { dataBytesIn: number; dataBytesOut: number; dataLane?: DataLaneReport },
  ): HostConnection {
    const p2p = this.linkStatus('peer' in via)
    return {
      ...connection,
      ...(rtt !== null ? { rtt: Math.round(rtt) } : {}),
      ...(standbyRelay !== null ? { standbyRelay } : {}),
      ...(dl.dataBytesIn > 0 ? { bytesIn: dl.dataBytesIn, dataBytesIn: dl.dataBytesIn } : {}),
      ...(dl.dataBytesOut > 0 ? { bytesOut: dl.dataBytesOut, dataBytesOut: dl.dataBytesOut } : {}),
      ...(dl.dataLane ? { dataLane: dl.dataLane } : {}),
      ...(p2p.state !== 'idle' || 'relay' in via ? { p2p } : {}),
    }
  }

  resetBackoff(): void {
    this.connector.resetBackoff()
  }

  onPeerSessionDropped(): void {
    this.upgrader.cancel()
    this.connector.clearActivePeer()
  }

  scheduleUpgrade(delayMs?: number): void {
    this.upgrader.schedule(delayMs)
  }

  cancelUpgrade(): void {
    this.upgrader.cancel()
  }

  signal(message: P2pMessage): void {
    this.connector.signal(message)
  }

  closeAll(): void {
    this.upgrader.cancel()
    this.connector.closeAll()
  }

  async openDataTransport(
    signal: AbortSignal,
    options?: { bypassBackoff?: boolean; timeoutMs?: number },
  ): Promise<{ transport: Transport }> {
    const initial = this.deps.currentSession()
    const startedOnline = Boolean(initial?.open && initial.welcome)
    const features = startedOnline && initial?.welcome ? initial.welcome.features : []
    const transport = await this.connector.open({
      label: P2P_DATA_LABEL,
      features,
      system: this.deps.peers(),
      send: (msg) => {
        const active = this.deps.currentSession()
        if (active?.open) active.send(msg)
      },
      isClosed: () => {
        if (this.deps.isClosed() || !startedOnline) return true
        const active = this.deps.currentSession()
        return !active?.open && !this.deps.isTaking()
      },
      signal,
      bypassBackoff: options?.bypassBackoff,
      timeoutMs: options?.timeoutMs,
    })
    return { transport }
  }
}
