// The remote host's process, whatever runs it: main's messages in over the control channel, the
// host's out. While remote access is on it serves devices, each connection a transport handed
// over or taken by the direct listener; in the desktop app it also connects to other hosts as a
// device. index.ts runs it in Electron's utility process, node-main.ts under Node.js.

import os from 'node:os'
import path from 'node:path'
import type { DaemonDelegationMode } from '@shared/account-api'
import type {
  AdminAnswer,
  DaemonClientMeta,
  DelegateDaemonAnswer,
  HostActivitySnapshot,
  MainToRemoteHost,
  OwnRelayInit,
  OwnRelayStatus,
  RemoteHostStatus,
  RemoteHostToMain,
  RemoteSyncHandoffResult,
  RemoteSyncPeerNotificationWire,
} from '@shared/host-control'
import type { SyncPeerChangeNotification } from '@shared/config-sync'
import { isBrowserForward, isBrowserForwardPort } from '@shared/browser'
import { setLocale, t } from '@shared/hosts-text'
import { isLocale } from '@shared/locale'
import { writeLog } from '@shared/log/process-log'
import type { FromHosts } from '@shared/host-sessions'
import type { ControlChannel, PortChannel } from '@shared/port-channel'
import { DirectWindowEvents } from './window-events'
import { isPortError, PortRequestError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import { DEVICE_ID, deviceId, type PairedDevice, type PortDevice } from '@shared/remote/device'
import type { InboxOffer } from '@shared/remote/inbox'
import type { MuxStream } from '@shared/remote/stream-mux'
import { isHostAdminEvent, type HostAdminMethod } from '@shared/remote/host-admin'
import { isAccountId, type WelcomeDaemonClientInfo } from '@shared/remote/protocol'
import { importKeyPair } from '@shared/remote/noise'
import type { PeerSystem, RtcFactory } from '@shared/remote/p2p'
import {
  isHostRelayRoute,
  isWslStartupMode,
  parseSshAddress,
  parseSshManageAction,
  parseWslDistroName,
  parseWslManageAction,
  type SshManageResult,
  type WslManageResult,
} from '@shared/remote/hosts'
import { parsePairingLink } from '@shared/remote/pairing'
import { PUSH_URL } from '@shared/remote/push'
import {
  parseApprover,
  parsePairGroup,
  parseReverseHost,
  type DiscoveredHosts,
  type ReverseGrant,
  type ReverseHost,
} from '@shared/remote/discovery'
import { isAccessKey, ownRelayProblem } from '@shared/remote/own-relay'
import {
  MAX_ENABLED_OWN_RELAYS,
  WEB_FEATURE,
  hostOwnRelays,
  hostProfile,
  importRelayKey,
  isOwnRelayId,
  isRelayHostId,
  isRelayRoutingMode,
  parseAccountRelayGroups,
  parseRelayInfo,
  relayHostId,
  relayInfoPath,
  relayOrigin,
  relayTokenFamily,
  relayTokenGroups,
  type HostRelay,
  type OwnRelayEndpoint,
  type RelayGroup,
  type RelayPolicy,
  type RelayRoutingMode,
} from '@shared/remote/relay'
import { RelayHost, type RelayStatus } from '@shared/remote/relay-host'
import {
  REGION_KEYS_ENV,
  parseRelayPreference,
  regionKeys,
  serializeRelayPreference,
  type RelayOwnEntry,
} from '@shared/remote/relay-regions'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import {
  DEFAULT_REMOTE_INBOX_SETTINGS,
  isValidInboxMinFreeBytes,
  type DirectSettings,
  type RemoteInboxSettings,
} from '@shared/settings'
import { isValidForwardPort } from '@shared/remote/user-forwards'
import type { LogFn } from '../agent-host/storage'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter, type OpenDataStreamOptions } from './data-lane'
import {
  bridgeRemoteDesktopDataLane,
  type OpenRemoteDesktopLanePort,
} from './device-remote-desktop'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { DirectListener } from './direct'
import {
  HostFileTransferService,
  probeRemoteFileTarget,
  pullRemoteArchiveToPath,
  pullRemoteFileToPath,
  pushLocalFileToRemote,
} from './file-transfer'
import { PluginForwardsManager } from './plugin-forwards'
import { HostStore, uniqueAddresses } from './hosts'
import { HostInboxService } from './inbox'
import { LoopbackListener } from './loopback'
import { installNodeRemoteRuntime } from './node-channel'
import {
  DeviceNotifications,
  parseAttention,
  parseHostActivity,
  parseWaiting,
} from './notifications'
import { webPushStoreKey } from './web-push'
import type {
  RemoteDesktopBinaryViewerOpenParams,
  RemoteDesktopViewerInbound,
} from '@shared/remote-desktop'
import { PairingCodes } from './pairing'
import { loadPeers } from './peers'
import {
  attachPluginStreamBus,
  type PluginPermissionChecker,
  type PluginStreamBus,
} from './plugin-stream-bus'
import { PluginRemoteBridge } from './plugin-remote'
import { attachRemoteDesktopViewerPort } from './rd-viewer-bridge'
import { jsonOf, openRelaySocket, readRelayInfo, relayRequest } from './relay-net'
import { RemoteRegions } from './relay-regions'
import { RelaySwitch } from './relay-switch'
import { RemoteServer } from './server'
import { StunPool } from './stun-probe'
import {
  SyncRelayService,
  type SyncKeyHandoffConfirmRequest,
  type SyncRelayServiceOptions,
} from './sync-relay'
import { clearUploads } from './uploads'
import { discoverRemoteLoopbackPorts, UserForwardsService } from './user-forwards'

/** How long an owner's call may wait for the parent, which may reach the network for it. */
const ADMIN_TIMEOUT_MS = 60_000

/** 向父进程请求代签发 daemon 凭证的超时时间。 */
const DELEGATE_DAEMON_TIMEOUT_MS = 30_000

/** How long reading a relay's region list may take. */
const RELAY_INFO_TIMEOUT_MS = 15_000

/** How long each read of the account's hosts on a relay may take. */
const RELAY_HOSTS_TIMEOUT_MS = 8_000
/** How long a move waits for the devices on the old relay to have what was sent them. */
const RELAY_MOVE_FLUSH_MS = 2_000

async function fetchRelayInfo(url: string, pin?: string): Promise<unknown> {
  const response = await relayRequest(url, {
    ...(pin ? { pin } : {}),
    timeoutMs: RELAY_INFO_TIMEOUT_MS,
  })
  if (response.status !== 200) throw new Error(`it answered ${response.status}`)
  return jsonOf(response.text)
}

/** Reads JSON from a relay, with the relay's token as a bearer token and optional cert pin. */
async function fetchRelayJson(
  url: string,
  token?: string,
  pin?: string,
): Promise<{ status: number; body: unknown }> {
  const response = await relayRequest(url, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(pin ? { pin } : {}),
    timeoutMs: RELAY_HOSTS_TIMEOUT_MS,
  })
  return { status: response.status, body: jsonOf(response.text) }
}

export interface RemoteHostDeps {
  /** A port to the agent host for a device's session, or null while the agent host is down. */
  openAgentPort(device: PortDevice): Promise<PortChannel | null>
  /**
   * A port to the terminal host for a device's terminals, or null while devices may not use it or
   * it cannot run.
   */
  openTerminalPort(device: PortDevice): Promise<PortChannel | null>
  /** A port to the device host for a device's mobile devices, or null while it cannot run. */
  openDevicePort?(device: PortDevice): Promise<PortChannel | null>
  /** A port to the Remote Desktop host service in main, or null where unsupported. */
  openRemoteDesktopPort?(
    device: PortDevice,
    via: 'direct' | 'p2p' | 'relay',
  ): Promise<PortChannel | null>
  /** A binary Data Lane bridge port to main for `sh.kettu.remote-desktop` (`rd/control`, `rd/video`). */
  openRemoteDesktopLanePort?: OpenRemoteDesktopLanePort
  /** A port to main for a host's device session; only the desktop app has one. */
  openMainPort?(hostId: string): Promise<PortChannel | null>
  /** 可选覆盖：是否允许已配对设备使用受控端口转发与端口发现（默认开启）。 */
  allowUserForwards?(): boolean
  /** 可选覆盖：是否允许已配对设备转发局域网内非回环地址（默认关闭）。 */
  allowLanForwards?(): boolean
  /** 可选回调：判断本机回环端口是否属于 Kettu 内部屏蔽端口（如内部 MCP 服务端口）。 */
  isBlockedForwardPort?(port: number): boolean
  /** 可选覆盖：实时返回主机流式文件收件箱配置。 */
  inboxConfig?(): RemoteInboxSettings
  /** 可选钩子：当收件箱开启 `requireConfirm` 时请求本机主人显式确认。 */
  confirmInboxOffer?(offer: InboxOffer, device: PairedDevice, signal: AbortSignal): Promise<boolean>
  /** 可选钩子：在经 Noise 数据面交接同步主密钥前请求源主机主人显式确认。 */
  confirmSyncKeyHandoff?(request: SyncKeyHandoffConfirmRequest): Promise<boolean>
  /** 可选钩子：读取当前账号已初始化的同步主密钥（仅在主人显式确认后调用）。 */
  getSyncMasterKey?(accountId: string): Promise<Uint8Array | null>
  /** 可选回调：目标主机收到并验签通过 Push 模式同步主密钥信封时触发。 */
  onSyncKeyHandoffReceived?: SyncRelayServiceOptions['onKeyHandoffReceived']
  /** 可选钩子：校验插件启停状态与权限；缺省时采用 fail-closed 策略拒绝全部插件权限。 */
  pluginPermissions?: PluginPermissionChecker
}

export interface StartedRemoteHost {
  /**
   * A device's connection; it is answered once the host has started, and closed if it never was
   * or does not serve devices.
   */
  accept(transport: Transport): void
  /** 注册一个桌面窗口的远端事件直连端口。 */
  connectWindow(windowId: number, port: PortChannel<FromHosts>): void
  /** 将一个桌面窗口的二进制远程桌面观看端口直接桥接到目标主机的 `rd/control` + `rd/video` 数据面。 */
  openRemoteDesktopViewer(
    hostId: string,
    params: RemoteDesktopBinaryViewerOpenParams | undefined,
    port: PortChannel<RemoteDesktopViewerInbound>,
  ): void
  /** 主机侧持久化数据面流路由器（跨 `serve` 重启保留已注册的核心服务与插件处理器）。 */
  readonly dataLaneRouter: DataLaneRouter
  /** 主机侧受控回环端口转发与只读端口发现服务（core:forward / core:ports）。 */
  readonly userForwards: UserForwardsService
  /** 主机内置流式文件收件箱服务（core:inbox）。 */
  readonly inbox: HostInboxService
  /** 主机内置双向文件/目录流式传输服务（core:file-transfer）。 */
  readonly fileTransfer: HostFileTransferService
  /** 在线配置同步热推与 Noise 通道密钥交接服务（core:sync）。 */
  readonly syncRelay: SyncRelayService
  /** 主机与客户端统一的插件流总线（Tier 2 消息通道与 Tier 3 原生二进制套接字桥接）。 */
  readonly pluginStreamBus: PluginStreamBus
  /** 插件远程数据原语协调桥（权限表、插件隧道与 Tier 2 入站消息路由）。 */
  readonly pluginRemote: PluginRemoteBridge
  /** 作为客户端按需向目标已配对主机打开独立数据面逻辑流。 */
  openDataStream(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ): Promise<MuxStream>
}

interface Serving {
  /** This computer's host ID (`deviceId(server.options.staticKey.publicKey)`). */
  hostId: string
  server: RemoteServer
  direct: DirectListener
  /** Paid official-tier Kettu relay switch (never falls back to `main`). */
  officialSwitch: RelaySwitch
  /** Free community-tier + fallback main Kettu relay switch. */
  communitySwitch: RelaySwitch
  /** Independent hot-standby switches for enabled self-hosted relays, keyed by entry id. */
  ownSwitches: Map<string, { target: string; switch: RelaySwitch }>
  /** Syncs `ownSwitches` with current `ownRelays` without touching unaffected sockets. */
  syncOwnSwitches(): void
  /** The host's id on the relays, null without its key. */
  relayId: string | null
  /** Under the daemon, the channels through SSH. */
  loopback: LoopbackListener | null
  /** The devices' notifications, with the host's key; null without one. */
  notifications: DeviceNotifications | null
  /** Requests from devices of the account to be added. */
  discovery: DiscoveryRequests
  /** What this serving instance's switches were configured for, and its serialized relay moves. */
  officialFor: string
  communityFor: string
  ownFor: string
  policyFor: string
  relayMoves: Promise<void>
  /** Aborted synchronously when `stopServing` starts to cancel in-flight relay move flushes. */
  stopController: AbortController
  /** True once `stopServing` has started for this instance. */
  readonly stopped: boolean
  /** Marks this instance permanently stopped and aborts in-flight relay move waits. */
  markStopped(): void
  /** This computer as a host another one keeps, while it serves through the Kettu relay. */
  ownHost(): ReverseHost | null
  /** Sends the first status and every change after it. */
  report(): void
}

interface ServeOptions {
  privateKey: string
  plainTextKey: boolean
  direct?: DirectSettings
  relayKey?: string
}

export interface BuildHostRelayInput {
  relayId: string | null
  cloudUrls: string[]
  ownEndpoints: OwnRelayEndpoint[]
  groups: RelayGroup[]
  officialEnabled: boolean
  communityEnabled: boolean
  ownRelayCount: number
  relayMode: RelayRoutingMode
  policy: RelayPolicy
  /** When true, keeps binary pairing payloads on v2/v3/v4 whenever v5 is not required. */
  forPairing?: boolean
}

