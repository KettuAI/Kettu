// Options, message guards, and relay status formatting shared by daemon Hosts.

import type {
  AdminAnswer,
  DaemonClientMeta,
  RemoteHostStatus,
  RemoteSyncHandoffConfirmPrompt,
  RemoteSyncPeerNotificationWire,
  SettingsCallAnswer,
  ThemeCallAnswer,
} from '@shared/host-control'
import type { Locale } from '@shared/locale'
import type { MarketAccount, MarketCall, MarketCallAnswer } from '@shared/market-publish'
import type { McpInstallEntry } from '@shared/mcp-discovery'
import type { PluginRecallList } from '@shared/plugin-recalls'
import type { ProjectFolderMove } from '@shared/project-move'
import { isDirectStatus, isPort } from '@shared/remote/address'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import type { JoinedDevice, JoinedVia } from '@shared/remote/host-admin'
import { accessKeyEnd } from '@shared/remote/own-relay'
import type { RelayGroup } from '@shared/remote/relay'
import { parseRelayRegionStatuses, parseRelayStatuses } from '@shared/remote/relay-host'
import { relayReport, type OwnRelayReport, type RelayReport } from '@shared/remote/status'
import type { SettingsFile } from '@shared/settings'
import type {
  SshAuditRecord,
  SshSecretsPush,
  SshTestResult,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import type { MarketKeysPush } from '../main/market-keys'
import type { OwnRelayCapabilities } from '../main/webhook-route'
import type { HostState, HostTimings } from './forked-host'

const MAX_LIST = 10_000
export const MAX_STRING = 8192
const MAX_DEVICES = 1000

/** Host states with no live child process where empty busy work is confirmed rather than unknown. */
export function isInactiveHostState(state: HostState): boolean {
  return state === 'idle' || state === 'stopped' || state === 'failed'
}

export function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_LIST &&
    value.every((item) => typeof item === 'string' && item.length <= MAX_STRING)
  )
}

export function isRemoteStatus(value: unknown): value is RemoteHostStatus {
  if (typeof value !== 'object' || value === null) return false
  const {
    publicKey,
    plainTextKey,
    devices,
    online,
    refused,
    direct,
    sshPort,
    relays,
    officialRelays,
    communityRelays,
    availableRelays,
  } = value as Record<string, unknown>
  const isText = (item: unknown): boolean => typeof item === 'string' && item.length <= MAX_STRING
  return (
    typeof publicKey === 'string' &&
    typeof plainTextKey === 'boolean' &&
    Array.isArray(devices) &&
    devices.length <= MAX_DEVICES &&
    devices.every((device: unknown) => {
      if (typeof device !== 'object' || device === null) return false
      const { id, name, kind, platform, lastConnectedAt } = device as Record<string, unknown>
      return (
        [id, name, kind, platform].every(isText) &&
        (lastConnectedAt === null || Number.isFinite(lastConnectedAt))
      )
    }) &&
    Array.isArray(online) &&
    online.length <= MAX_DEVICES &&
    online.every(isText) &&
    Number.isSafeInteger(refused) &&
    isDirectStatus(direct) &&
    (sshPort === undefined || sshPort === null || isPort(sshPort)) &&
    parseRelayStatuses(relays) !== null &&
    (officialRelays === undefined || parseRelayStatuses(officialRelays) !== null) &&
    (communityRelays === undefined || parseRelayStatuses(communityRelays) !== null) &&
    (availableRelays === undefined || parseRelayRegionStatuses(availableRelays) !== null)
  )
}

export function validTimeoutMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