/**
 * Builds the `HostRelay` payload for JSON welcomes/`relay.moved` (`forPairing: false`) or binary
 * pairing codes (`forPairing: true`). Keeps returning a valid `HostRelay` whenever cloud groups
 * are active even if `cloudUrls` is empty (e.g., bare-IP pinned official nodes).
 */
export function buildHostRelayPayload(input: BuildHostRelayInput): HostRelay | null {
  const {
    relayId,
    cloudUrls,
    ownEndpoints,
    groups,
    officialEnabled,
    communityEnabled,
    ownRelayCount,
    relayMode,
    policy,
    forPairing = false,
  } = input
  if (!relayId) return null
  const cloudUsable = groups.length > 0
  const primaryOwn = ownEndpoints[0]
  if (!officialEnabled && !communityEnabled && ownEndpoints.length === 0) return null
  const isLegacySimple =
    !officialEnabled &&
    ownRelayCount < 2 &&
    (communityEnabled && ownRelayCount === 1 ? relayMode === 'auto' : relayMode === 'priority')
  const includeExtended = forPairing ? officialEnabled || ownRelayCount >= 2 : !isLegacySimple
  // Expose own relay in `urls` only when no cloud relay is usable and there is a single
  // legacy own relay so older clients never send Kettu tokens to a self-hosted endpoint.
  if (!cloudUsable && primaryOwn) {
    if (!includeExtended && ownEndpoints.length === 1) {
      return {
        id: relayId,
        urls: [primaryOwn.url],
        ...(primaryOwn.pin ? { pin: primaryOwn.pin } : {}),
        own: primaryOwn,
      }
    }
    return {
      id: relayId,
      urls: [],
      own: primaryOwn,
      owns: ownEndpoints,
      groups: [],
      policy,
    }
  }
  if (cloudUsable) {
    return {
      id: relayId,
      urls: cloudUrls,
      ...(primaryOwn ? { own: primaryOwn } : {}),
      ...(ownEndpoints.length > 0 && (includeExtended || ownEndpoints.length > 1)
        ? { owns: ownEndpoints }
        : {}),
      ...(includeExtended ? { groups, policy } : {}),
    }
  }
  return null
}

type Init = Extract<MainToRemoteHost, { type: 'remote-host:init' }>

export function startRemoteHost(
  control: ControlChannel<MainToRemoteHost, RemoteHostToMain>,
  deps: RemoteHostDeps,
): StartedRemoteHost {
  installNodeRemoteRuntime()
  const send = (message: RemoteHostToMain): void => control.send(message)
  const log: LogFn = (level, message) => writeLog(level, 'host', message)
  let running: Promise<void> | null = null
  let init: Init | null = null
  // Serving starts and stops in the order main asks, each after the one before.
  let serving: Promise<Serving | null> = Promise.resolve(null)
  let client: HostClient | null = null
  let clientDeviceId: string | null = null
  let rtcFactory: RtcFactory | null = null
  const peersReady = loadPeers(log).then((factory) => {
    rtcFactory = factory
  })
  let cloudAllowed = true
  const stunPool = new StunPool({
    factory: () => rtcFactory,
    cloudAllowed: () => cloudAllowed,
    ownRelays: () => {
      const refs = ownRelays.map((entry) => ({ url: entry.url, pin: entry.pin }))
      if (client && relayUrl) {
        for (const host of client.list()) {
          if (!host.relay) continue
          for (const own of hostOwnRelays(host.relay, relayUrl)) {
            refs.push({ url: own.url, pin: own.pin ?? null })
          }
        }
      }
      return refs
    },
    fetchOwnInfo: (url, pin) => readRelayInfo(url, pin),
    signedStun: () => regions?.stun() ?? [],
    signedList: () => regions?.signedList() ?? null,
    ingestSignedList: async (list) => (regions ? regions.ingestSignedList(list) : false),
    onChanged: () => {
      live?.server.options.changed()
      client?.relayNodesChanged()
    },
  })
  const peerSystem = (): PeerSystem | null => stunPool.peerSystem()
  const dataLaneRouter = new DataLaneRouter()
  const windowEvents = new DirectWindowEvents({
    forwardRequest: (hostId, message) => client?.sendDirectRequest(hostId, message) ?? false,
  })
  let hostName = ''
  let systemName = ''
  // 已配对设备默认允许使用终端，握手时始终向客户端同步该状态
  let terminal = true
  // 受控回环端口转发默认开启（可由主机或已配对设备关闭）；局域网转发默认关闭；屏蔽端口默认拦截内部直连/SSH 监听与注入的 MCP 端口。
  let allowUserForwards = true
  let allowLanForwards = false
  let inboxConfig: RemoteInboxSettings = { ...DEFAULT_REMOTE_INBOX_SETTINGS }
  const blockedForwardPorts = new Set<number>()
  // Cloud relay pools (official + community) and self-hosted relays run independently in
  // hot-standby mode. Each self-hosted relay uses ONLY its own isolated access key.
  let relayUrl: string | null = null
  let officialEnabled = false
  let communityEnabled = false
  let relayGroupsFromMain: RelayGroup[] | null = null
  let relayMode: RelayRoutingMode = 'priority'
  let relayOrder: string[] = ['official', 'community']
  let relayRegions: string[] | null = null
  let relayPreference = 'auto'
  let relayToken: string | null = null
  let relayOnlyToken: string | null = null
  /** What cloud relays get: the relay token, or the access token where they take no other. */
  const relayCredential = (): string | null =>
    relayToken === null ? null : (relayOnlyToken ?? relayToken)
  /** Effective cloud relay groups entitled by the signed-in account. */
  const effectiveRelayGroups = (): RelayGroup[] => {
    if (relayToken === null) return []
    if (relayGroupsFromMain !== null) return relayGroupsFromMain
    return relayTokenGroups(relayOnlyToken) ?? ['community']
  }
  const anyCloudEnabled = (): boolean => officialEnabled || communityEnabled
  const officialPoolActive = (): boolean =>
    officialEnabled &&
    relayUrl !== null &&
    relayCredential() !== null &&
    effectiveRelayGroups().includes('official')
  const communityPoolActive = (): boolean =>
    communityEnabled && relayUrl !== null && relayCredential() !== null
  const anyCloudActive = (): boolean => officialPoolActive() || communityPoolActive()
  /** Tells the parent when a cloud relay refuses the current credential (4401). */
  const reportRelayUnauthorized = (token: string): void => {
    if (token.length === 0 || token !== relayCredential()) return
    send({ type: 'remote-host:relay-unauthorized', token })
  }
  /** This host's signed-in client id (`token_family.id`), from its current relay token. */
  const hostClientId = (): string | null =>
    account === null || relayToken === null ? null : relayTokenFamily(relayOnlyToken)
  // Self-hosted relays (up to MAX_ENABLED_OWN_RELAYS) run independently alongside or instead of cloud relays.
  let ownRelays: OwnRelayInit[] = []
  const ownInfoMap = new Map<
    string,
    { version: string | null; web: boolean; features?: string[] }
  >()
  const ownInfoKey = (own: OwnRelayInit): string =>
    `${own.id ?? 'default'}\0${own.url}\0${own.pin ?? ''}`
  const ownTargetKey = (own: OwnRelayInit): string =>
    JSON.stringify({ id: own.id ?? 'default', url: own.url, pin: own.pin, key: own.key })
  const officialTarget = (): string => JSON.stringify(officialPoolActive() ? relayUrl : null)
  const communityTarget = (): string => JSON.stringify(communityPoolActive() ? relayUrl : null)
  const ownTargets = (): string =>
    JSON.stringify(
      ownRelays.map((entry) => ({ id: entry.id, url: entry.url, pin: entry.pin, key: entry.key })),
    )
  const policyTarget = (): string => JSON.stringify({ mode: relayMode, order: relayOrder })
  /** One own relay entry as main sent it, null when invalid. */
  const ownOf = (value: unknown, fallbackId = 'default'): OwnRelayInit | null => {
    const { id, name, url, pin, key } = (value ?? {}) as Record<string, unknown>
    if (typeof url !== 'string' || ownRelayProblem(url) !== null || !isAccessKey(key)) return null
    const resolvedId = typeof id === 'string' && isOwnRelayId(id) ? id : fallbackId
    const resolvedName = typeof name === 'string' && name.trim().length > 0 ? name.trim() : null
    return {
      id: resolvedId,
      name: resolvedName,
      url,
      pin: typeof pin === 'string' ? pin : null,
      key,
    }
  }
  const parseOwnRelayList = (owns: unknown, own: unknown): OwnRelayInit[] => {
    const out: OwnRelayInit[] = []
    const seenIds = new Set<string>()
    const seenUrls = new Set<string>()
    const add = (entry: OwnRelayInit | null): void => {
      if (!entry || out.length >= MAX_ENABLED_OWN_RELAYS) return
      const id = entry.id ?? 'default'
      if (seenIds.has(id) || seenUrls.has(entry.url)) return
      seenIds.add(id)
      seenUrls.add(entry.url)
      out.push({ ...entry, id })
    }
    if (Array.isArray(owns)) {
      owns.forEach((raw, idx) => add(ownOf(raw, idx === 0 ? 'default' : `own-${idx + 1}`)))
    } else if (own !== undefined && own !== null) {
      add(ownOf(own, 'default'))
    }
    return out
  }
  const orderedOwnRelays = (): OwnRelayInit[] => {
    if (ownRelays.length <= 1) return [...ownRelays]
    const byId = new Map(ownRelays.map((entry) => [entry.id ?? 'default', entry]))
    const ordered: OwnRelayInit[] = []
    const seen = new Set<string>()
    for (const slot of relayOrder) {
      if (!slot.startsWith('own:')) continue
      const id = slot.slice(4)
      const entry = byId.get(id)
      if (!entry || seen.has(id)) continue
      seen.add(id)
      ordered.push(entry)
    }
    for (const entry of ownRelays) {
      const id = entry.id ?? 'default'
      if (seen.has(id)) continue
      seen.add(id)
      ordered.push(entry)
    }
    return ordered
  }
  /** Translates local `relayOrder` slot IDs (`'own:<id>'`) into wire slots (`'own:<origin>'`). */
  const wirePolicy = (): RelayPolicy => {
    const byId = new Map(ownRelays.map((entry) => [entry.id ?? 'default', entry]))
    const order: string[] = []
    const addSlot = (slot: string): void => {
      if (!order.includes(slot)) order.push(slot)
    }
    for (const slot of relayOrder) {
      if (slot === 'official') {
        if (officialEnabled) addSlot('official')
      } else if (slot === 'community') {
        if (communityEnabled) addSlot('community')
      } else if (slot.startsWith('own:')) {
        const entry = byId.get(slot.slice(4))
        if (entry) addSlot(`own:${entry.url}`)
      }
    }
    if (officialEnabled) addSlot('official')
    if (communityEnabled) addSlot('community')
    for (const entry of ownRelays) addSlot(`own:${entry.url}`)
    return { mode: relayMode, order }
  }
  const activeCloudGroups = (): RelayGroup[] => {
    const groups: RelayGroup[] = []
    if (officialPoolActive()) groups.push('official')
    if (communityPoolActive()) groups.push('community')
    return groups
  }
  // The region list, the host's regions, this computer's leg to each and the day's report.
  let regions: RemoteRegions | null = null
  // What serves devices now, for the regions to reach.
  let live: Serving | null = null
  const isLiveServing = (current: Serving): boolean => !current.stopped && live === current
  let hostRelayId: string | null = null
  // Serialized snapshot last sent in `remote-host:hosts`, to skip no-op relay-node broadcasts.
  let lastRelayNodesKey = ''
  /** Pushes an updated client relay-node snapshot when shared official relay RTTs changed. */
  const notifyRelayNodes = (force = false): void => {
    if (!client) return
    if (!force && JSON.stringify(client.relayNodes()) === lastRelayNodesKey) return
    client.relayNodesChanged()
  }
  // The push gateway, what waits for the user now and whether they are at the desktop app, which
  // a server starting later begins with.
  let pushUrl = PUSH_URL
  let waiting: Record<string, string[]> = {}
  let liveActivity: HostActivitySnapshot | null = null
  let present: boolean | null = null
  // Outbound patch pace (ms) requested from connected remote hosts when all desktop windows are hidden.
  let clientPaceMs = 0
  // Whether devices of the account find this host on the relay, while it is signed in to it.
  let discoverable = false
  // The Kettu account this computer is signed in to, as a host and as a device alike.
  let account: string | null = null
  // 仅 daemon 主机在 init 中传入的静态系统与用户元数据。
  let daemonInfo: DaemonClientMeta | null = null
  const adminCalls = new Map<number, (answer: AdminAnswer) => void>()
  let nextAdminCall = 1
  const delegateCalls = new Map<number, (answer: DelegateDaemonAnswer) => void>()
  let nextDelegateCall = 1
  // 入站同步主密钥交接确认挂起表与一次性临时主密钥槽（用完即删，避免常驻子进程内存）
  const handoffConfirms = new Map<
    number,
    (answer: { approved: boolean; masterKeyBase64?: string }) => void
  >()
  let nextHandoffConfirmId = 1
  const pendingHandoffKeys = new Map<string, Uint8Array>()

  const toWireNotification = (
    notification: SyncPeerChangeNotification,
  ): RemoteSyncPeerNotificationWire => ({
    accountId: notification.accountId,
    sourceDeviceId: notification.sourceDeviceId,
    vaultGeneration: notification.vaultGeneration,
    sentAt: notification.sentAt,
    changes: notification.changes.map((entry) => ({
      domain: entry.domain,
      itemId: entry.itemId,
      revision: entry.revision,
      deleted: entry.deleted,
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
      ...(entry.schemaVersion !== undefined ? { schemaVersion: entry.schemaVersion } : {}),
      ...(entry.ciphertext !== undefined
        ? { ciphertextBase64: Buffer.from(entry.ciphertext).toString('base64') }
        : {}),
      updatedAt: entry.updatedAt,
    })),
  })

  const fromWireNotification = (
    wire: RemoteSyncPeerNotificationWire,
  ): SyncPeerChangeNotification => ({
    accountId: wire.accountId,
    sourceDeviceId: wire.sourceDeviceId,
    vaultGeneration: wire.vaultGeneration,
    sentAt: wire.sentAt,
    changes: wire.changes.map((entry) => ({
      domain: entry.domain,
      itemId: entry.itemId,
      revision: entry.revision,
      deleted: entry.deleted,
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
      ...(entry.schemaVersion !== undefined ? { schemaVersion: entry.schemaVersion } : {}),
      ...(entry.ciphertextBase64 !== undefined
        ? { ciphertext: new Uint8Array(Buffer.from(entry.ciphertextBase64, 'base64')) }
        : {}),
      updatedAt: entry.updatedAt,
    })),
  })

  const confirmSyncHandoffViaMain = (request: SyncKeyHandoffConfirmRequest): Promise<boolean> => {
    const confirmId = nextHandoffConfirmId++
    const createdAt = Date.now()
    const expiresAt = createdAt + 60_000
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        handoffConfirms.delete(confirmId)
        resolve(false)
      }, 60_000)
      timer.unref?.()
      handoffConfirms.set(confirmId, (answer) => {
        clearTimeout(timer)
        handoffConfirms.delete(confirmId)
        if (answer.approved && typeof answer.masterKeyBase64 === 'string') {
          const decoded = Buffer.from(answer.masterKeyBase64, 'base64')
          if (decoded.length === 32) {
            pendingHandoffKeys.set(request.accountId, new Uint8Array(decoded))
            resolve(true)
            return
          }
        }
        resolve(false)
      })
      send({
        type: 'remote-host:sync-handoff-confirm',
        prompt: {
          confirmId,
          accountId: request.accountId,
          targetDeviceId: request.targetDeviceId,
          requestingDeviceId: request.requestingDevice?.id ?? request.targetDeviceId,
          requestingDeviceName: request.requestingDevice?.name ?? request.targetDeviceId,
          via: request.via ?? 'relay',
          sasCode: request.sasCode ?? '000 000',
          createdAt,
          expiresAt,
        },
      })
    })
  }

  const openDataStream = async (
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ): Promise<MuxStream> => {
    if (running) await running
    if (!client) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Host client is not enabled for outbound data streams',
      })
    }
    return client.openDataStream(hostId, target, meta, options)
  }

  const normalizeInboxConfig = (raw: unknown): RemoteInboxSettings => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ...DEFAULT_REMOTE_INBOX_SETTINGS }
    }
    const candidate = raw as Record<string, unknown>
    return {
      dir:
        typeof candidate.dir === 'string' &&
        candidate.dir.length > 0 &&
        !candidate.dir.includes('\0')
          ? candidate.dir
          : null,
      requireConfirm: candidate.requireConfirm === true,
      minFreeBytes: isValidInboxMinFreeBytes(candidate.minFreeBytes)
        ? candidate.minFreeBytes
        : DEFAULT_REMOTE_INBOX_SETTINGS.minFreeBytes,
    }
  }

  const isBlockedForwardPort = (port: number): boolean => {
    const directStatus = live?.direct.status
    if (directStatus?.state === 'listening' && directStatus.port === port) return true
    if (live?.loopback?.port === port) return true
    if (blockedForwardPorts.has(port)) return true
    return deps.isBlockedForwardPort?.(port) === true
  }

  const BUILTIN_TUNNEL_OWNER = 'kettu.builtin'
  const activeTransfers = new Map<string, AbortController>()
  let pluginRemote: PluginRemoteBridge | null = null
  const clientForwards = new PluginForwardsManager({
    openDataStream,
    isBlockedLocalPort: isBlockedForwardPort,
    pluginNameOf: () => 'Kettu',
    viaOfHost: (hostId) => {
      const entry = client?.list().find((host) => host.id === hostId)
      return entry?.connection.state === 'online' && 'address' in entry.connection
        ? 'direct'
        : 'relay'
    },
    onChanged: () => {
      emitUserForwardsChanged()
    },
    log,
  })
  const emitUserForwardsChanged = (): void => {
    send({
      type: 'remote-host:user-forwards-changed',
      tunnels: [
        ...userForwards.listActive(),
        ...clientForwards.listActiveAsUserForwards(),
        ...(pluginRemote?.listActiveTunnels() ?? []),
      ],
    })
  }

  const userForwards = new UserForwardsService({
    allowUserForwards: () => deps.allowUserForwards?.() ?? allowUserForwards,
    allowLanForwards: () => deps.allowLanForwards?.() ?? allowLanForwards,
    isBlockedPort: isBlockedForwardPort,
    onChanged: () => {
      emitUserForwardsChanged()
    },
    log,
  })
  const fileTransfer = new HostFileTransferService({
    getInboxConfig: () => deps.inboxConfig?.() ?? inboxConfig,
    ...(deps.confirmInboxOffer ? { requestConfirmation: deps.confirmInboxOffer } : {}),
    log,
  })
  const inbox = new HostInboxService({
    getConfig: () => deps.inboxConfig?.() ?? inboxConfig,
    ...(deps.confirmInboxOffer ? { requestConfirmation: deps.confirmInboxOffer } : {}),
    onReceived: (event) => {
      send({
        type: 'remote-host:inbox-received',
        item: {
          transferId: event.offer.transferId,
          filename: event.savedName,
          savedPath: event.savedPath,
          sizeBytes: event.bytesWritten,
          deviceId: event.device.id,
          deviceName: event.device.name || event.device.id,
          receivedAt: Date.now(),
          sha256Verified: true,
        },
      })
    },
    log,
  })
  const syncRelay = new SyncRelayService({
    openDataStream,
    listPeerHostIds: () =>
      (client?.list() ?? [])
        .filter((host) => host.connection.state === 'online')
        .map((host) => host.id),
    getAccountId: () => account,
    getLocalDeviceId: () => live?.relayId ?? (hostName || systemName || null),
    getMasterKey: async (accountId) => {
      if (deps.getSyncMasterKey) return deps.getSyncMasterKey(accountId)
      const oneTime = pendingHandoffKeys.get(accountId) ?? null
      pendingHandoffKeys.delete(accountId)
      return oneTime
    },
    confirmKeyHandoff: deps.confirmSyncKeyHandoff ?? confirmSyncHandoffViaMain,
    ...(deps.onSyncKeyHandoffReceived
      ? { onKeyHandoffReceived: deps.onSyncKeyHandoffReceived }
      : {}),
    log,
  })
  syncRelay.peerNotifier.subscribe((notification) => {
    send({
      type: 'remote-host:sync-peer-notify',
      notification: toWireNotification(notification),
    })
  })

  // 构建插件远程数据原语协调桥，为 PluginStreamBus 提供实时权限检查并托管插件隧道与 Tier 2 入站消息
  const remoteBridge = new PluginRemoteBridge({
    openDataStream,
    ...(deps.pluginPermissions ? { externalPermissions: deps.pluginPermissions } : {}),
    getOwnHostIdentity: () =>
      live ? { hostId: live.hostId, keyPair: live.server.options.staticKey } : null,
    getOwnDeviceId: () => clientDeviceId,
    listKnownHosts: () => client?.list() ?? [],
    getInboxSnapshot: () => ({
      resolvedDir: inbox.getResolvedDir(),
      config: deps.inboxConfig?.() ?? inboxConfig,
      recent: inbox.listRecent(),
    }),
    isBlockedLocalPort: isBlockedForwardPort,
    viaOfHost: (hostId) => {
      const entry = client?.list().find((host) => host.id === hostId)
      return entry?.connection.state === 'online' && 'address' in entry.connection
        ? 'direct'
        : 'relay'
    },
    onForwardsChanged: () => {
      emitUserForwardsChanged()
    },
    onRemoteMessage: (msg) => {
      send({
        type: 'remote-host:plugin-remote-message',
        pluginId: msg.pluginId,
        fromHostId: msg.fromHostId,
        channel: msg.channel,
        payload: msg.payload,
      })
    },
    log,
  })
  pluginRemote = remoteBridge

  // 将核心数据面服务与插件流总线挂载至持久化 DataLaneRouter，跨 serve 重启保持有效
  userForwards.register(dataLaneRouter)
  inbox.register(dataLaneRouter)
  fileTransfer.register(dataLaneRouter)
  syncRelay.register(dataLaneRouter)
  if (deps.openRemoteDesktopLanePort) {
    bridgeRemoteDesktopDataLane(dataLaneRouter, deps.openRemoteDesktopLanePort, log)
  }
  const pluginStreamBus = attachPluginStreamBus(dataLaneRouter, {
    openDataStream,
    permissions: remoteBridge.permissions,
    listPairedHosts: () =>
      (client?.list() ?? []).filter(
        (host) =>
          !(host.connection.state === 'stopped' && host.connection.reason === 'other_account'),
      ),
    log,
  })
  remoteBridge.attachBus(pluginStreamBus)

  /** 向父进程请求为未登录 daemon 代签发独立凭证，超时后按失败返回。 */
  function delegateDaemon(
    clientInfo: WelcomeDaemonClientInfo,
    mode: DaemonDelegationMode,
  ): Promise<DelegateDaemonAnswer> {
    const requestId = nextDelegateCall++
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => finish({ ok: false, reason: 'network' }),
        DELEGATE_DAEMON_TIMEOUT_MS,
      )
      const finish = (answer: DelegateDaemonAnswer): void => {
        clearTimeout(timer)
        delegateCalls.delete(requestId)
        resolve(answer)
      }
      delegateCalls.set(requestId, finish)
      send({ type: 'remote-host:delegate-daemon', requestId, clientInfo, mode })
    })
  }

  /** Asks the parent to run an owner's call; answered with an error when it does not in time. */
  function admin(deviceId: string, method: HostAdminMethod, params: unknown): Promise<AdminAnswer> {
    const requestId = nextAdminCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const message = t('remote.hostSilent', { method })
        answer({ error: { code: 'internal', message } })
      }, ADMIN_TIMEOUT_MS)
      const answer = (reply: AdminAnswer): void => {
        clearTimeout(timer)
        adminCalls.delete(requestId)
        resolve(reply)
      }
      adminCalls.set(requestId, answer)
      send({ type: 'remote-host:admin-call', requestId, deviceId, method, params })
    })
  }

  async function serve(options: ServeOptions): Promise<Serving> {
    const { userDataPath, platform, appVersion } = init!
    await peersReady
    const staticKey = await importKeyPair(Buffer.from(options.privateKey, 'base64'))
    const hostId = await deviceId(staticKey.publicKey)
    const uploads = path.join(userDataPath, 'remote', 'uploads')
    const [devices, activity] = await Promise.all([
      DeviceStore.load(userDataPath, log),
      ActivityLog.load(userDataPath, log),
      // What a run before was sent and nobody claimed.
      clearUploads(uploads),
    ])
    const publicKey = Buffer.from(staticKey.publicKey).toString('base64')
    const relayKey = options.relayKey
      ? await importRelayKey(Buffer.from(options.relayKey, 'base64'))
      : null
    const relayId = relayKey ? await relayHostId(relayKey.publicKey) : null
    hostRelayId = relayId
    const activeOwnEndpoints = (): OwnRelayEndpoint[] => {
      const out: OwnRelayEndpoint[] = []
      for (const entry of orderedOwnRelays()) {
        const sw = ownSwitches.get(entry.id ?? 'default')?.switch
        if (!sw?.current) continue
        out.push({
          ...(entry.id ? { id: entry.id } : {}),
          ...(entry.name ? { name: entry.name } : {}),
          url: entry.url,
          ...(entry.pin ? { pin: entry.pin } : {}),
        })
      }
      return out
    }
    const collectActiveCloud = (): { cloudUrls: string[]; groups: RelayGroup[] } => {
      const cloudUrls: string[] = []
      const groups: RelayGroup[] = []
      const addUrl = (url: string): void => {
        if (!cloudUrls.includes(url)) cloudUrls.push(url)
      }
      if (officialPoolActive() && officialSwitch.current) {
        groups.push('official')
        for (const r of officialSwitch.current.relays) {
          if (!r.pin) addUrl(r.url)
        }
      }
      if (communityPoolActive() && communitySwitch.current) {
        groups.push('community')
        for (const r of communitySwitch.current.relays) {
          if (!r.pin) addUrl(r.url)
        }
      }
      return { cloudUrls, groups }
    }
    const buildHostRelay = (
      cloudUrls: string[],
      ownEndpoints: OwnRelayEndpoint[],
      groups: RelayGroup[],
      forPairing = false,
    ): HostRelay | null =>
      buildHostRelayPayload({
        relayId,
        cloudUrls,
        ownEndpoints,
        groups,
        officialEnabled,
        communityEnabled,
        ownRelayCount: ownRelays.length,
        relayMode,
        policy: wirePolicy(),
        forPairing,
      })
    // The host's relay while it uses it, for JSON welcomes and relay.moved: domain-only cloud
    // origins (bare-IP regions come via signed lists) plus enabled self-hosted relays and policy.
    const onRelay = (): HostRelay | null => {
      if (!relayId) return null
      const { cloudUrls, groups } = collectActiveCloud()
      return buildHostRelay(cloudUrls, activeOwnEndpoints(), groups, false)
    }
    // Binary pairing payload: emits v4 for community + single own regardless of relayMode so older
    // clients can decode and pair while welcome.relay and relay.own deliver policy after handshake.
    const pairingRelay = (): HostRelay | null => {
      if (!relayId) return null
      const { cloudUrls, groups } = collectActiveCloud()
      return buildHostRelay(cloudUrls, activeOwnEndpoints(), groups, true)
    }
    const discovery = new DiscoveryRequests({
      send: (event) => {
        send({ type: 'remote-host:discovery', event })
        notifications?.discoveryChanged(event)
      },
    })
    const pairing = new PairingCodes({
      hostKey: staticKey.publicKey,
      addresses: () => server.addresses,
      relay: pairingRelay,
      send: (codeId, state) => send({ type: 'remote-host:pairing', codeId, pairing: state }),
    })
    const allCloudLegs = (): (RelayStatus & { hostRtt: number | null })[] => {
      const seen = new Set<string>()
      const legs: (RelayStatus & { hostRtt: number | null })[] = []
      const pushFrom = (sw: RelaySwitch, group: RelayGroup): void => {
        if (!sw.current) return
        const byUrl = new Map(sw.current.status.map((item) => [item.url, item]))
        for (const leg of sw.current.legs()) {
          if (seen.has(leg.url)) continue
          seen.add(leg.url)
          const st = byUrl.get(leg.url)
          legs.push({
            id: leg.id,
            url: leg.url,
            ...(leg.name !== undefined ? { name: leg.name } : {}),
            ...(leg.names ? { names: leg.names } : {}),
            ...(leg.url !== relayUrl ? { group: leg.group ?? group } : {}),
            connection: st?.connection ?? { state: 'connecting' },
            ...(st?.rtt !== undefined ? { rtt: st.rtt } : {}),
            hostRtt: leg.hostRtt,
          })
        }
      }
      if (officialPoolActive()) pushFrom(officialSwitch, 'official')
      if (communityPoolActive()) pushFrom(communitySwitch, 'community')
      return legs
    }
    const status = (): RemoteHostStatus => {
      const officialActive = Boolean(officialSwitch.current && officialPoolActive())
      const communityActive = Boolean(communitySwitch.current && communityPoolActive())
      const officialRelays: RelayStatus[] = officialActive
        ? officialSwitch.current!.status.map((item) => ({ ...item, group: 'official' as const }))
        : []
      const communityRelays: RelayStatus[] = communityActive
        ? communitySwitch.current!.status.map((item) =>
            item.url === relayUrl ? item : { ...item, group: 'community' as const },
          )
        : []
      const combinedRelays: RelayStatus[] = []
      const seenRelayUrls = new Set<string>()
      for (const item of [...officialRelays, ...communityRelays]) {
        if (seenRelayUrls.has(item.url)) continue
        seenRelayUrls.add(item.url)
        combinedRelays.push(item)
      }
      const combinedLegs = allCloudLegs()
      const ownStatuses: OwnRelayStatus[] = []
      for (const entry of orderedOwnRelays()) {
        const sw = ownSwitches.get(entry.id ?? 'default')?.switch
        if (!sw?.current) continue
        const info = ownInfoMap.get(ownInfoKey(entry))
        ownStatuses.push({
          ...(entry.id ? { id: entry.id } : {}),
          name: entry.name ?? null,
          url: entry.url,
          pinned: entry.pin !== null,
          version: info?.version ?? null,
          web: info?.web ?? false,
          rtt: sw.current.legs()[0]?.hostRtt ?? null,
          ...(sw.current.status[0]?.connection
            ? { connection: sw.current.status[0].connection }
            : {}),
          ...(info?.features ? { features: info.features } : {}),
        })
      }
      const primaryOwn = ownStatuses[0]
      return {
        publicKey,
        plainTextKey: options.plainTextKey,
        devices: devices.list(),
        online: server.online(),
        sessions: server.sessionReports(),
        refused: server.refused,
        direct: direct.status,
        p2p: stunPool.diagnostics(),
        ...(loopback ? { sshPort: loopback.port } : {}),
        relays: combinedRelays,
        officialRelays,
        communityRelays,
        ...((officialActive || communityActive) && regions
          ? { availableRelays: regions.availableRegions(combinedRelays, combinedLegs) }
          : {}),
        ...(primaryOwn ? { ownRelay: primaryOwn } : {}),
        ownRelays: ownStatuses,
      }
    }
    let ready = false
    let stopped = false
    const stopController = new AbortController()
    const changed = (): void => {
      if (ready && !stopped) send({ type: 'remote-host:status', status: status() })
    }
    const server: RemoteServer = new RemoteServer({
      staticKey,
      devices,
      activity,
      pairing,
      discovery,
      host: {
        name: hostName,
        platform,
        version: appVersion,
        ...(systemName ? { systemName } : {}),
        ...(clientDeviceId ? { deviceId: clientDeviceId } : {}),
      },
      uploads,
      openAgentPort: (device) => deps.openAgentPort(device),
      terminal,
      openTerminalPort: (device) => deps.openTerminalPort(device),
      openDevicePort: (device) => deps.openDevicePort?.(device) ?? Promise.resolve(null),
      openRemoteDesktopPort: (device, via) =>
        deps.openRemoteDesktopPort?.(device, via) ?? Promise.resolve(null),
      admin,
      changed,
      log,
      dataLaneRouter,
      relay: onRelay,
      relayId: () => relayId,
      peers: peerSystem,
      reverseHosts: () => init?.reverseHosts === true && client !== null,
      ...(daemonInfo
        ? {
            daemon: () => ({
              // Pure self-hosted mode when at least one own relay is enabled and all cloud pools are off.
              ownRelayOnly: ownRelays.length > 0 && !anyCloudEnabled(),
              clientInfo: {
                kind: 'daemon' as const,
                name: (hostName || systemName || 'Kettu Daemon').slice(0, 100),
                os: daemonInfo!.os,
                arch: daemonInfo!.arch,
                version: appVersion,
                ...(daemonInfo!.user ? { user: daemonInfo!.user } : {}),
              },
            }),
          }
        : {}),
      joined: (device, via) => {
        const { id, name, platform } = device
        send({ type: 'remote-host:device-joined', device: { id, name, platform }, via })
        notifications?.deviceJoined(device)
      },
      account: () => account,
      clientId: hostClientId,
      regions: {
        offered: () => (anyCloudEnabled() ? (regions?.offered ?? false) : false),
        message: () =>
          anyCloudEnabled() ? (regions?.regionsMessage(allCloudLegs()) ?? null) : null,
        ownMessage: () => {
          const owns: RelayOwnEntry[] = []
          for (const entry of orderedOwnRelays()) {
            const sw = ownSwitches.get(entry.id ?? 'default')?.switch
            if (!sw?.current) continue
            const connected = sw.current.status[0]?.connection.state === 'connected'
            owns.push({
              ...(entry.id ? { id: entry.id } : {}),
              ...(entry.name ? { name: entry.name } : {}),
              url: entry.url,
              ...(entry.pin ? { pin: entry.pin } : {}),
              rtt: sw.current.legs()[0]?.hostRtt ?? null,
              connected,
            })
          }
          const primary = owns[0]
          const groups = activeCloudGroups()
          const policy = wirePolicy()
          return {
            type: 'relay.own',
            own: primary
              ? {
                  url: primary.url,
                  ...(primary.pin ? { pin: primary.pin } : {}),
                  rtt: primary.rtt,
                }
              : null,
            ...(owns.length > 0 ? { owns } : {}),
            groups,
            policy,
          }
        },
        preferred: (deviceId: string, value: unknown) => {
          if (anyCloudEnabled()) void regions?.preferred(deviceId, value)
        },
        seen: (deviceId: string) => regions?.seen(deviceId),
      },
      notifications: () => notifications,
    })
    const notifications =
      relayKey && relayId
        ? new DeviceNotifications({
            devices,
            key: relayKey,
            hostId: relayId,
            url: pushUrl,
            hostName: () => server.options.host.name,
            token: () => relayToken,
            account: () => account,
            showing: (deviceId, sessionId) => server.showing(deviceId, sessionId),
            foreground: (deviceId) => server.foreground(deviceId),
            focusedSessions: (deviceId) => server.focusedSessions(deviceId),
            tell: (deviceId, message) => server.withdrawn(deviceId, message),
            storeKey: webPushStoreKey(Buffer.from(options.privateKey, 'base64')),
            log,
          })
        : null
    notifications?.setWaiting(waiting)
    if (liveActivity) notifications?.setActivity(liveActivity)
    if (present !== null) notifications?.setPresent(present)
    const officialSwitch = new RelaySwitch(() => {
      if (stopped || !relayKey || !relayId || !relayUrl) return null
      const mainRelayOrigin = relayOrigin(relayUrl)
      const host = new RelayHost({
        main: relayUrl,
        noMain: true,
        id: relayId,
        key: relayKey,
        openSocket: openRelaySocket,
        fetchInfo: fetchRelayInfo,
        accepted: (socket, origin) => {
          if (stopped) {
            socket.close()
            return
          }
          const normalized = relayOrigin(origin) ?? origin
          const verifiedGroup = regions?.regionGroup(normalized)
          const acceptedVia =
            verifiedGroup === 'official'
              ? 'official-relay'
              : mainRelayOrigin !== null && normalized === mainRelayOrigin
                ? 'main-relay'
                : 'community-relay'
          void webSocketTransport(socket, true).then(
            (transport) => {
              if (stopped) transport.close()
              else server.accept(transport, acceptedVia, { relay: normalized })
            },
            () => {},
          )
        },
        profile: () =>
          discovery.on
            ? hostProfile(staticKey.publicKey, server.options.host.name, platform)
            : null,
        changed: () => {
          changed()
          notifyRelayNodes()
        },
        drained: () => regions?.hostDrained(),
        failed: () => regions?.regionFailed(),
        connected: (region, ok) => regions?.hostConnected(region, ok),
        unauthorized: (_region, token) => reportRelayUnauthorized(token),
        measured: (region, rtt) => regions?.hostMeasured(region, rtt),
        legsChanged: () => {
          changed()
          server.regionsChanged()
          notifyRelayNodes()
        },
        log,
      })
      host.setPlan(regions?.planOfficial() ?? [])
      return host
    })
    const communitySwitch = new RelaySwitch(() => {
      if (stopped || !relayKey || !relayId || !relayUrl) return null
      const mainRelayOrigin = relayOrigin(relayUrl)
      const host = new RelayHost({
        main: relayUrl,
        id: relayId,
        key: relayKey,
        openSocket: openRelaySocket,
        fetchInfo: fetchRelayInfo,
        accepted: (socket, origin) => {
          if (stopped) {
            socket.close()
            return
          }
          const normalized = relayOrigin(origin) ?? origin
          const acceptedVia =
            mainRelayOrigin !== null && normalized === mainRelayOrigin
              ? 'main-relay'
              : 'community-relay'
          void webSocketTransport(socket, true).then(
            (transport) => {
              if (stopped) transport.close()
              else server.accept(transport, acceptedVia, { relay: normalized })
            },
            () => {},
          )
        },
        profile: () =>
          discovery.on
            ? hostProfile(staticKey.publicKey, server.options.host.name, platform)
            : null,
        changed: () => {
          changed()
          notifyRelayNodes()
        },
        drained: () => regions?.hostDrained(),
        failed: () => regions?.regionFailed(),
        connected: (region, ok) => regions?.hostConnected(region, ok),
        unauthorized: (_region, token) => reportRelayUnauthorized(token),
        measured: (region, rtt) => regions?.hostMeasured(region, rtt),
        legsChanged: () => {
          changed()
          server.regionsChanged()
          notifyRelayNodes()
        },
        log,
      })
      host.setPlan(regions?.planCommunity() ?? null)
      return host
    })
    const ownSwitches = new Map<string, { target: string; switch: RelaySwitch }>()
    const createOwnSwitch = (own: OwnRelayInit): RelaySwitch =>
      new RelaySwitch(() => {
        if (stopped || !relayKey || !relayId) return null
        let signedIn = false
        let ownHostInstance: RelayHost | null = null
        const ownChanged = (): void => {
          if (stopped) return
          const connected = ownHostInstance?.status[0]?.connection.state === 'connected'
          if (connected && !signedIn) void readOwnInfo(own, changed)
          signedIn = connected
          changed()
          server.ownRelayChanged()
        }
        ownHostInstance = new RelayHost({
          main: own.url,
          own: { id: own.id ?? 'own', url: own.url, ...(own.pin ? { pin: own.pin } : {}) },
          id: relayId,
          key: relayKey,
          openSocket: openRelaySocket,
          fetchInfo: fetchRelayInfo,
          accepted: (socket) => {
            if (stopped) {
              socket.close()
              return
            }
            void webSocketTransport(socket, true).then(
              (transport) => {
                if (stopped) transport.close()
                else server.accept(transport, 'own-relay', { relay: own.url })
              },
              () => {},
            )
          },
          profile: () =>
            discovery.on
              ? hostProfile(staticKey.publicKey, server.options.host.name, platform)
              : null,
          changed: ownChanged,
          legsChanged: () => {
            changed()
            server.ownRelayChanged()
          },
          log,
        })
        return ownHostInstance
      })
    const syncOwnSwitches = (): void => {
      if (stopped) return
      const desired = new Map<string, OwnRelayInit>()
      for (const entry of orderedOwnRelays()) {
        desired.set(entry.id ?? 'default', entry)
      }
      for (const [id, active] of [...ownSwitches.entries()]) {
        const next = desired.get(id)
        if (!next || ownTargetKey(next) !== active.target) {
          active.switch.stop()
          ownSwitches.delete(id)
        }
      }
      for (const [id, entry] of desired) {
        const target = ownTargetKey(entry)
        let active = ownSwitches.get(id)
        if (!active) {
          active = { target, switch: createOwnSwitch(entry) }
          ownSwitches.set(id, active)
        }
        // Strictly bind each own relay switch to ONLY its own isolated access key.
        active.switch.set(true, entry.key)
      }
      // Drop cached info for removed own relays.
      const validInfoKeys = new Set(ownRelays.map(ownInfoKey))
      for (const key of [...ownInfoMap.keys()]) {
        if (!validInfoKeys.has(key)) ownInfoMap.delete(key)
      }
    }
    const direct = new DirectListener({ server, changed, log, webRoot: init!.webRoot ?? null })
    // Ready once direct connections listen or have failed, so the first status says which.
    await direct.apply(options.direct)
    const sshPort = init!.sshPort
    const loopback =
      sshPort === undefined ? null : await LoopbackListener.start(server, sshPort, log)
    server.startSweeping()
    officialSwitch.set(officialPoolActive(), relayCredential())
    communitySwitch.set(communityPoolActive(), relayCredential())
    syncOwnSwitches()
    const officialFor = officialTarget()
    const communityFor = communityTarget()
    const ownFor = ownTargets()
    const policyFor = policyTarget()
    const report = (): void => {
      ready = true
      changed()
    }
    const ownHost = (): ReverseHost | null => {
      const served = onRelay()
      const profile = hostProfile(staticKey.publicKey, server.options.host.name, platform)
      if (!served || profile === null) return null
      const cloudUrls =
        anyCloudEnabled() && relayUrl
          ? served.urls.filter((url) => url === relayUrl || url.startsWith('https:'))
          : []
      const firstOwn = served.owns?.[0] ?? served.own
      const relays = cloudUrls.length > 0 ? cloudUrls : firstOwn ? [firstOwn.url] : served.urls
      const pin = cloudUrls.length > 0 ? served.pin : (firstOwn?.pin ?? served.pin)
      if (relays.length === 0) return null
      return {
        relayId: served.id,
        publicKey,
        name: profile.name,
        platform,
        relays,
        ...(pin ? { pin } : {}),
        version: appVersion,
      }
    }
    const started: Serving = {
      hostId,
      server,
      direct,
      officialSwitch,
      communitySwitch,
      ownSwitches,
      syncOwnSwitches,
      relayId,
      loopback,
      notifications,
      discovery,
      officialFor,
      communityFor,
      ownFor,
      policyFor,
      relayMoves: Promise.resolve(),
      stopController,
      get stopped() {
        return stopped
      },
      markStopped() {
        stopped = true
        stopController.abort()
      },
      ownHost,
      report,
    }
    live = started
    applyDiscovery(started)
    return started
  }

  /**
   * The relay payload devices reach the host through once a relay change applies: active cloud
   * origins when enabled with credentials, enabled own relays in priority order, or null when all
   * relays are off.
   */
  function nextRelay({ relayId }: Serving): HostRelay | null {
    if (!relayId) return null
    const groups = activeCloudGroups()
    const cloudUrls: string[] = []
    if (officialPoolActive() && regions) {
      for (const region of regions.planOfficial()) {
        if (!region.pin && !cloudUrls.includes(region.url)) cloudUrls.push(region.url)
      }
    }
    if (communityPoolActive() && relayUrl && !cloudUrls.includes(relayUrl)) {
      cloudUrls.push(relayUrl)
    }
    const ownEndpoints: OwnRelayEndpoint[] = orderedOwnRelays().map((entry) => ({
      ...(entry.id ? { id: entry.id } : {}),
      ...(entry.name ? { name: entry.name } : {}),
      url: entry.url,
      ...(entry.pin ? { pin: entry.pin } : {}),
    }))
    return buildHostRelayPayload({
      relayId,
      cloudUrls,
      ownEndpoints,
      groups,
      officialEnabled,
      communityEnabled,
      ownRelayCount: ownRelays.length,
      relayMode,
      policy: wirePolicy(),
      forPairing: false,
    })
  }

  /**
   * Brings all cloud and self-hosted relay switches in line with settings independently. On any
   * change, online devices receive the updated relay configuration before affected sockets close.
   */
  function applyRelay(current: Serving): Promise<void> {
    current.relayMoves = current.relayMoves
      .then(async () => {
        if (!isLiveServing(current)) return
        const nextOfficial = officialTarget()
        const nextCommunity = communityTarget()
        const nextOwn = ownTargets()
        const nextPolicy = policyTarget()
        if (
          nextOfficial !== current.officialFor ||
          nextCommunity !== current.communityFor ||
          nextOwn !== current.ownFor ||
          nextPolicy !== current.policyFor
        ) {
          let targetOfficial = nextOfficial
          let targetCommunity = nextCommunity
          let targetOwn = nextOwn
          let targetPolicy = nextPolicy
          for (;;) {
            await within(
              current.server.relayMoved(nextRelay(current)),
              RELAY_MOVE_FLUSH_MS,
              current.stopController.signal,
            )
            if (!isLiveServing(current)) return
            const latestOfficial = officialTarget()
            const latestCommunity = communityTarget()
            const latestOwn = ownTargets()
            const latestPolicy = policyTarget()
            if (
              latestOfficial === targetOfficial &&
              latestCommunity === targetCommunity &&
              latestOwn === targetOwn &&
              latestPolicy === targetPolicy
            ) {
              break
            }
            targetOfficial = latestOfficial
            targetCommunity = latestCommunity
            targetOwn = latestOwn
            targetPolicy = latestPolicy
          }
          if (targetOfficial !== current.officialFor) current.officialSwitch.stop()
          if (targetCommunity !== current.communityFor) current.communitySwitch.stop()
        }
        if (!isLiveServing(current)) return
        current.officialSwitch.set(officialPoolActive(), relayCredential())
        current.communitySwitch.set(communityPoolActive(), relayCredential())
        current.syncOwnSwitches()
        current.officialFor = officialTarget()
        current.communityFor = communityTarget()
        current.ownFor = ownTargets()
        current.policyFor = policyTarget()
        applyDiscovery(current)
        current.server.ownRelayChanged()
        current.server.options.changed()
        notifyRelayNodes()
      })
      .catch((error: unknown) => log('error', `Cannot move the relay: ${(error as Error).message}`))
    return current.relayMoves
  }

  /** What an own relay says of itself: its version, features, and whether it serves the web client. */
  async function readOwnInfo(own: OwnRelayInit, changed: () => void): Promise<void> {
    try {
      const info = parseRelayInfo(
        await readRelayInfo(`${own.url}${relayInfoPath()}`, own.pin ?? undefined),
      )
      const key = ownInfoKey(own)
      if (!info || !ownRelays.some((entry) => ownInfoKey(entry) === key)) return
      ownInfoMap.set(key, {
        version: info.version,
        web: info.features.includes(WEB_FEATURE),
        features: info.features,
      })
      stunPool.seedOwnRelay(own.url, own.pin, info.stun)
      changed()
    } catch {
      // Read again when the relay is next chosen; the connection says whether it is reached.
    }
  }

  /** Enable host discovery whenever any cloud pool (signed in) or enabled self-hosted relay is ready. */
  function applyDiscovery(current: Serving): void {
    if (!isLiveServing(current)) return
    const { discovery, officialSwitch, communitySwitch, ownSwitches } = current
    const cloudReady =
      (officialSwitch.current !== null && officialPoolActive()) ||
      (communitySwitch.current !== null && communityPoolActive())
    let ownReady = false
    for (const active of ownSwitches.values()) {
      if (active.switch.current !== null) {
        ownReady = true
        break
      }
    }
    discovery.setEnabled(discoverable && (cloudReady || ownReady))
    officialSwitch.current?.profileChanged()
    communitySwitch.current?.profileChanged()
    for (const active of ownSwitches.values()) {
      active.switch.current?.profileChanged()
    }
  }

  async function stopServing(
    current: Serving | null,
    reason: 'remote_off' | 'stopping',
  ): Promise<null> {
    liveActivity = null
    if (!current) return null
    current.markStopped()
    if (live === current) live = null
    userForwards.dropActive('Remote access stopped')
    current.notifications?.stop()
    current.discovery.setEnabled(false)
    current.officialSwitch.stop()
    current.communitySwitch.stop()
    for (const active of current.ownSwitches.values()) active.switch.stop()
    current.ownSwitches.clear()
    current.direct.stop()
    current.loopback?.stop()
    await Promise.all([current.server.stop(reason), current.relayMoves])
    notifyRelayNodes()
    return null
  }

  async function connectOut(
    device: NonNullable<Init['device']>,
  ): Promise<{ client: HostClient; deviceId: string; report(): void }> {
    const { userDataPath, appVersion } = init!
    await peersReady
    const key = await importKeyPair(Buffer.from(device.privateKey, 'base64'))
    const ownDeviceId = await deviceId(key.publicKey)
    const hosts = await HostStore.load(userDataPath, log)
    let ready = false
    const emitHosts = (): void => {
      const relayNodes = started.relayNodes()
      lastRelayNodesKey = JSON.stringify(relayNodes)
      send({
        type: 'remote-host:hosts',
        hosts: started.list(),
        relayNodes,
        p2p: stunPool.diagnostics(),
      })
    }
    const started: HostClient = new HostClient({
      key,
      hosts,
      client: { kind: device.kind ?? 'desktop', version: appVersion, platform: device.platform },
      ...(device.browser !== undefined ? { browser: device.browser } : {}),
      name: () => hostName,
      disconnected: Array.isArray(init!.disconnectedHosts) ? init!.disconnectedHosts : [],
      account: () => account,
      ownKey,
      openMainPort: deps.openMainPort,
      dispatchToMain: (hostId, message, toMain) => windowEvents.dispatch(hostId, message, toMain),
      hostPortClosed: (hostId) => windowEvents.hostClosed(hostId),
      hasActiveHostTunnels: (hostId) =>
        clientForwards.hasActiveForHost(hostId) ||
        (pluginRemote?.hasActiveTunnelsForHost(hostId) ?? false),
      relayPreference,
      ...(relayUrl
        ? {
            relay: {
              main: relayUrl,
              token: relayCredential,
              ownRelay: () => orderedOwnRelays()[0] ?? null,
              ownRelays: () => orderedOwnRelays(),
              openSocket: openRelaySocket,
              fetchJson: fetchRelayJson,
              unauthorized: reportRelayUnauthorized,
              ...(regions ? { regions } : {}),
            },
          }
        : {}),
      changed: () => {
        if (ready) emitHosts()
      },
      pairing: (pairId, pairing) => send({ type: 'remote-host:host-pairing', pairId, pairing }),
      onWslPid: (pid, alive) => send({ type: 'remote-host:wsl-pid', pid, alive }),
      reverse: {
        own: () => live?.ownHost() ?? null,
        grant: async (grant) => {
          const current = live
          if (!current) return false
          const added = await current.server.addDevice(
            {
              publicKey: grant.deviceKey,
              name: grant.name,
              kind: 'desktop',
              platform: grant.platform,
              model: '',
              account,
            },
            'reverse',
          )
          return added !== null
        },
      },
      daemonAccount: {
        delegate: delegateDaemon,
        revoke: (refreshToken) => send({ type: 'remote-host:revoke-daemon', refreshToken }),
        check: () => send({ type: 'remote-host:account-check' }),
      },
      isForwardPortReserved: (port) => {
        const direct = live?.direct.status
        if (direct?.state === 'listening' && direct.port === port) return true
        if (live?.loopback?.port === port) return true
        return false
      },
      peers: peerSystem,
      punched: (opened, reason) => regions?.punched(opened, reason),
      log,
    })
    if (clientPaceMs > 0) started.setPace(clientPaceMs)
    started.start()
    const report = (): void => {
      ready = true
      emitHosts()
    }
    return { client: started, deviceId: ownDeviceId, report }
  }

  async function begin(message: Init): Promise<void> {
    init = message
    hostName = message.hostName
    systemName =
      typeof message.systemName === 'string' && message.systemName.length > 0
        ? message.systemName
        : os.hostname()
    terminal = message.terminal !== false
    allowUserForwards = message.allowUserForwards !== false
    allowLanForwards = message.allowLanForwards === true
    if (message.inbox !== undefined) {
      inboxConfig = normalizeInboxConfig(message.inbox)
    }
    if (Array.isArray(message.blockedForwardPorts)) {
      blockedForwardPorts.clear()
      for (const port of message.blockedForwardPorts) {
        if (isValidForwardPort(port)) blockedForwardPorts.add(port)
      }
    }
    if (typeof message.push === 'string') pushUrl = message.push
    waiting = parseWaiting(message.waiting) ?? {}
    liveActivity = parseHostActivity(message.liveActivity)
    if (typeof message.present === 'boolean') present = message.present
    if (typeof message.clientPaceMs === 'number' && Number.isFinite(message.clientPaceMs)) {
      clientPaceMs = Math.max(0, Math.round(message.clientPaceMs))
    }
    windowEvents.setEnabled(message.directWindowEvents === true)
    discoverable = message.discoverable === true
    account = isAccountId(message.account) ? message.account : null
    if (
      message.daemonInfo &&
      typeof message.daemonInfo.os === 'string' &&
      message.daemonInfo.os.length > 0 &&
      typeof message.daemonInfo.arch === 'string' &&
      message.daemonInfo.arch.length > 0
    ) {
      daemonInfo = {
        os: message.daemonInfo.os,
        arch: message.daemonInfo.arch,
        ...(typeof message.daemonInfo.user === 'string' && message.daemonInfo.user.length > 0
          ? { user: message.daemonInfo.user }
          : {}),
      }
    }
    if (message.relay && typeof message.relay.url === 'string') {
      relayUrl = message.relay.url
      cloudAllowed = message.relay.cloud !== false
      ownRelays = parseOwnRelayList(message.relay.owns, message.relay.own)
      const hasExplicitPools =
        message.relay.officialEnabled !== undefined || message.relay.communityEnabled !== undefined
      officialEnabled = hasExplicitPools ? message.relay.officialEnabled === true : false
      communityEnabled = hasExplicitPools
        ? message.relay.communityEnabled === true
        : message.relay.enabled === true
      relayGroupsFromMain = parseAccountRelayGroups(message.relay.relayGroups) ?? null
      relayMode = isRelayRoutingMode(message.relay.mode)
        ? message.relay.mode
        : !hasExplicitPools && communityEnabled && ownRelays.length === 1
          ? 'auto'
          : 'priority'
      relayOrder = Array.isArray(message.relay.order)
        ? message.relay.order.filter((slot): slot is string => typeof slot === 'string')
        : ['official', 'community', ...ownRelays.map((entry) => `own:${entry.id ?? 'default'}`)]
      relayRegions = Array.isArray(message.relay.regions)
        ? message.relay.regions.filter((id): id is string => typeof id === 'string')
        : null
      relayPreference = serializeRelayPreference(parseRelayPreference(message.relay.preference))
      relayToken =
        typeof message.relay.token === 'string' && message.relay.token.length > 0
          ? message.relay.token
          : null
      const relayOnly = message.relay.relayToken
      relayOnlyToken =
        relayToken && typeof relayOnly === 'string' && relayOnly.length > 0 ? relayOnly : null
      regions = await loadRegions(message, relayUrl)
    }
    // Without its own key the app still serves devices, and the other way round.
    let reportHosts: (() => void) | null = null
    if (message.device) {
      try {
        const out = await connectOut(message.device)
        client = out.client
        clientDeviceId = out.deviceId
        reportHosts = out.report
      } catch (error) {
        log('error', `Cannot connect to other hosts: ${(error as Error).message}`)
      }
    }
    const { privateKey, plainTextKey, direct } = message
    const relayKey = typeof message.relay?.key === 'string' ? message.relay.key : undefined
    const started = privateKey ? serve({ privateKey, plainTextKey, direct, relayKey }) : null
    if (started) serving = started
    const first = await started
    send({ type: 'remote-host:ready' })
    first?.report()
    regions?.update()
    reportHosts?.()
  }

  async function loadRegions(message: Init, main: string): Promise<RemoteRegions | null> {
    try {
      return await RemoteRegions.load({
        userDataPath: message.userDataPath,
        main,
        // Only a development relay may bring keys of its own.
        keys: regionKeys(main, process.env[REGION_KEYS_ENV]),
        app: message.sshPort === undefined ? 'desktop' : 'daemon',
        device: message.device !== undefined,
        accessToken: () => relayToken,
        relayToken: () => relayOnlyToken,
        relayOn: () => anyCloudEnabled(),
        cloudAllowed: () => cloudAllowed,
        plan: () => {},
        planOfficial: (plan) => live?.officialSwitch.current?.setPlan(plan),
        planCommunity: (plan) => live?.communitySwitch.current?.setPlan(plan),
        hostChanged: () => live?.server.regionsChanged(),
        timesChanged: (prefer) => client?.regionsChanged(prefer),
        selectedRegions: relayRegions,
        relayPreference,
        hostId: () => hostRelayId ?? live?.relayId ?? null,
        hostLegRtt: (url) => {
          if (!anyCloudActive()) return null
          return (
            live?.officialSwitch.current?.legs().find((leg) => leg.url === url)?.hostRtt ??
            live?.communitySwitch.current?.legs().find((leg) => leg.url === url)?.hostRtt ??
            null
          )
        },
        measureHostLegs: async () => {
          await Promise.all([
            officialPoolActive()
              ? (live?.officialSwitch.current?.measure() ?? Promise.resolve())
              : Promise.resolve(),
            communityPoolActive()
              ? (live?.communitySwitch.current?.measure() ?? Promise.resolve())
              : Promise.resolve(),
          ])
        },
        statusChanged: () => {
          live?.server.options.changed()
          notifyRelayNodes()
        },
        log,
      })
    } catch (error) {
      log('error', `Cannot keep the relay regions: ${(error as Error).message}`)
      return null
    }
  }

  function withRunning(run: () => unknown): boolean {
    if (!running) {
      log('warn', 'A message arrived before remote-host:init')
      return false
    }
    void running.then(run)
    return true
  }

  /** Runs `run` on the server while it serves; false when it never could, as before init. */
  function withServing(run: (serving: Serving) => unknown, otherwise?: () => void): boolean {
    return withRunning(async () => {
      const current = await serving.catch(() => null)
      if (current && isLiveServing(current)) await run(current)
      else otherwise?.()
    })
  }

  function withClient(run: (client: HostClient) => unknown): void {
    withRunning(() => {
      if (client) return run(client)
      log('warn', 'A message for other hosts arrived while none can be connected')
    })
  }

  /** This computer's own key as a host while it serves devices, which listing leaves out. */
  async function ownKey(): Promise<string | null> {
    const current = await serving.catch(() => null)
    return current
      ? Buffer.from(current.server.options.staticKey.publicKey).toString('base64')
      : null
  }

  process.on('unhandledRejection', (reason) => {
    log('error', `Unhandled rejection: ${(reason as Error)?.stack ?? String(reason)}`)
  })

  control.onMessage((message) => {
    switch (message?.type) {
      case 'remote-host:init':
        if (running) {
          log('warn', 'remote-host:init arrived twice; ignored')
          break
        }
        if (isLocale(message.locale)) setLocale(message.locale)
        running = begin(message)
        running.catch((error: unknown) => {
          // Without its key or its devices the host cannot answer anyone; main restarts it.
          console.error('Remote host failed to start:', (error as Error)?.message ?? error)
          process.exit(1)
        })
        break
      case 'remote-host:locale':
        if (isLocale(message.locale)) setLocale(message.locale)
        break
      case 'remote-host:serve': {
        const { privateKey, plainTextKey, direct } = message
        if (typeof privateKey !== 'string') break
        const relayKey = typeof message.relayKey === 'string' ? message.relayKey : undefined
        withRunning(() => {
          serving = serving.then(async (current) => {
            if (current) return current
            const started = await serve({
              privateKey,
              plainTextKey: plainTextKey === true,
              direct,
              relayKey,
            })
            started.report()
            return started
          })
          serving.catch((error: unknown) => {
            console.error('Remote access failed to start:', (error as Error)?.message ?? error)
            process.exit(1)
          })
        })
        break
      }
      case 'remote-host:stop-serving': {
        const { requestId } = message
        withRunning(() => {
          serving = serving.then((current) => stopServing(current, 'remote_off'))
          if (Number.isSafeInteger(requestId)) {
            void serving.then(() => send({ type: 'remote-host:stop-serving', requestId }))
          }
        })
        break
      }
      case 'remote-host:add-device': {
        const via = message.via === 'reverse' ? 'reverse' : 'ssh'
        withServing(async ({ server }) => {
          const added = await server.addDevice(message.device, via)
          if (!added) log('warn', 'A device to add was not valid')
        })
        break
      }
      case 'remote-host:remove-device':
        if (typeof message.id === 'string') {
          userForwards.closeDevice(message.id)
          withServing(({ server }) => server.removeDevice(message.id))
        }
        break
      case 'remote-host:disconnect-device':
        if (typeof message.id === 'string') {
          userForwards.closeDevice(message.id)
          withServing(({ server }) => server.disconnectDevice(message.id))
        }
        break
      case 'remote-host:direct':
        withServing(({ direct }) => direct.apply(message.direct))
        break
      case 'remote-host:relay': {
        if (typeof message.cloud === 'boolean' && message.cloud !== cloudAllowed) {
          cloudAllowed = message.cloud
          stunPool.invalidate()
        }
        const prevOwnTargets = ownTargets()
        if (message.owns !== undefined || message.own !== undefined) {
          ownRelays = parseOwnRelayList(message.owns, message.own)
        }
        const ownRelaysUpdated = ownTargets() !== prevOwnTargets
        const hasExplicitPools =
          message.officialEnabled !== undefined || message.communityEnabled !== undefined
        if (hasExplicitPools) {
          officialEnabled = message.officialEnabled === true
          communityEnabled = message.communityEnabled === true
        } else {
          officialEnabled = false
          communityEnabled = message.enabled === true
        }
        if (message.relayGroups !== undefined) {
          relayGroupsFromMain = parseAccountRelayGroups(message.relayGroups) ?? null
        }
        if (isRelayRoutingMode(message.mode)) {
          relayMode = message.mode
        }
        if (Array.isArray(message.order)) {
          relayOrder = message.order.filter((slot): slot is string => typeof slot === 'string')
        }
        if (message.regions !== undefined) {
          relayRegions = Array.isArray(message.regions)
            ? message.regions.filter((id): id is string => typeof id === 'string')
            : null
          regions?.setSelectedRegions(relayRegions)
        }
        regions?.update()
        withServing(applyRelay)
        if (ownRelaysUpdated) {
          withRunning(() => client?.ownRelaysChanged())
        }
        break
      }
      case 'remote-host:discoverable':
        discoverable = message.enabled === true
        withServing(applyDiscovery)
        break
      case 'remote-host:discovery-answer': {
        const { requestId, discoveryId } = message
        const by = message.by === null ? null : parseApprover(message.by)
        if (!Number.isSafeInteger(requestId)) break
        const reply = (counted: boolean): void =>
          send({ type: 'remote-host:discovery-answer', requestId, counted })
        // One that cannot be read is never taken for the host's own.
        if (!Number.isSafeInteger(discoveryId) || (message.by !== null && by === null)) {
          reply(false)
          break
        }
        const answered = withServing(
          ({ discovery }) =>
            reply(
              discovery.answer(
                discoveryId,
                message.add === true,
                typeof message.name === 'string' ? message.name : '',
                by,
              ),
            ),
          () => reply(false),
        )
        if (!answered) reply(false)
        break
      }
      case 'remote-host:add-reverse-host': {
        const { requestId } = message
        if (!Number.isSafeInteger(requestId)) break
        const answer = (grant: ReverseGrant | null): void =>
          send({ type: 'remote-host:reverse-host', requestId, grant })
        const host = parseReverseHost(message.host)
        if (!host) {
          answer(null)
          break
        }
        const started = withRunning(async () =>
          answer(client ? await client.addReverseHost(host) : null),
        )
        if (!started) answer(null)
        break
      }
      case 'remote-host:token': {
        const had = relayCredential()
        const hadOfficial = officialPoolActive()
        const hadCommunity = communityPoolActive()
        relayToken =
          typeof message.token === 'string' && message.token.length > 0 ? message.token : null
        relayOnlyToken =
          relayToken && typeof message.relay === 'string' && message.relay.length > 0
            ? message.relay
            : null
        if (relayToken === null) relayGroupsFromMain = null
        const now = relayCredential()
        const nowOfficial = officialPoolActive()
        const nowCommunity = communityPoolActive()
        // Only broadcast relayMoved when cloud pool availability actually toggled, never on routine token refreshes.
        const cloudAvailabilityChanged =
          hadOfficial !== nowOfficial || hadCommunity !== nowCommunity
        withRunning(() => {
          regions?.update()
          if (Boolean(had) !== Boolean(now)) notifyRelayNodes()
        })
        const hasPushToken = relayToken !== null
        withServing((current) => {
          const credential = relayCredential()
          const officialActive = officialPoolActive()
          const communityActive = communityPoolActive()
          current.officialSwitch.set(officialActive, credential)
          current.communitySwitch.set(communityActive, credential)
          current.officialFor = officialTarget()
          current.communityFor = communityTarget()
          applyDiscovery(current)
          if (hasPushToken) current.notifications?.tokenChanged()
          if (cloudAvailabilityChanged) {
            current.server.ownRelayChanged()
            current.server.options.changed()
            notifyRelayNodes()
            if (ownRelays.length > 0 || officialActive || communityActive) {
              void current.server.relayMoved(nextRelay(current))
            }
          }
        })
        // Hosts not reached for want of a sign-in (or after a stale token was refused) are tried now.
        if (!had && now) withRunning(() => client?.resume())
        else if (had && now && now !== had) withRunning(() => client?.retryOffline())
        // Without a token the relay may not be used, so links through it end too.
        if (had && !now) withRunning(() => client?.leaveRelay())
        break
      }
      case 'remote-host:account': {
        const next = isAccountId(message.account) ? message.account : null
        if (next === account) break
        account = next
        relayGroupsFromMain = null
        withServing(({ server: s, notifications }) => {
          s.accountChanged()
          notifications?.accountChanged()
        })
        withRunning(() => client?.accountChanged())
        break
      }
      case 'remote-host:relay-retry':
        withServing(({ officialSwitch, communitySwitch, ownSwitches }) => {
          officialSwitch.current?.retry()
          communitySwitch.current?.retry()
          for (const active of ownSwitches.values()) active.switch.current?.retry()
        })
        break
      case 'remote-host:relay-measure': {
        const { requestId } = message
        if (!Number.isSafeInteger(requestId)) break
        const done = (): void => send({ type: 'remote-host:relay-measured', requestId })
        // Test all times the devices' connections as well as the relays.
        withServing(({ server: s }) => s.probeSessions())
        const started = withRunning(async () => {
          try {
            await Promise.all([regions?.measureNow(), stunPool.probeNow()])
            notifyRelayNodes(true)
          } finally {
            done()
          }
        })
        if (!started) done()
        break
      }
      case 'remote-host:relay-preference': {
        const next = serializeRelayPreference(parseRelayPreference(message.preference))
        relayPreference = next
        withRunning(() => {
          if (client) client.setRelayPreference(next)
          else regions?.setPreference(parseRelayPreference(next))
        })
        break
      }
      case 'remote-host:hosts-measure-relays': {
        const { requestId } = message
        if (!Number.isSafeInteger(requestId)) break
        const done = (): void => send({ type: 'remote-host:relay-measured', requestId })
        const started = withRunning(async () => {
          try {
            await stunPool.probeNow()
            if (client) await client.measureRelays()
            else await regions?.measureClientRelays()
          } finally {
            done()
          }
        })
        if (!started) done()
        break
      }
      case 'remote-host:terminal': {
        const allowed = message.allowed === true
        terminal = allowed
        withServing(({ server: s }) => s.setTerminal(allowed))
        break
      }
      case 'remote-host:user-forwards': {
        const allowed = message.allowed === true
        allowUserForwards = allowed
        if (typeof message.allowLan === 'boolean') {
          const prevLan = allowLanForwards
          allowLanForwards = message.allowLan
          if (prevLan && !allowLanForwards) userForwards.dropNonLoopback()
        }
        if (Array.isArray(message.blockedPorts)) {
          blockedForwardPorts.clear()
          for (const port of message.blockedPorts) {
            if (isValidForwardPort(port)) blockedForwardPorts.add(port)
          }
        }
        if (!allowed) userForwards.dropActive()
        break
      }
      case 'remote-host:user-forwards-drop': {
        userForwards.dropActive('Closed by host owner')
        clientForwards.closeAll('Closed by host owner')
        remoteBridge.closeAllTunnels('Closed by host owner')
        break
      }
      case 'remote-host:client-tunnel-open': {
        const { requestId, hostId, remoteHost, remotePort, localPort } = message
        if (!Number.isSafeInteger(requestId)) break
        const started = withRunning(async () => {
          try {
            const opened = await clientForwards.open(BUILTIN_TUNNEL_OWNER, {
              hostId,
              ...(remoteHost ? { remoteHost } : {}),
              remotePort,
              ...(localPort !== undefined ? { localPort } : {}),
            })
            const found = clientForwards
              .listClientTunnels(BUILTIN_TUNNEL_OWNER, hostId)
              .find((item) => item.id === opened.id)
            send({
              type: 'remote-host:client-tunnel-result',
              requestId,
              ok: true,
              ...(found
                ? { tunnel: found }
                : {
                    tunnel: {
                      id: opened.id,
                      hostId: opened.hostId,
                      localHost: opened.localHost,
                      localPort: opened.localPort,
                      remoteHost: remoteHost?.trim() || '127.0.0.1',
                      remotePort: opened.remotePort,
                      via: 'relay',
                      createdAt: opened.createdAt,
                    },
                  }),
            })
          } catch (error) {
            send({
              type: 'remote-host:client-tunnel-result',
              requestId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })
        if (!started) {
          send({
            type: 'remote-host:client-tunnel-result',
            requestId,
            ok: false,
            error: 'Remote host is not running',
          })
        }
        break
      }
      case 'remote-host:client-tunnel-close': {
        const { requestId, tunnelId } = message
        if (!Number.isSafeInteger(requestId)) break
        try {
          clientForwards.close(BUILTIN_TUNNEL_OWNER, tunnelId)
          send({ type: 'remote-host:client-tunnel-result', requestId, ok: true })
        } catch (error) {
          send({
            type: 'remote-host:client-tunnel-result',
            requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
      case 'remote-host:client-tunnel-list': {
        const { requestId, hostId } = message
        if (!Number.isSafeInteger(requestId)) break
        send({
          type: 'remote-host:client-tunnels-list',
          requestId,
          tunnels: clientForwards.listClientTunnels(BUILTIN_TUNNEL_OWNER, hostId),
        })
        break
      }
      case 'remote-host:client-ports-discover': {
        const { requestId, hostId } = message
        if (!Number.isSafeInteger(requestId)) break
        const started = withRunning(async () => {
          try {
            const ports = await discoverRemoteLoopbackPorts(openDataStream, hostId)
            send({ type: 'remote-host:client-ports-result', requestId, ok: true, ports })
          } catch (error) {
            send({
              type: 'remote-host:client-ports-result',
              requestId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })
        if (!started) {
          send({
            type: 'remote-host:client-ports-result',
            requestId,
            ok: false,
            error: 'Remote host is not running',
          })
        }
        break
      }
      case 'remote-host:file-transfer-probe': {
        const { requestId, hostId, path: remotePath, projectPath } = message
        if (!Number.isSafeInteger(requestId)) break
        const started = withRunning(async () => {
          const kind = await probeRemoteFileTarget(
            openDataStream,
            hostId,
            {
              path: remotePath,
              ...(projectPath ? { projectPath } : {}),
            },
            { signal: AbortSignal.timeout(12_000) },
          )
          send({ type: 'remote-host:file-transfer-probe-result', requestId, kind })
        })
        if (!started) {
          send({ type: 'remote-host:file-transfer-probe-result', requestId, kind: 'unknown' })
        }
        break
      }
      case 'remote-host:file-transfer-cancel': {
        const controller = activeTransfers.get(message.transferId)
        controller?.abort()
        break
      }
      case 'remote-host:file-transfer-start': {
        const { transferId, hostId, op } = message
        const startedAt = Date.now()
        const direction = op.kind === 'push-file' ? 'upload' : 'download'
        const kind = op.kind === 'pull-archive' ? 'archive' : 'file'
        const transferName = typeof op.name === 'string' && op.name.trim().length > 0 ? op.name : ''
        const controller = new AbortController()
        activeTransfers.set(transferId, controller)
        let lastProgressEmit = 0
        const emit = (patch: {
          bytesDone: number
          bytesTotal: number | null
          state: 'running' | 'done' | 'error' | 'cancelled'
          savedPath?: string
          error?: string
          name?: string
        }) => {
          const now = Date.now()
          if (patch.state === 'running' && now - lastProgressEmit < 120) return
          lastProgressEmit = now
          send({
            type: 'remote-host:file-transfer-event',
            item: {
              id: transferId,
              hostId,
              direction,
              kind,
              name: patch.name ?? transferName,
              bytesDone: patch.bytesDone,
              bytesTotal: patch.bytesTotal,
              state: patch.state,
              ...(patch.savedPath ? { savedPath: patch.savedPath } : {}),
              ...(patch.error ? { error: patch.error } : {}),
              startedAt,
              updatedAt: now,
            },
          })
        }
        emit({ bytesDone: 0, bytesTotal: null, state: 'running' })
        const started = withRunning(async () => {
          try {
            if (op.kind === 'pull-file') {
              const res = await pullRemoteFileToPath(
                openDataStream,
                hostId,
                {
                  path: op.path,
                  ...(op.projectPath ? { projectPath: op.projectPath } : {}),
                  destPath: op.destPath,
                },
                {
                  signal: controller.signal,
                  onProgress: (p) =>
                    emit({
                      bytesDone: p.bytesReceived,
                      bytesTotal: p.totalBytes,
                      state: 'running',
                    }),
                },
              )
              emit({
                name: transferName || res.filename,
                bytesDone: res.bytesWritten,
                bytesTotal: res.bytesWritten,
                state: 'done',
                savedPath: op.destPath,
              })
            } else if (op.kind === 'pull-archive') {
              const res = await pullRemoteArchiveToPath(
                openDataStream,
                hostId,
                {
                  paths: op.paths,
                  ...(op.projectPath ? { projectPath: op.projectPath } : {}),
                  ...(op.archiveName ? { archiveName: op.archiveName } : {}),
                  destPath: op.destPath,
                },
                {
                  signal: controller.signal,
                  onProgress: (p) =>
                    emit({ bytesDone: p.bytesReceived, bytesTotal: null, state: 'running' }),
                },
              )
              emit({
                name: transferName || res.archiveName,
                bytesDone: res.bytesWritten,
                bytesTotal: res.bytesWritten,
                state: 'done',
                savedPath: op.destPath,
              })
            } else {
              const res = await pushLocalFileToRemote(
                openDataStream,
                hostId,
                {
                  localPath: op.localPath,
                  ...(op.filename ? { filename: op.filename } : {}),
                  ...(op.targetDir ? { targetDir: op.targetDir } : {}),
                  ...(op.projectPath ? { projectPath: op.projectPath } : {}),
                  ...(op.overwrite ? { overwrite: op.overwrite } : {}),
                },
                {
                  signal: controller.signal,
                  onProgress: (p) =>
                    emit({ bytesDone: p.bytesSent, bytesTotal: p.totalBytes, state: 'running' }),
                },
              )
              emit({
                name: res.savedName || transferName,
                bytesDone: res.bytesWritten,
                bytesTotal: res.bytesWritten,
                state: 'done',
                savedPath: res.savedPath,
              })
            }
          } catch (error) {
            emit({
              bytesDone: 0,
              bytesTotal: null,
              state: controller.signal.aborted ? 'cancelled' : 'error',
              error: error instanceof Error ? error.message : String(error),
            })
          } finally {
            activeTransfers.delete(transferId)
          }
        })
        if (!started) {
          activeTransfers.delete(transferId)
          emit({
            bytesDone: 0,
            bytesTotal: null,
            state: 'error',
            error: 'Remote host is not running',
          })
        }
        break
      }
      case 'remote-host:list-ports': {
        const { requestId } = message
        if (!Number.isSafeInteger(requestId)) break
        void userForwards
          .listListeningPorts()
          .then((ports) => {
            send({ type: 'remote-host:ports-list', requestId, ports })
          })
          .catch(() => {
            send({ type: 'remote-host:ports-list', requestId, ports: [] })
          })
        break
      }
      case 'remote-host:plugin-permissions': {
        if (
          typeof message.permissions === 'object' &&
          message.permissions !== null &&
          !Array.isArray(message.permissions)
        ) {
          remoteBridge.updatePermissions(
            message.permissions,
            typeof message.titles === 'object' &&
              message.titles !== null &&
              !Array.isArray(message.titles)
              ? message.titles
              : undefined,
          )
        }
        break
      }
      case 'remote-host:plugin-tunnels-close': {
        if (typeof message.pluginId === 'string' && message.pluginId.length > 0) {
          remoteBridge.closePluginTunnels(message.pluginId, 'Plugin disabled or uninstalled')
          remoteBridge.abortPluginInboxTransfers(message.pluginId, 'Plugin disabled or uninstalled')
        }
        break
      }
      case 'remote-host:plugin-remote-call': {
        const { requestId, pluginId, call } = message
        if (!Number.isSafeInteger(requestId)) break
        if (typeof pluginId !== 'string' || typeof call !== 'object' || call === null) {
          send({
            type: 'remote-host:plugin-remote-result',
            requestId,
            answer: { ok: false, code: 'invalid_params', message: 'Invalid plugin remote call' },
          })
          break
        }
        const started = withRunning(async () => {
          const answer = await remoteBridge.handleCall(pluginId, call)
          send({ type: 'remote-host:plugin-remote-result', requestId, answer })
        })
        if (!started) {
          send({
            type: 'remote-host:plugin-remote-result',
            requestId,
            answer: { ok: false, code: 'unavailable', message: 'Remote host is not running' },
          })
        }
        break
      }
      case 'remote-host:inbox': {
        inboxConfig = normalizeInboxConfig(message.inbox)
        break
      }
      case 'remote-host:sync-notify': {
        const notification = fromWireNotification(message.notification)
        withRunning(() =>
          syncRelay.peerNotifier.notify(notification).catch((error: unknown) => {
            log('warn', `Failed to broadcast sync notification: ${(error as Error).message}`)
          }),
        )
        break
      }
      case 'remote-host:sync-handoff-request': {
        const { requestId, hostId, accountId, targetDeviceId, nonce, ttlMs } = message
        if (!Number.isSafeInteger(requestId)) break
        const reply = (result: RemoteSyncHandoffResult): void =>
          send({ type: 'remote-host:sync-handoff-result', requestId, result })
        const started = withRunning(async () => {
          try {
            const received = await syncRelay.requestKeyHandoff(hostId, {
              accountId,
              targetDeviceId,
              nonce,
              ...(ttlMs !== undefined ? { ttlMs } : {}),
            })
            reply({
              ok: true,
              masterKeyBase64: Buffer.from(received.masterKey).toString('base64'),
              envelope: received.envelope,
            })
          } catch (error) {
            const code = isPortError(error) ? error.code : 'unavailable'
            const msg = error instanceof Error ? error.message : String(error)
            reply({ ok: false, code, message: msg })
          }
        })
        if (!started) {
          reply({ ok: false, code: 'unavailable', message: 'Remote host is not running' })
        }
        break
      }
      case 'remote-host:sync-handoff-confirm-answer': {
        const resolver = handoffConfirms.get(message.confirmId)
        if (!resolver) break
        resolver({
          approved: message.approved === true,
          ...(typeof message.masterKeyBase64 === 'string'
            ? { masterKeyBase64: message.masterKeyBase64 }
            : {}),
        })
        break
      }
      case 'remote-host:hosts-retry-p2p':
        withRunning(async () => {
          await stunPool.probeNow()
          client?.retryP2p(message.id)
        })
        break
      case 'remote-host:resume':
        stunPool.invalidate()
        withServing(({ direct, officialSwitch, communitySwitch, ownSwitches }) => {
          direct.checkAddresses()
          officialSwitch.current?.resume()
          communitySwitch.current?.resume()
          for (const active of ownSwitches.values()) active.switch.current?.resume()
        })
        withRunning(() => (message.retry ? client?.retryOffline() : client?.resume()))
        break
      case 'remote-host:rename-device': {
        const { requestId, id, name } = message
        const reply = (renamed: boolean): void => {
          if (typeof requestId === 'number' && Number.isSafeInteger(requestId)) {
            send({ type: 'remote-host:device-renamed', requestId, renamed })
          }
        }
        if (typeof id !== 'string') {
          reply(false)
          break
        }
        const started = withServing(
          async ({ server: s }) => {
            try {
              const renamed = await s.renameDevice(id, name, 'owner')
              if (!renamed) {
                log('warn', 'A device to rename was not there or its name was not one')
              }
              reply(renamed !== null)
            } catch (error) {
              log('warn', `Could not rename device ${id}: ${(error as Error).message}`)
              reply(false)
            }
          },
          () => reply(false),
        )
        if (!started) reply(false)
        break
      }
      case 'remote-host:pair':
        if (Number.isSafeInteger(message.codeId)) {
          withServing(({ server: s }) => s.options.pairing.open(message.codeId))
        }
        break
      case 'remote-host:pair-close':
        withServing(({ server: s }) => s.options.pairing.close(message.codeId))
        break
      case 'remote-host:pair-answer':
        withServing(({ server: s }) =>
          s.options.pairing.answer(message.codeId, {
            add: message.add === true,
            name: typeof message.name === 'string' ? message.name : '',
            attempt: typeof message.attempt === 'string' ? message.attempt : '',
          }),
        )
        break
      case 'remote-host:activity': {
        const { requestId, id } = message
        if (!Number.isSafeInteger(requestId)) break
        const none = (): void => send({ type: 'remote-host:activity', requestId, events: [] })
        const answered = withServing(
          ({ server: s }) =>
            send({
              type: 'remote-host:activity',
              requestId,
              events: typeof id === 'string' ? s.options.activity.list(id) : [],
            }),
          none,
        )
        if (!answered) none()
        break
      }
      case 'remote-host:admin-result': {
        const answer = adminCalls.get(message.requestId)
        if (!answer) break
        if ('error' in message) {
          const { error } = message
          answer({
            error: isPortError(error)
              ? { code: error.code, message: error.message }
              : { code: 'internal', message: t('remote.hostCouldNotAnswer') },
          })
        } else answer({ result: message.result })
        break
      }
      case 'remote-host:daemon-delegated': {
        const answer = delegateCalls.get(message.requestId)
        if (!answer) break
        if (message.ok) {
          answer({
            ok: true,
            familyId: message.familyId,
            account: message.account,
            subscription: message.subscription,
            refreshToken: message.refreshToken,
          })
        } else {
          answer({
            ok: false,
            reason: message.reason,
            ...(message.devices !== undefined ? { devices: message.devices } : {}),
            ...(message.maxDevices !== undefined ? { maxDevices: message.maxDevices } : {}),
          })
        }
        break
      }
      case 'remote-host:admin-event': {
        const { event, deviceId, except } = message
        const valid =
          typeof event === 'object' &&
          event !== null &&
          isHostAdminEvent(event) &&
          (deviceId === null || typeof deviceId === 'string') &&
          (except === undefined || typeof except === 'string')
        if (!valid) {
          log('warn', 'Ignored an event for devices that is not one')
          break
        }
        withServing(({ server: s }) => s.adminEvent(event, deviceId, except))
        break
      }
      case 'remote-host:flush-events': {
        const { requestId } = message
        if (!Number.isSafeInteger(requestId)) break
        const done = (): void => send({ type: 'remote-host:events-flushed', requestId })
        if (!withServing(({ server: s }) => void s.flushAdminEvents().then(done, done), done))
          done()
        break
      }
      case 'remote-host:attention': {
        const attention = parseAttention(message.attention)
        if (!attention) {
          log('warn', 'Ignored an attention message that is not one')
          break
        }
        withServing(({ notifications }) => notifications?.attention(attention))
        break
      }
      case 'remote-host:waiting': {
        const sessions = parseWaiting(message.sessions)
        if (!sessions) break
        waiting = sessions
        withServing(({ notifications }) => notifications?.setWaiting(sessions))
        break
      }
      case 'remote-host:live-activity': {
        const parsed = parseHostActivity(message.activity)
        if (!parsed) break
        liveActivity = parsed
        withServing(({ notifications }) => notifications?.setActivity(parsed))
        break
      }
      case 'remote-host:seen':
        if (typeof message.sessionId === 'string') {
          const { sessionId } = message
          withServing(({ notifications }) => notifications?.seen(sessionId))
        }
        break
      case 'remote-host:presence':
        if (typeof message.present === 'boolean') {
          const now = message.present
          present = now
          withServing(({ notifications }) => notifications?.setPresent(now))
        }
        break
      case 'remote-host:client-pace':
        if (typeof message.ms === 'number' && Number.isFinite(message.ms)) {
          const ms = Math.max(0, Math.round(message.ms))
          clientPaceMs = ms
          withRunning(() => client?.setPace(ms))
        }
        break
      case 'remote-host:window-pace':
        if (Number.isSafeInteger(message.windowId) && typeof message.paceMs === 'number') {
          windowEvents.setWindowPace(message.windowId, message.paceMs)
        }
        break
      case 'remote-host:host-name':
        if (typeof message.name === 'string') {
          hostName = message.name
          withServing(({ server: s, officialSwitch, communitySwitch, ownSwitches }) => {
            s.setHostName(message.name)
            officialSwitch.current?.profileChanged()
            communitySwitch.current?.profileChanged()
            for (const active of ownSwitches.values()) active.switch.current?.profileChanged()
          })
        }
        break
      case 'remote-host:reset': {
        const { requestId } = message
        if (!Number.isSafeInteger(requestId)) break
        const done = (): void => send({ type: 'remote-host:reset', requestId })
        const reset = withServing(async ({ server: s }) => {
          await s.reset()
          done()
        }, done)
        if (!reset) done()
        break
      }
      case 'remote-host:pair-host': {
        const { pairId, link, model, hostId } = message
        if (!Number.isSafeInteger(pairId) || typeof link !== 'string') break
        const target =
          hostId === undefined
            ? undefined
            : typeof hostId === 'string' && DEVICE_ID.test(hostId)
              ? hostId
              : null
        const payload = parsePairingLink(link)
        if (!payload || target === null) {
          send({
            type: 'remote-host:host-pairing',
            pairId,
            pairing: { state: 'failed', reason: target === null ? 'other_host' : 'void' },
          })
          break
        }
        withClient((c) => c.pair(pairId, payload, typeof model === 'string' ? model : '', target))
        break
      }
      case 'remote-host:add-ssh-host': {
        const { pairId, model } = message
        const address = parseSshAddress(message.address)
        if (!Number.isSafeInteger(pairId)) break
        if (!address) {
          send({
            type: 'remote-host:host-pairing',
            pairId,
            pairing: { state: 'failed', reason: 'ssh_failed' },
          })
          break
        }
        withClient((c) => c.addSsh(pairId, address, typeof model === 'string' ? model : ''))
        break
      }
      case 'remote-host:add-wsl-host': {
        const { pairId, model } = message
        const distro = parseWslDistroName(message.distro)
        const startup = isWslStartupMode(message.startup) ? message.startup : 'on_launch'
        if (!Number.isSafeInteger(pairId)) break
        if (!distro) {
          send({
            type: 'remote-host:host-pairing',
            pairId,
            pairing: { state: 'failed', reason: 'wsl_failed' },
          })
          break
        }
        withClient((c) => c.addWsl(pairId, distro, startup, typeof model === 'string' ? model : ''))
        break
      }
      case 'remote-host:discover': {
        const { requestId } = message
        if (!Number.isSafeInteger(requestId)) break
        const answer = (result: DiscoveredHosts): void =>
          send({ type: 'remote-host:discovered', requestId, result })
        const started = withRunning(async () =>
          answer(client ? await client.discover(await ownKey()) : { state: 'unavailable' }),
        )
        if (!started) answer({ state: 'unavailable' })
        break
      }
      case 'remote-host:pair-discovered': {
        const { pairId, relayId, model } = message
        if (!Number.isSafeInteger(pairId)) break
        const group = message.group === undefined ? undefined : parsePairGroup(message.group)
        if (
          !isRelayHostId(relayId) ||
          group === null ||
          (group && !group.hosts.includes(relayId))
        ) {
          send({
            type: 'remote-host:host-pairing',
            pairId,
            pairing: { state: 'failed', reason: 'host_offline' },
          })
          break
        }
        withClient(async (c) =>
          c.pairDiscovered(
            pairId,
            relayId,
            await ownKey(),
            typeof model === 'string' ? model : '',
            group ?? null,
          ),
        )
        break
      }
      case 'remote-host:pair-match':
        if (Number.isSafeInteger(message.pairId) && typeof message.match === 'boolean') {
          withClient((c) => c.matchPairing(message.pairId, message.match, message.reverse === true))
        }
        break
      case 'remote-host:pair-host-close':
        if (Number.isSafeInteger(message.pairId)) withClient((c) => c.closePairing(message.pairId))
        break
      case 'remote-host:rename-on-host':
        if (typeof message.id === 'string' && typeof message.name === 'string') {
          withClient((c) => {
            if (!c.rename(message.id, message.name)) {
              log('warn', 'A host to rename this computer on is not connected')
            }
          })
        }
        break
      case 'remote-host:host-display-name':
        if (
          typeof message.id === 'string' &&
          (message.name === null || typeof message.name === 'string')
        ) {
          withClient((c) => c.setDisplayName(message.id, message.name))
        }
        break
      case 'remote-host:host-addresses':
        if (typeof message.id === 'string' && Array.isArray(message.addresses)) {
          withClient((c) => c.setAddresses(message.id, uniqueAddresses(message.addresses)))
        }
        break
      case 'remote-host:host-relay-route':
        if (typeof message.id === 'string' && isHostRelayRoute(message.route)) {
          withClient((c) => c.setHostRelayRoute(message.id, message.route))
        }
        break
      case 'remote-host:remove-host':
        if (typeof message.id === 'string') withClient((c) => c.remove(message.id))
        break
      case 'remote-host:disconnect-host':
        if (typeof message.id === 'string') withClient((c) => c.disconnect(message.id))
        break
      case 'remote-host:manage-ssh': {
        const { requestId, id } = message
        if (!Number.isSafeInteger(requestId)) break
        const answer = (result: SshManageResult): void =>
          send({ type: 'remote-host:ssh-managed', requestId, result })
        const action = parseSshManageAction(message.action)
        if (typeof id !== 'string' || !action) {
          answer({ ok: false, reason: 'unknown_host' })
          break
        }
        const started = withRunning(async () =>
          answer(
            client ? await client.manageSsh(id, action) : { ok: false, reason: 'unknown_host' },
          ),
        )
        if (!started) answer({ ok: false, reason: 'unknown_host' })
        break
      }
      case 'remote-host:manage-wsl': {
        const { requestId, id } = message
        if (!Number.isSafeInteger(requestId)) break
        const answer = (result: WslManageResult): void =>
          send({ type: 'remote-host:wsl-managed', requestId, result })
        const action = parseWslManageAction(message.action)
        if (typeof id !== 'string' || !action) {
          answer({ ok: false, reason: 'unknown_host' })
          break
        }
        const started = withRunning(async () =>
          answer(
            client ? await client.manageWsl(id, action) : { ok: false, reason: 'unknown_host' },
          ),
        )
        if (!started) answer({ ok: false, reason: 'unknown_host' })
        break
      }
      case 'remote-host:forward': {
        const { requestId, hostId, sessionId, forward, reservedPorts } = message
        if (!Number.isSafeInteger(requestId)) break
        const answer = (port: number | null): void =>
          send({ type: 'remote-host:forwarding', requestId, port })
        if (
          typeof hostId !== 'string' ||
          typeof sessionId !== 'string' ||
          !isBrowserForward(forward)
        ) {
          answer(null)
          break
        }
        const reserved = Array.isArray(reservedPorts)
          ? reservedPorts.filter(isBrowserForwardPort)
          : undefined
        const started = withRunning(async () =>
          answer(client ? await client.forward(hostId, sessionId, forward, reserved) : null),
        )
        if (!started) answer(null)
        break
      }
      case 'remote-host:forward-close':
        if (typeof message.hostId === 'string' && typeof message.sessionId === 'string') {
          client?.closeForwards(message.hostId, message.sessionId)
        }
        break
      case 'remote-host:shutdown': {
        const reason = message.reason === 'remote_off' ? 'remote_off' : 'stopping'
        if (!running) {
          remoteBridge.dispose()
          void pluginStreamBus.dispose().finally(() => {
            send({ type: 'remote-host:stopped' })
            process.exit(0)
          })
          break
        }
        withRunning(async () => {
          userForwards.closeAll()
          clientForwards.closeAll('Remote host stopped')
          for (const controller of activeTransfers.values()) controller.abort()
          activeTransfers.clear()
          remoteBridge.dispose()
          const kept = regions?.stop()
          const stopped = serving.then((current) => stopServing(current, reason))
          serving = stopped
          await Promise.all([stopped, client?.stop(), kept, pluginStreamBus.dispose()])
          windowEvents.closeAll()
          send({ type: 'remote-host:stopped' })
          // Lets remote-host:stopped leave before the process ends.
          setImmediate(() => process.exit(0))
        })
        break
      }
    }
  })

  return {
    accept: (transport) => {
      if (!running) return transport.close()
      void running
        .then(() => serving)
        .then((current) =>
          current && isLiveServing(current) ? current.server.accept(transport) : transport.close(),
        )
    },
    connectWindow: (windowId, port) => {
      windowEvents.connectWindow(windowId, port)
    },
    openRemoteDesktopViewer: (hostId, params, port) => {
      if (running) {
        void running.then(() => attachRemoteDesktopViewerPort(client, hostId, params, port, log))
        return
      }
      attachRemoteDesktopViewerPort(client, hostId, params, port, log)
    },
    dataLaneRouter,
    userForwards,
    inbox,
    fileTransfer,
    syncRelay,
    pluginStreamBus,
    pluginRemote: remoteBridge,
    openDataStream,
  }
}

/** Settles with `promise`, after `ms` when it takes longer, or immediately when `signal` aborts. */
function within(promise: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    promise.catch(() => {})
    return Promise.resolve()
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const wait = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    if (signal) {
      onAbort = () => resolve()
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  return Promise.race([promise.then(() => {}), wait]).finally(() => {
    clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  })
}