export function buildDaemonRelayReport(params: {
  remote: SettingsFile['remote']
  keys: Readonly<Record<string, string>>
  primaryOwnRelayKey: string | null
  remoteStatus: RemoteHostStatus | null
  signedIn: boolean
  accountProblem: string | null
  peekOwnRelayFeatures: (url: string, pin: string | null) => readonly string[] | null
}): RelayReport {
  const {
    remote,
    keys,
    primaryOwnRelayKey,
    remoteStatus,
    signedIn,
    accountProblem,
    peekOwnRelayFeatures,
  } = params
  const liveOwnById = new Map(
    (remoteStatus?.ownRelays ?? []).map((entry) => [entry.id ?? 'default', entry]),
  )
  const liveOwnByUrl = new Map(
    (remoteStatus?.ownRelays ?? [])
      .filter((entry) => typeof entry.url === 'string')
      .map((entry) => [entry.url!, entry]),
  )
  const ownRelays: OwnRelayReport[] = remote.ownRelays.map((config) => {
    const live = liveOwnById.get(config.id) ?? liveOwnByUrl.get(config.url) ?? null
    const cachedFeatures = peekOwnRelayFeatures(config.url, config.pin)
    const features = live?.features ?? (cachedFeatures ? [...cachedFeatures] : undefined)
    return {
      id: config.id,
      name: config.name,
      url: config.url,
      enabled: config.enabled,
      pinned: config.pin !== null,
      version: live?.version ?? null,
      rtt: live?.rtt ?? null,
      web: live?.web ?? false,
      keyEnd: accessKeyEnd(keys[config.id] ?? null),
      ...(live?.connection ? { connection: live.connection } : {}),
      ...(features ? { features } : {}),
    }
  })
  return relayReport({
    official: remote.relay,
    officialEnabled: remote.officialRelay,
    communityEnabled: remote.communityRelay,
    mode: remote.relayMode,
    order: remote.relayOrder,
    ownEnabled: remote.ownRelayEnabled,
    // The daemon has no switch for Kettu's services.
    cloud: true,
    signedIn,
    accountProblem,
    relays: remoteStatus?.relays ?? [],
    ...(remoteStatus?.officialRelays ? { officialRelays: remoteStatus.officialRelays } : {}),
    ...(remoteStatus?.communityRelays ? { communityRelays: remoteStatus.communityRelays } : {}),
    ...(remoteStatus?.availableRelays ? { available: remoteStatus.availableRelays } : {}),
    own: remote.ownRelay,
    ownStatus: remoteStatus?.ownRelay ?? null,
    keyEnd: accessKeyEnd(primaryOwnRelayKey),
    ...(ownRelays.length > 0 ? { ownRelays } : {}),
  })
}

export interface HostsOptions {
  /** The folder of the daemon's build, which holds each host's bundle. */
  bundleDir: string
  dataPath: string
  version: string
  systemLocale: Locale
  settings(): SettingsFile
  /** The Marketplace's key store, values and OAuth sign-ins, which follows the agent host's init. */
  marketKeys(): MarketKeysPush
  /** Managed SSH servers topology snapshot pushed to agent-host at start and on change. */
  sshVault?(): SshVaultSnapshot
  /** Managed SSH secrets pushed strictly into agent-host memory at start and on change. */
  sshSecrets?(): SshSecretsPush
  /** Appends an SSH audit record emitted by agent-host to the host-local audit log. */
  onSshAudit?(record: SshAuditRecord): void
  /** Persists Managed SSH probe results emitted by agent-host into ssh-servers.json. */
  onSshProbeResults?(results: SshTestResult[]): void
  /** Something cloud sync covers may have changed in the agent host's stores. */
  onSyncedDataChanged?(): void
  /** The agent host asks to keep or clear a server's OAuth sign-in, checked against the settings. */
  marketOAuth?(serverId: unknown, state: unknown): void
  /** Optional external browser open callback; headless daemon omits it and returns false. */
  openBrowser?(url: string): Promise<boolean>
  /** The Kettu account the Marketplace tools publish with, which follows the agent host's init. */
  marketAccount(): MarketAccount | null
  /** Makes a Marketplace API call of the agent host's with the account's access token. */
  marketCall?(call: MarketCall): Promise<MarketCallAnswer>
  /** Projects given another folder, for what the settings hold by the old one. */
  projectMoves?(moves: ProjectFolderMove[]): void
  /** An agent's settings tool reads or changes the daemon's settings. */
  settingsCall?(call: unknown): SettingsCallAnswer | Promise<SettingsCallAnswer>
  /** An agent's extension tools list, install, or undo themes via the daemon's ThemeStore. */
  themeCall?(call: unknown): Promise<ThemeCallAnswer>
  /** The installed protocol converter's binary, downloaded first when missing. */
  ensureProtocolBridge?(onProgress: (percent: number) => void): Promise<string>
  /** Keeps a plugin's secret in the key store, or clears it; null once the store holds it. */
  installMcp?(entries: McpInstallEntry[]): Promise<string | null>
  /** Makes the key store's backup key if it has none: null once it is there, else why not. */
  mcpBackupKey?(): Promise<string | null>
  pluginSecret?(pluginId: unknown, key: unknown, value: unknown): Promise<string | null>
  /** Keeps a Bot webhook entry's secret in the key store, or clears it; null once it holds it. */
  botWebhookSecret?(entryId: unknown, value: unknown): Promise<string | null>
  botChannelSecret?(connectionId: unknown, values: unknown): Promise<string | null>
  providerKey?(providerId: unknown, value: unknown, addresses: unknown): Promise<string | null>
  /** The agent host's first start found the programs of these harnesses; the daemon adds their agents. */
  firstStart?(harnesses: unknown): void
  /** The user started a session with this agent, or switched one to it. */
  agentUsed?(agentId: unknown): void
  /** The themes plugins bring changed, so the daemon reads them again. */
  pluginThemes?(): void
  /** The recalls of malicious plugins, for the native ones the daemon runs. */
  pluginRecalls?(list: PluginRecallList): void
  /** The host's X25519 private key, in base64, for the remote host alone. */
  privateKey: string
  /** Standalone device X25519 private key (base64) for outbound connections; disables client when absent. */
  deviceKey?: string | null
  /** Platform text advertised during outbound handshakes; defaults to process.platform. */
  devicePlatform?: string
  /** Returns the current account access token for Bot remote bridge account_context calls. */
  accessToken?(): Promise<string | null>
  /** Replaces the host's identity with a new key, as resetting remote access does; its private key. */
  newIdentity(): Promise<string>
  /** The Ed25519 seed the host signs in to the relay with, in base64; null without one. */
  relayKey: string | null
  /** The own relay's access key now, null for none (legacy single-key accessor). */
  accessKey(): string | null
  /** Per-entry self-hosted relay access keys keyed by `OwnRelayConfig.id`. */
  accessKeys?(): Readonly<Record<string, string>>
  /** Account relay groups currently granted (e.g. `['official', 'community']`), or undefined until learned. */
  relayGroups?(): RelayGroup[] | undefined
  /** Replaces the relay key, as resetting remote access does; its seed. */
  newRelayKey(): Promise<string>
  /** The main relay's origin. */
  relayUrl: string
  /** The push gateway's origin. */
  pushUrl: string
  /** Whether the daemon is signed in to a Kettu account now. */
  signedIn(): boolean
  /** Why no Kettu account can be used here, null when one can. */
  accountProblem?: string | null
  /** The id of the Kettu account the daemon is signed in to now, null for none. */
  accountId?(): string | null
  /** The system's name for this computer, which devices show unless the owner names it. */
  hostName: string
  /** Static host and user metadata forwarded by remote-host in Welcome frames. */
  daemonInfo?: DaemonClientMeta
  env: NodeJS.ProcessEnv
  timings?: HostTimings
  /** Answers an owner's call beyond its sessions, which a device made through the remote host. */
  admin?(deviceId: unknown, method: unknown, params: unknown): Promise<AdminAnswer>
  /** The port the last run took channels from SSH on, or null for any free one. */
  sshPort: number | null
  /** The remote host listens for SSH on another port, to keep for the next run. */
  sshPortChanged?(port: number): void
  /** A host's inspector in a debug run, by its name, or null once the host is gone. */
  inspector?(name: string, url: string | null): void
  /** A device of the account asks to be added, or that request ended. */
  discoveryChanged?(event: DiscoveryRequestEvent): void
  /** A device that was not paired was added, by any path. */
  deviceJoined?(device: JoinedDevice, via: JoinedVia): void
  /** An official relay refused the active credential (4401); parent refreshes if still current. */
  relayUnauthorized?(token: string): void
  /** Incremental config sync notification pushed by a paired same-account peer over Noise. */
  syncPeerNotified?(notification: RemoteSyncPeerNotificationWire): void
  /** Inbound sync master key handoff confirmation prompt (auto-approved when high trust is on). */
  syncHandoffConfirm?(prompt: RemoteSyncHandoffConfirmPrompt): void
  /** Emitted when the agent-host enabled third-party sync backend plugin list changes. */
  pluginSyncBackendsChanged?(): void
  /** Emitted when self-hosted relay capability probing finishes or updates. */
  ownRelayCapsChanged?(): void
  /** Optional overrides for sub-host RPC timeouts (defaults to shared timeout constants). */
  callTimeouts?: {
    terminalMs?: number
    deviceMs?: number
  }
  /** Optional self-hosted relay capability probe cache (used by tests for offline probes). */
  ownRelayCaps?: OwnRelayCapabilities
}
