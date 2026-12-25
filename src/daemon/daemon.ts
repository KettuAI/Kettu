// `kettu run`: what main does in the desktop app, without windows. It holds the control socket,
// the host's key and the settings, starts the hosts and stops them in order. It alone writes the
// settings, so a change from the CLI comes through the control socket and applies at once.

import { resolveCliAgentsSettings } from '@shared/cli-agents'
import {
  isOwnRelaySyncBackendId,
  parseOwnRelaySyncBackendId,
  type ConfigSyncBackendOption,
} from '@shared/config-sync'
import { bundleForDevice, ReportShelf } from '@shared/log/report-bundle'
import { chmod, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DEBUG_OFF, DEBUG_PORTS_FILE, type DebugStatus } from '@shared/debug'
import {
  DebugPortsFile,
  INSPECT_ENV,
  openInspector,
  removePortsFile,
} from '@shared/log/debug-inspector'
import {
  logEnvironment,
  logFolder,
  setLogLevel,
  setVerboseRecords,
  VERBOSE_PREFIX,
  verboseRecords,
} from '@shared/log/process-log'
import type { DiagnosticsStatus } from '@shared/remote/host-admin'
import { matchLocale, resolveLocale } from '@shared/locale'
import type { MarketAccount, MarketCall } from '@shared/market-publish'
import { parsePluginSyncBackendId } from '@shared/plugin-sync'
import { PLUGIN_THEMES_FILE } from '@shared/plugin-themes'
import { addressKey, MAX_OWN_ADDRESSES, parsePort } from '@shared/remote/address'
import { deviceId } from '@shared/remote/device'
import { parseListenWords, type DirectListen } from '@shared/remote/listen'
import { normalizeHostDisplayName } from '@shared/remote/hosts'
import { PUSH_URL, PUSH_URL_ENV, pushUrlFrom } from '@shared/remote/push'
import {
  isRelayRoutingMode,
  RELAY_TOKENS_FEATURE,
  RELAY_URL,
  RELAY_URL_ENV,
  relayOrigin,
  relayUrlFrom,
  type RelayRoutingMode,
} from '@shared/remote/relay'
import {
  RELAY_LINK_ENV,
  RELAY_LINKS_ENV,
  RELAY_MODE_ENV,
  parseRelayLink,
  type AddOwnRelayInput,
  type OwnRelayCheck,
  type OwnRelayInput,
  type UpdateOwnRelayInput,
} from '@shared/remote/own-relay'
import { guardKettuFetch } from '@shared/kettu-hosts'
import {
  marketplaceCatalogEnabled,
  orderedEnabledOwnRelays,
  type OwnRelayConfig,
} from '@shared/settings'
import { themeChoice } from '@shared/theme-mix'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { addOwnRelay, removeOwnRelay, updateOwnRelay, useOwnRelay } from '../main/own-relay'
import { OwnRelayAccessKeysStore } from '../main/remote-identity'
import { checkRelayHere, createPinnedRelayFetch } from '../remote-host/relay-net'
import type { AdminStorage, HostAdmin } from '../main/host-admin'
import { Account, NotSignedIn } from '../main/account'
import { accountBaseUrl, AccountApi, clientInfo, DAEMON_CLIENT } from '../main/account/service'
import { accountFile, loadAccountDeviceId } from '../main/account/store'
import { MarketUnauthorized, runMarketCall } from '../main/market-api'
import { EXIT_FLUSH_OPTIONS, flushBeforeExit } from '../main/json-file'
import { locale as currentLocale, setLocale, t } from '../main/i18n'
import { createLogger } from '../main/log'
import { MarketKeys, marketKeysFile } from '../main/market-keys'
import {
  ensureProtocolBridge,
  registerProtocolBridge,
} from '../main/native-plugins/protocol-bridge'
import type { LogFn } from '../agent-host/storage'
import { keptRecalls, recallReader } from '../main/native-plugins/recalls'
import { SshAuditLog, sshAuditFile } from '../main/ssh-audit'
import { SshSecretsStore, sshSecretsFile } from '../main/ssh-secrets'
import { SshVault, sshVaultFile } from '../main/ssh-vault'
import { findAccounts } from '../main/sharing/cloudflare'
import { SharingStore } from '../main/sharing/store'
import { KettuCloudSyncBackend } from '../main/sync/cloud-backend'
import { DesktopLocalSyncAdapter } from '../main/sync/local-adapter'
import { createInstalledPluginSyncBackend } from '../main/sync/plugin-backend'
import { hasNetwork } from '../main/sync/auto-sync'
import { ConfigSyncService, resolveOwnRelaySyncConfigs } from '../main/sync/service'
import {
  readPluginThemes,
  readThemeFolder,
  setThemeAppVersion,
  readThemeSources,
  readThemeTweaksFolder,
  ThemeStore,
} from '../main/themes'
import { watchThemeFolder } from '../main/theme-watch'
import { installDiscoveredMcp } from '../main/mcp-install'
import { watchClockJump, type ClockJumpWatcher } from '../main/clock-jump'
import { RelayFeatures, RelayToken, readRelayFeatures } from '../main/relay-token'
import { nodeSystemNameForRun, nodeSystemReleaseForRun } from '../main/system-name'
import type { RemoteIdentity } from '../main/remote-identity'
import { SettingsStore } from '../main/settings'
import { answerSettingsCall } from '../main/settings-call'
import { answerThemeCall } from '../main/theme-call'
import {
  assertSafeScratchSettingsOnDisk,
  mergeSettings,
  SettingsError,
  validateSettingsPatch,
} from '../main/settings-schema'
import { createDaemonAccountAttacher } from './account'
import type { AgentFolders } from '../main/agent-folders'
import { startDaemonAdmin } from './admin'
import {
  callControl,
  ControlError,
  serveControl,
  type ControlConnection,
  type ControlHandlers,
  type DaemonBusyWorkReport,
  type DaemonStatus,
  type DirectReport,
  type ProxyReport,
  type TerminalReport,
  type WebAdminReport,
} from './control'
import { AlreadyRunning, claimControlSocket, type ClaimedControlSocket } from './control-socket'
import { detectServiceCgroupProcesses, mergeBusyTerminals } from './cgroup-processes'
import { isUnavailable, type HostTimings } from './forked-host'
import { Hosts } from './hosts'
import { takeDebugRun } from './debug'
import {
  keyIsPrivate,
  loadDeviceHostKey,
  loadHostKey,
  loadRelayHostKey,
  newHostKey,
  newRelayHostKey,
  NO_SYSTEM_ENCRYPTION,
  prepareDataFolder,
} from './key'
import {
  applyDaemonProcessProxy,
  ownRelayBypassUrls,
  proxiedFetch,
  validateDaemonCustomProxy,
} from './proxy'
import { buildProxyReport } from './proxy-cli'
import { createDaemonNativePlugins, type DaemonNativePlugins } from './native-plugins'
import { keyPath, logFolderPath } from './paths'
import { buildDaemonStartupSummary, type DaemonStartupSummary } from './run-output'
import { clearRuntimeDaemonRecord, writeRuntimeDaemonRecord } from './runtime'
import { clearReports, daemonReport, reportsFolder, submitBundle } from './problem-report'
import { RESUME_CACHE_DIR_NAME } from './package-download'
import { DaemonUpdater, runsFromDockerImage } from './remote-updater'
import { readSkippedUpdate, writeSkippedUpdate } from './skipped-update'
import { readSshPort, writeSshPort } from './ssh-port'
import { installedVersions } from './update'
import { createStorageCleanupService, type StorageCleanupOptions } from '../main/storage-cleanup'

const log = createLogger('daemon')

/** Set in the service's environment, so the daemon can say it runs as one. */
export const SERVICE_ENV = 'KETTU_DAEMON_SERVICE'

/** Names the direct connections' port at every start, in place of the one picked on the first. */
export const DIRECT_PORT_ENV = 'KETTU_DIRECT_PORT'

/** Names where direct connections listen at every start: `all`, or interfaces and addresses. */
export const DIRECT_LISTEN_ENV = 'KETTU_DIRECT_LISTEN'

/**
 * Reads `KETTU_DIRECT_LISTEN`; null when it is not as it should be. Someone meant to restrict it
 * then, so the daemon listens nowhere rather than everywhere.
 */
export function parseListenEnv(text: string): { listen: DirectListen } | null {
  return parseListenWords(text.split(',').filter((word) => word.trim() !== ''))
}

/** Opts in to letting paired web clients manage relays, discovery, and device pairing at start. */
export const WEB_REMOTE_ADMIN_ENV = 'KETTU_WEB_REMOTE_ADMIN'

/** Parses a boolean daemon environment variable (`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`). */
export function parseWebAdminEnv(raw: string): boolean | null {
  switch (raw.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'yes':
    case 'on':
      return true
    case '0':
    case 'false':
    case 'no':
    case 'off':
      return false
    default:
      return null
  }
}

/** How long `kettu verbose on` keeps the detailed records on, as the app's switch. */
const VERBOSE_MS = 24 * 60 * 60 * 1000
/** setTimeout holds at most about 24.8 days. */
const MAX_TIMER_MS = 2 ** 31 - 1

export interface DaemonOptions {
  dataPath: string
  controlSocket: string
  logDir?: string
  version: string
  bundleDir: string
  env: NodeJS.ProcessEnv
  /** `kettu run --debug`; a marker `kettu restart --debug` left asks for the same. */
  debug: boolean
  timings?: HostTimings
}

export { AlreadyRunning }

export interface RunningDaemon {
  /** Stops the hosts, then lets the control socket go; the same promise for every call. */
  stop(): Promise<void>
  /** 无头守护进程托管的 Tier 3 原生插件运行时（自动屏蔽桌面专属插件）。 */
  readonly nativePlugins: DaemonNativePlugins
  /** Startup summary for `kettu run` stdout reporting. */
  readonly summary: DaemonStartupSummary
}

export interface DaemonStorageCleanupOptions {
  dataPath: string
  version: string
  bundleDir: string
  isUpdateBusy: () => boolean
  rebuildSearchIndex: () => Promise<void>
  logsDir?: () => string | null
  platform?: StorageCleanupOptions['platform']
  daemonTmpDir?: string | null
  daemonStaleAgeMs?: number
  now?: () => number
  log?: StorageCleanupOptions['log']
}

/**
 * Builds the headless daemon's storage cleanup service, resolving `versions` from an installed
 * `<installRoot>/versions/<version>/daemon` bundle directory so stale `.install.*` directories
 * are scanned and cleaned while non-installed layouts remain skipped.
 */
export function createDaemonStorageCleanup(options: DaemonStorageCleanupOptions): AdminStorage {
  return createStorageCleanupService({
    userDataPath: options.dataPath,
    logsDir: options.logsDir ?? (() => logFolder()),
    platform: options.platform ?? process.platform,
    currentVersion: options.version,
    updaterCacheDir: null,
    dmgFolder: null,
    daemonTmpDir: options.daemonTmpDir === undefined ? os.tmpdir() : options.daemonTmpDir,
    daemonVersionsDir: installedVersions(options.bundleDir),
    ...(options.daemonStaleAgeMs !== undefined
      ? { daemonStaleAgeMs: options.daemonStaleAgeMs }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    isUpdateBusy: options.isUpdateBusy,
    rebuildSearchIndex: options.rebuildSearchIndex,
    log: options.log ?? createLogger('storage-cleanup'),
  })
}

function debugFile(): string | null {
  const folder = logFolder()
  return folder ? path.join(folder, DEBUG_PORTS_FILE) : null
}

/**
 * A debug run logs at the debug level and opens the daemon's inspector on 127.0.0.1, then each
 * host's as it starts; a normal run removes the list a debug run left.
 */
async function startDebugMode(
  debug: boolean,
  onChanged?: (status: DebugStatus) => void,
): Promise<DebugPortsFile | null> {
  const file = debugFile()
  if (!debug) {
    if (file) await removePortsFile(file)
    return null
  }
  setLogLevel('debug')
  const ports = new DebugPortsFile(file, { cdp: false, changed: onChanged })
  log.warn('Debug mode: inspectors without authentication are open on 127.0.0.1 for this run')
  try {
    ports.setInspector('daemon', openInspector())
  } catch (error) {
    log.error('Could not open the inspector', error)
  }
  return ports
}

async function clearDaemonVerboseRecords(folder: string): Promise<void> {
  const names = await readdir(folder).catch(() => [] as string[])
  await Promise.all(
    names
      .filter((name) => name.startsWith(VERBOSE_PREFIX))
      .map((name) => rm(path.join(folder, name), { force: true }).catch(() => undefined)),
  )
  log.info('Detailed records deleted')
}

export interface CollectDaemonBusyWorkOptions {
  hosts: Pick<Hosts, 'busySessionsChecked' | 'busyTerminalsChecked' | 'status'> | null
  timeoutMs: number
  excludePids?: readonly number[]
  platform?: NodeJS.Platform
  daemonPid?: number
  service: boolean
  detectCgroup?: typeof detectServiceCgroupProcesses
}

/**
 * Queries running sessions, active terminals, and Linux systemd cgroup processes while preserving
 * whether both host probes completed reliably (`sessionsCovered` / `terminalsCovered`).
 */
export async function collectDaemonBusyWork(
  options: CollectDaemonBusyWorkOptions,
): Promise<DaemonBusyWorkReport> {
  const { hosts: runningHosts, timeoutMs, excludePids, service } = options
  const [sessionsResult, terminalResult] = runningHosts
    ? await Promise.all([
        runningHosts.busySessionsChecked(timeoutMs),
        runningHosts.busyTerminalsChecked(timeoutMs, excludePids),
      ])
    : [
        { sessions: [], covered: false },
        { terminals: [], covered: false },
      ]
  const alreadyReportedPids = new Set<number>()
  for (const terminal of terminalResult.terminals) {
    if (typeof terminal.pid === 'number' && terminal.pid > 0) {
      alreadyReportedPids.add(terminal.pid)
    }
  }
  const detectCgroup = options.detectCgroup ?? detectServiceCgroupProcesses
  const cgroup = await detectCgroup({
    platform: options.platform ?? process.platform,
    daemonPid: options.daemonPid ?? process.pid,
    service,
    terminalHostPid: runningHosts?.status().terminal.pid ?? null,
    terminalHostCovered: terminalResult.covered,
    alreadyReportedPids,
    excludePids,
  })
  return {
    sessions: sessionsResult.sessions,
    terminals: mergeBusyTerminals(terminalResult.terminals, cgroup.processes),
    systemdCgroupKill: cgroup.inServiceCgroup,
    sessionsCovered: sessionsResult.covered,
    terminalsCovered: terminalResult.covered,
  }
}

export async function startDaemon(options: DaemonOptions): Promise<RunningDaemon> {
  const startedAt = Date.now()
  await prepareDataFolder(options.dataPath)
  let stopping = false
  let hosts: Hosts | null = null
  let configSync: ConfigSyncService | null = null
  let debugPorts: DebugPortsFile | null = null

  const starting = (): Hosts => {
    if (!hosts) throw new ControlError('unavailable', 'The daemon is starting')
    return hosts
  }
  const runSyncAction = async <T>(run: (service: ConfigSyncService) => Promise<T>): Promise<T> => {
    if (!configSync) throw new ControlError('unavailable', 'Cloud sync is starting')
    try {
      return await run(configSync)
    } catch (error) {
      if (error instanceof ControlError) throw error
      throw new ControlError('unavailable', error instanceof Error ? error.message : String(error))
    }
  }
  // Set once the settings and the keys are read: checks the owner's relay(s) and applies them.
  let ownRelay: ((input: OwnRelayInput) => Promise<OwnRelayCheck>) | null = null
  let ownRelayAdd: ((input: AddOwnRelayInput) => Promise<OwnRelayCheck>) | null = null
  let ownRelayUpdate: ((input: UpdateOwnRelayInput) => Promise<OwnRelayCheck>) | null = null
  let ownRelayRemove: ((id: string) => Promise<boolean>) | null = null
  const useOwn = (input: OwnRelayInput): Promise<OwnRelayCheck> => {
    if (!ownRelay) throw new ControlError('unavailable', 'The daemon is starting')
    return ownRelay(input)
  }
  const addOwn = (input: AddOwnRelayInput): Promise<OwnRelayCheck> => {
    if (!ownRelayAdd) throw new ControlError('unavailable', 'The daemon is starting')
    return ownRelayAdd(input)
  }
  const updateOwn = (input: UpdateOwnRelayInput): Promise<OwnRelayCheck> => {
    if (!ownRelayUpdate) throw new ControlError('unavailable', 'The daemon is starting')
    return ownRelayUpdate(input)
  }
  const removeOwn = (id: string): Promise<boolean> => {
    if (!ownRelayRemove) throw new ControlError('unavailable', 'The daemon is starting')
    return ownRelayRemove(id)
  }
  const findOwnRelayTarget = (target: string): OwnRelayConfig | null => {
    const trimmed = target.trim()
    const withoutPrefix = trimmed.startsWith('own:') ? trimmed.slice('own:'.length) : trimmed
    const normalizedUrl = relayOrigin(withoutPrefix)
    return (
      settings
        .get()
        .remote.ownRelays.find(
          (entry) =>
            entry.id === withoutPrefix || (normalizedUrl !== null && entry.url === normalizedUrl),
        ) ?? null
    )
  }
  // Only the connection that opened a code may answer for it.
  const codeOwners = new Map<number, ControlConnection>()
  // Connections watching live account discovery requests (`kettu pair` and `kettu requests --watch`).
  const requestWatchers = new Set<ControlConnection>()
  // Only the control connection that initiated outbound host pairing can confirm its code.
  const hostPairOwners = new Map<number, ControlConnection>()
  const openHostPairing = (
    connection: ControlConnection,
    start: (listener: (pairing: import('@shared/remote/hosts').HostPairingState) => void) => number,
  ): { pairId: number } => {
    const running = starting()
    let pairId = 0
    pairId = start((pairing) => {
      if (pairing.state === 'added' || pairing.state === 'failed') hostPairOwners.delete(pairId)
      connection.notify({ type: 'host-pairing', pairId, pairing })
    })
    hostPairOwners.set(pairId, connection)
    connection.onClose(() => {
      if (hostPairOwners.get(pairId) === connection) {
        hostPairOwners.delete(pairId)
        running.closeHostPairing(pairId)
      }
    })
    return { pairId }
  }
  const collectBusyWork = (
    timeoutMs: number,
    excludePids?: readonly number[],
  ): Promise<DaemonBusyWorkReport> =>
    collectDaemonBusyWork({
      hosts,
      timeoutMs,
      excludePids,
      service: options.env[SERVICE_ENV] === '1',
    })

  const handlers: ControlHandlers = {
    status: async () => status(),
    'busy.get': async (params) => collectBusyWork(2_000, params?.excludePids),
    'host.socket': async ({ host }) => {
      try {
        return { path: await starting().socket(host) }
      } catch (error) {
        if (!isUnavailable(error)) throw error
        throw new ControlError('unavailable', `The ${host} host is ${error.message}`)
      }
    },
    'devices.list': async () => starting().devices(),
    'requests.get': async () => {
      const running = starting()
      const event = running.pendingDiscovery()
      const addedName = running.discoveryAddedName()
      return (
        event && {
          event,
          added: running.discoveryAdded(),
          ...(addedName ? { addedName } : {}),
        }
      )
    },
    'requests.subscribe': async (_, connection) => {
      const running = starting()
      requestWatchers.add(connection)
      connection.onClose(() => requestWatchers.delete(connection))
      const event = running.pendingDiscovery()
      const addedName = running.discoveryAddedName()
      return (
        event && {
          event,
          added: running.discoveryAdded(),
          ...(addedName ? { addedName } : {}),
        }
      )
    },
    'requests.answer': async ({ requestId, add, name }) =>
      (await starting().answerDiscovery(requestId, add, name)) ? null : 'gone',
    'devices.remove': async ({ id }) => {
      await starting().removeDevice(id)
      return null
    },
    'pair.open': async (_, connection) => {
      const running = starting()
      let codeId = 0
      codeId = running.pair((pairing) => {
        if (pairing.state === 'added' || pairing.state === 'void') codeOwners.delete(codeId)
        connection.notify({ type: 'pairing', codeId, pairing })
      })
      codeOwners.set(codeId, connection)
      connection.onClose(() => {
        codeOwners.delete(codeId)
        running.closePairing(codeId)
      })
      return { codeId }
    },
    'pair.answer': async ({ codeId, add, name }, connection) => {
      if (codeOwners.get(codeId) !== connection) {
        throw new ControlError('not_found', 'This connection opened no such code')
      }
      starting().answerPairing(codeId, add, name)
      return null
    },
    'direct.get': async () => {
      starting()
      return directReport()
    },
    'direct.port': async ({ port }) => {
      const running = starting()
      const before = running.directStatus()
      if (port !== settings.get().remote.direct.port) {
        changeSettings({ remote: { direct: { port } } })
      } else if (before?.state === 'listening') {
        return directReport()
      } else {
        running.retryDirect()
      }
      await running.directSettled(before)
      return directReport()
    },
    'direct.add': async (address) => {
      starting()
      const own = settings.get().remote.direct.addresses
      if (own.some((kept) => addressKey(kept) === addressKey(address))) {
        throw new ControlError('invalid_params', 'This address is already in the list')
      }
      if (own.length >= MAX_OWN_ADDRESSES) {
        throw new ControlError('invalid_params', `You can add up to ${MAX_OWN_ADDRESSES} addresses`)
      }
      changeSettings({ remote: { direct: { addresses: [...own, address] } } })
      return directReport()
    },
    'direct.remove': async (address) => {
      starting()
      const own = settings.get().remote.direct.addresses
      const kept = own.filter((entry) => addressKey(entry) !== addressKey(address))
      if (kept.length === own.length) {
        throw new ControlError('not_found', 'This address is not in the list')
      }
      changeSettings({ remote: { direct: { addresses: kept } } })
      return directReport()
    },
    'direct.listen': async ({ listen }) => {
      const running = starting()
      const before = running.directStatus()
      const now = settings.get().remote.direct.listen ?? null
      if (JSON.stringify(listen) !== JSON.stringify(now)) {
        changeSettings({ remote: { direct: { listen } } })
        await running.directSettled(before)
      }
      return directReport()
    },
    'direct.web': async ({ enabled }) => {
      starting()
      changeSettings({ remote: { direct: { web: enabled } } })
      return directReport()
    },
    'web-admin.get': async () => {
      starting()
      return webAdminReport()
    },
    'web-admin.set': async ({ enabled }) => {
      starting()
      changeSettings({ remote: { webRemoteAdmin: enabled } })
      return webAdminReport()
    },
    'terminal.get': async () => {
      starting()
      return terminalReport()
    },
    'terminal.set': async () => {
      starting()
      // 已配对设备默认始终允许使用终端，保留旧控制命令兼容但不再写入禁用态
      changeSettings({ remote: { terminal: true } })
      return terminalReport()
    },
    'relay.get': async () => starting().relayReport(),
    'relay.use': async ({ link }) => {
      starting()
      const parsed = parseRelayLink(link)
      if (!parsed) return { ok: false, problem: 'address' }
      return useOwn({ url: parsed.url, key: parsed.key, pin: parsed.pin })
    },
    'relay.add': async ({ link, name }) => {
      starting()
      const parsed = parseRelayLink(link)
      if (!parsed) return { ok: false, problem: 'address' }
      return addOwn({
        url: parsed.url,
        key: parsed.key,
        pin: parsed.pin,
        ...(name !== undefined ? { name } : {}),
      })
    },
    'relay.remove': async ({ target }) => {
      const running = starting()
      const entry = findOwnRelayTarget(target)
      if (!entry) throw new ControlError('not_found', `No self-hosted relay matches "${target}"`)
      await removeOwn(entry.id)
      syncProcessProxy()
      return running.relayReport()
    },
    'relay.toggle': async ({ target, enabled }) => {
      const running = starting()
      const normalized = target.trim().toLowerCase()
      if (normalized === 'official') {
        changeSettings({ remote: { officialRelay: enabled } })
        return running.relayReport()
      }
      if (normalized === 'community' || normalized === 'kettu') {
        changeSettings({ remote: { communityRelay: enabled } })
        return running.relayReport()
      }
      if (normalized === 'own') {
        changeSettings({ remote: { ownRelayEnabled: enabled } })
        syncProcessProxy()
        return running.relayReport()
      }
      const entry = findOwnRelayTarget(target)
      if (!entry) throw new ControlError('not_found', `No relay matches "${target}"`)
      const result = await updateOwn({ id: entry.id, enabled })
      if (!result.ok) {
        throw new ControlError(
          'invalid_params',
          `Could not update relay "${entry.id}": ${result.problem}`,
        )
      }
      syncProcessProxy()
      return running.relayReport()
    },
    'relay.order': async ({ targets }) => {
      const running = starting()
      const slots: string[] = []
      for (const raw of targets) {
        const token = raw.trim()
        if (!token) continue
        const lower = token.toLowerCase()
        if (lower === 'official' || lower === 'community') {
          if (!slots.includes(lower)) slots.push(lower)
          continue
        }
        const entry = findOwnRelayTarget(token)
        if (!entry) throw new ControlError('not_found', `No relay matches "${token}"`)
        const slot = `own:${entry.id}`
        if (!slots.includes(slot)) slots.push(slot)
      }
      if (slots.length === 0) {
        throw new ControlError('invalid_params', 'At least one relay target is required')
      }
      try {
        settings.reorderRelays(slots)
      } catch (error) {
        if (error instanceof SettingsError) throw new ControlError('invalid_params', error.message)
        throw error
      }
      running.relayChanged()
      return running.relayReport()
    },
    'relay.mode': async ({ mode }) => {
      const running = starting()
      if (!isRelayRoutingMode(mode)) {
        throw new ControlError('invalid_params', 'Relay mode must be "priority" or "auto"')
      }
      try {
        settings.setRelayMode(mode)
      } catch (error) {
        if (error instanceof SettingsError) throw new ControlError('invalid_params', error.message)
        throw error
      }
      running.relayChanged()
      return running.relayReport()
    },
    'relay.set': async ({ choice, official, own }) => {
      const running = starting()
      const remotePatch: {
        relay?: boolean
        officialRelay?: boolean
        communityRelay?: boolean
        ownRelayEnabled?: boolean
      } = {}
      if (choice === 'kettu') remotePatch.relay = true
      if (choice === 'off') {
        remotePatch.relay = false
        remotePatch.officialRelay = false
        remotePatch.communityRelay = false
        remotePatch.ownRelayEnabled = false
      }
      if (official !== undefined) {
        remotePatch.relay = official
        if (!official) {
          remotePatch.officialRelay = false
          remotePatch.communityRelay = false
        }
      }
      if (own !== undefined) remotePatch.ownRelayEnabled = own
      changeSettings({ remote: remotePatch })
      syncProcessProxy()
      return running.relayReport()
    },
    'proxy.get': async () => {
      starting()
      return proxyReport()
    },
    'proxy.set': async ({ proxy }) => {
      starting()
      const problem = validateDaemonCustomProxy(proxy)
      if (problem) throw new ControlError('invalid_params', problem)
      changeSettings({ proxy })
      syncProcessProxy()
      await settings.flush()
      return proxyReport()
    },
    'report.build': async ({ request }) =>
      daemonReport(
        starting(),
        { version: options.version, dataPath: options.dataPath, settings: settings.get() },
        request,
      ),
    'verbose.set': async ({ on }) => {
      starting()
      changeSettings({ diagnostics: { verboseUntil: on ? Date.now() + VERBOSE_MS : null } })
      return { until: settings.get().diagnostics.verboseUntil }
    },
    'account.reload': async () => {
      if (accountProblem !== null) {
        throw new ControlError('unavailable', `The daemon cannot use an account: ${accountProblem}`)
      }
      await account?.reload()
      return null
    },
    'hosts.list': async () => starting().knownHosts(),
    'hosts.discover': async () => starting().discoverHosts(),
    'hosts.pair': async ({ link }, connection) =>
      openHostPairing(connection, (listener) => starting().pairHost(link, listener)),
    'hosts.pairDiscovered': async ({ relayId }, connection) =>
      openHostPairing(connection, (listener) => starting().pairDiscoveredHost(relayId, listener)),
    'hosts.addSsh': async ({ address }, connection) =>
      openHostPairing(connection, (listener) => starting().addSshHost(address, listener)),
    'hosts.pairMatch': async ({ pairId, match, reverse }, connection) => {
      if (hostPairOwners.get(pairId) !== connection) {
        throw new ControlError('not_found', 'This connection opened no such pairing')
      }
      starting().matchHostPairing(pairId, match, reverse === true)
      return null
    },
    'hosts.remove': async ({ id }) => {
      await starting().removeHost(id)
      return null
    },
    'mcp.external.get': async () => {
      const status = await starting().externalMcpStatus(false)
      if (!status) throw new ControlError('unavailable', 'Agent host is not ready yet')
      return status
    },
    'mcp.external.set': async (patch) => {
      const running = starting()
      if (Object.keys(patch).length > 0) {
        changeSettings({ mcp: { kettu: { external: patch } } })
      }
      const status = await running.externalMcpStatus(false)
      if (!status) throw new ControlError('unavailable', 'Agent host is not ready yet')
      return status
    },
    'mcp.external.rotateToken': async () => {
      const status = await starting().externalMcpStatus(true)
      if (!status) throw new ControlError('unavailable', 'Agent host is not ready yet')
      return status
    },
    'agents.cli.get': async () => {
      starting()
      return resolveCliAgentsSettings(settings.get().cli?.agents)
    },
    'agents.cli.set': async ({ enabled }) => {
      starting()
      changeSettings({ cli: { agents: { enabled } } })
      await settings.flush()
      return resolveCliAgentsSettings(settings.get().cli?.agents)
    },
    'sync.status': () => runSyncAction((service) => service.getState()),
    'sync.init': () => runSyncAction((service) => service.enableFresh()),
    'sync.restore': ({ recoveryCode }) =>
      runSyncAction((service) => service.restoreWithRecoveryCode(recoveryCode)),
    'sync.handoff': (params) =>
      runSyncAction((service) => service.requestKeyHandoff(params?.targetHostId)),
    'sync.now': (params) =>
      runSyncAction((service) =>
        service.syncNow(
          params?.acceptGenerationReset ? { acceptGenerationReset: true } : undefined,
        ),
      ),
    'sync.setEnabled': ({ enabled }) => runSyncAction((service) => service.setEnabled(enabled)),
    'sync.setDomain': ({ domain, enabled }) =>
      runSyncAction((service) => service.setDomainEnabled(domain, enabled)),
    'sync.setBackend': ({ backendId }) => runSyncAction((service) => service.setBackend(backendId)),
    'sync.setAutoTrustHandoff': ({ enabled }) =>
      runSyncAction((service) => service.setAutoTrustKeyHandoff(enabled)),
    'sync.setRequireExecutableGate': ({ enabled }) =>
      runSyncAction((service) => service.setRequireExecutableGate(enabled)),
    'sync.reset': () => runSyncAction((service) => service.resetCloudVault()),
    'ssh.setup': async ({ device }) => {
      const running = starting()
      // Throws while nothing listens, before the device is added.
      const info = running.sshInfo()
      if (device) await running.addDevice(device)
      return {
        ...info,
        name: settings.get().remote.name?.trim() || os.hostname(),
        platform: process.platform,
        version: options.version,
        service: options.env[SERVICE_ENV] === '1',
      }
    },
  }
  const claimed = await claimControlSocket(options.controlSocket, (bindPath) =>
    serveControl(bindPath, handlers, (message) => log.warn(message)),
  )

  let settings: SettingsStore
  let settingsToFlush: SettingsStore | null = null
  let identity: RemoteIdentity
  let relayKey: RemoteIdentity | null = null
  let deviceKey: RemoteIdentity | null = null
  let sshPort: number | null
  let runtimeRecordPath: string | null = null
  let account: Account | null = null
  /** Why no account can be used in this run, which then goes on without one. */
  let accountProblem: string | null = null
  let relayToken: RelayToken | null = null
  let marketKeysToFlush: MarketKeys | null = null
  let sshAuditToFlush: SshAuditLog | null = null
  let nativePluginsRef: DaemonNativePlugins | null = null
  let sharingStoreToFlush: SharingStore | null = null
  let updaterRef: DaemonUpdater | null = null
  let verboseTimer: NodeJS.Timeout | null = null
  let clockJumpRef: ClockJumpWatcher | null = null
  const syncProcessProxy = (): void => {
    const current = settings.get()
    applyDaemonProcessProxy(current.proxy, options.env, ownRelayBypassUrls(current))
  }
  let started = false
  try {
    await chmod(options.controlSocket, 0o600)
    runtimeRecordPath = await writeRuntimeDaemonRecord({
      platform: process.platform,
      env: options.env,
      uid: process.getuid?.() ?? -1,
      record: {
        pid: process.pid,
        dataPath: options.dataPath,
        controlSocket: options.controlSocket,
        logDir:
          options.logDir ??
          logFolderPath({
            platform: process.platform,
            home: os.homedir(),
            env: options.env,
            cwd: process.cwd(),
          }),
        service: options.env[SERVICE_ENV] === '1',
      },
      isAlive: async (socketPath) => {
        try {
          await callControl(socketPath, 'status', undefined, 2000)
          return true
        } catch {
          return false
        }
      },
    }).catch((error) => {
      log.warn(`Could not publish runtime daemon pointer: ${(error as Error).message}`)
      return null
    })
    identity = await loadHostKey(options.dataPath, (message) => log.warn(message))
    settings = await SettingsStore.load(options.dataPath)
    settingsToFlush = settings
    // A container publishes a port chosen before it starts, which a random one cannot be.
    const wantedPort = options.env[DIRECT_PORT_ENV]?.trim()
    if (wantedPort) {
      const port = parsePort(wantedPort)
      if (port === null) {
        log.error(`${DIRECT_PORT_ENV} must be a port from 1024 to 65535; it is ignored`)
      } else if (port !== settings.get().remote.direct.port) {
        settings.update({ remote: { direct: { port } } })
      }
    }
    const wantedListen = options.env[DIRECT_LISTEN_ENV]?.trim()
    if (wantedListen) {
      const parsed = parseListenEnv(wantedListen)
      if (!parsed) {
        log.error(
          `${DIRECT_LISTEN_ENV} must be all, or names of interfaces and IP addresses separated ` +
            'by commas; direct connections do not listen until it is',
        )
      }
      settings.update({ remote: { direct: { listen: parsed ? parsed.listen : [] } } })
    }
    const wantedWebAdmin = options.env[WEB_REMOTE_ADMIN_ENV]?.trim()
    if (wantedWebAdmin) {
      const enabled = parseWebAdminEnv(wantedWebAdmin)
      if (enabled === null) {
        log.error(`${WEB_REMOTE_ADMIN_ENV} must be on/off or 1/0; it is ignored`)
      } else if (enabled !== settings.get().remote.webRemoteAdmin) {
        settings.update({ remote: { webRemoteAdmin: enabled } })
      }
    }
    const wantedRelayMode = options.env[RELAY_MODE_ENV]?.trim().toLowerCase()
    if (wantedRelayMode) {
      if (isRelayRoutingMode(wantedRelayMode)) {
        if (wantedRelayMode !== settings.get().remote.relayMode) {
          settings.setRelayMode(wantedRelayMode)
        }
      } else {
        log.error(`${RELAY_MODE_ENV} must be priority or auto; it is ignored`)
      }
    }
    sshPort = await readSshPort(options.dataPath)
    const skippedUpdate = await readSkippedUpdate(options.dataPath)
    // The daemon always serves devices; the first run picks the direct connections' port, which
    // hold on while the relay is not in use.
    if (!settings.get().remote.enabled) settings.update({ remote: { enabled: true } })
    await clearReports(options.dataPath)
    // The text main's modules write follows the daemon's language, as its hosts' does.
    const systemLocale = matchLocale([Intl.DateTimeFormat().resolvedOptions().locale])
    setLocale(resolveLocale(settings.get().general.language, systemLocale))
    syncProcessProxy()
    settings.onChange((next, changed) => {
      if (changed.has('general')) setLocale(resolveLocale(next.general.language, systemLocale))
      if (changed.has('proxy') || changed.has('remote')) syncProcessProxy()
    })
    try {
      relayKey = await loadRelayHostKey(options.dataPath)
    } catch (error) {
      log.error(`The relay cannot be used without its key: ${(error as Error).message}`)
    }
    try {
      deviceKey = await loadDeviceHostKey(options.dataPath, (message) => log.warn(message))
    } catch (error) {
      log.error(
        `Outbound host connections cannot start without a device key: ${(error as Error).message}`,
      )
    }
    const devicePlatform = await nodeSystemNameForRun().catch(() => process.platform)
    // Per-ID self-hosted relay access keys, in a 0600 file only the user can read.
    const accessKeyStore = await OwnRelayAccessKeysStore.load(
      options.dataPath,
      NO_SYSTEM_ENCRYPTION,
      (error: unknown) => {
        log.error(`The own relay access keys cannot be read: ${(error as Error).message}`)
      },
    )
    const primaryAccessKey = (): string | null => {
      const accessKeys = accessKeyStore.current()
      const remote = settings.get().remote
      for (const entry of orderedEnabledOwnRelays(remote)) {
        if (accessKeys[entry.id]) return accessKeys[entry.id]!
      }
      for (const entry of remote.ownRelays) {
        if (accessKeys[entry.id]) return accessKeys[entry.id]!
      }
      return accessKeys.default ?? null
    }
    let relayUrl = RELAY_URL
    try {
      relayUrl = relayUrlFrom(options.env[RELAY_URL_ENV])
    } catch (error) {
      log.error(`Using the relay at ${RELAY_URL} instead: ${(error as Error).message}`)
    }
    let pushUrl = PUSH_URL
    try {
      pushUrl = pushUrlFrom(options.env[PUSH_URL_ENV])
    } catch (error) {
      log.error(`Using the push gateway at ${PUSH_URL} instead: ${(error as Error).message}`)
    }
    let accountBase: string | null = null
    try {
      accountBase = accountBaseUrl(options.env)
    } catch (error) {
      accountProblem = (error as Error).message
      log.error(`The account cannot be used: ${accountProblem}`)
    }
    // `kettu login` writes the sign-in; the daemon refreshes its tokens for the relay from it.
    const hostName = (): string => settings.get().remote.name?.trim() || os.hostname()
    if (accountBase) {
      const accountLog = createLogger('account')
      const daemonDeviceId = (): Promise<string | undefined> =>
        loadAccountDeviceId(options.dataPath, (message) => accountLog.warn(message)).catch(
          (error: unknown) => {
            accountLog.warn(`Could not load account device id: ${(error as Error).message}`)
            return undefined
          },
        )
      account = await Account.load({
        file: accountFile(options.dataPath),
        api: new AccountApi(
          accountBase,
          proxiedFetch(
            () => settings.get().proxy,
            options.env,
            () => ownRelayBypassUrls(settings.get()),
          ),
        ),
        client: DAEMON_CLIENT,
        cipher: NO_SYSTEM_ENCRYPTION,
        clientInfo: async () => {
          const [osRelease, deviceId] = await Promise.all([
            nodeSystemReleaseForRun(),
            daemonDeviceId(),
          ])
          return clientInfo({
            kind: 'daemon',
            name: hostName(),
            os: osRelease,
            arch: process.arch,
            version: options.version,
            ...(deviceId ? { device_id: deviceId } : {}),
          })
        },
        deviceName: hostName,
        locale: currentLocale,
        openBrowser: () => Promise.reject(new Error('The daemon signs in with kettu login')),
        bringToFront: () => {},
        avatar: async () => null,
        failureText: () => '',
        // The daemon has no switch for Kettu's services.
        cloud: () => true,
        changed: () => {
          relayToken?.update()
          hosts?.accountChanged()
          hosts?.relayChanged()
          hosts?.settingsChanged(new Set(['remote']))
          hosts?.marketAccountChanged()
          void configSync?.onAccountChanged()
        },
        log: accountLog,
      })
    }
    const signedIn = (): boolean => account?.status().state === 'signed-in'
    const marketAccount = (): MarketAccount | null => {
      const status = account?.status()
      return settings.get().cloud.enabled && status?.state === 'signed-in'
        ? { name: status.account.name, email: status.account.email }
        : null
    }

    let admin: HostAdmin | null = null
    const daemonDiagnosticsStatus = (
      debug: DebugStatus = debugPorts?.status() ?? DEBUG_OFF,
    ): DiagnosticsStatus => ({
      recording: null,
      debug,
      canRecord: false,
      canClearVerbose: logFolder() !== null,
      canRestartNormally: false,
    })
    // Taken once the socket is this run's, so a second `kettu run` leaves the service's marker be.
    const marked = await takeDebugRun(options.dataPath).catch((error: unknown) => {
      log.warn(`Could not read the debug marker: ${(error as Error).message}`)
      return false
    })
    debugPorts = await startDebugMode(options.debug || marked, (debug) =>
      admin?.diagnosticsChanged(daemonDiagnosticsStatus(debug)),
    )
    // The marker stays with the daemon, so a `kettu run` in a shell an agent or terminal starts is
    // not taken for the service.
    const hostEnv: NodeJS.ProcessEnv = {
      ...options.env,
      ...logEnvironment(),
      ...(options.debug || marked ? { [INSPECT_ENV]: '1' } : {}),
    }
    delete hostEnv[SERVICE_ENV]
    const reportShelf = new ReportShelf(reportsFolder(options.dataPath))
    // The data folder is the user's alone, which is all that guards the keys without encryption.
    const marketKeys = await MarketKeys.load({
      file: marketKeysFile(options.dataPath),
      cipher: NO_SYSTEM_ENCRYPTION,
      plainTextAllowed: true,
      servers: () => settings.marketServers(),
      changed: (contents) => {
        hosts?.marketKeysChanged(contents)
        configSync?.localChanged()
      },
      log: createLogger('market-keys'),
    })
    marketKeysToFlush = marketKeys
    const sshSecrets = await SshSecretsStore.load({
      file: sshSecretsFile(options.dataPath),
      cipher: null,
      changed: (secrets) => {
        hosts?.sshSecretsChanged(secrets)
        configSync?.localChanged()
      },
      log: createLogger('ssh-secrets'),
    })
    const sshVault = await SshVault.load({
      file: sshVaultFile(options.dataPath),
      secrets: sshSecrets,
      changed: (snapshot) => {
        hosts?.sshVaultChanged(snapshot)
        configSync?.localChanged()
        admin?.sshVaultChanged(snapshot)
      },
      log: createLogger('ssh-vault'),
    })
    const sshAudit = new SshAuditLog(sshAuditFile(options.dataPath), createLogger('ssh-audit'))
    sshAuditToFlush = sshAudit
    const nativePluginsLog = createLogger('native-plugins')
    const logNativePlugins: LogFn = (level, message) => nativePluginsLog[level](message)
    const nativePlugins = createDaemonNativePlugins({
      dataPath: options.dataPath,
      version: options.version,
      settings,
      env: options.env,
      log: nativePluginsLog,
      recalls: recallReader({
        call: (call) => daemonMarketCall(call),
        allowed: () => daemonMarketCatalogOn(),
        log: logNativePlugins,
      }),
      keptRecalls: () => keptRecalls(options.dataPath, logNativePlugins),
    })
    nativePluginsRef = nativePlugins
    registerProtocolBridge(nativePlugins, {
      appVersion: options.version,
      stop: () => hosts?.stopProtocolBridge(),
    })
    await nativePlugins.init().catch((error: unknown) => {
      log.warn(
        `Could not initialize headless native plugins: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
    settings.onChange((_, changed) => {
      configSync?.localChanged()
      if (changed.has('marketplace')) marketKeys.prune()
    })
    // 采集静态系统与运行用户信息，供 remote-host 在 Welcome 中随 daemon 元数据一并上报。
    const daemonOs = await nodeSystemReleaseForRun().catch(() => process.platform)
    const daemonUser = (() => {
      try {
        const name = os.userInfo().username.trim()
        return name || undefined
      } catch {
        return undefined
      }
    })()
    const daemonCloudOn = (): boolean => settings.get().cloud.enabled
    const daemonMarketCatalogOn = (): boolean => marketplaceCatalogEnabled(settings.get().cloud)
    const daemonMarketRawFetch = proxiedFetch(
      () => settings.get().proxy,
      options.env,
      () => ownRelayBypassUrls(settings.get()),
    )
    const daemonMarketOrigins = accountBase ? [accountBase] : []
    const daemonMarketAuthFetch = guardKettuFetch(
      daemonMarketRawFetch,
      daemonCloudOn,
      daemonMarketOrigins,
    )
    const daemonMarketPublicFetch = guardKettuFetch(
      daemonMarketRawFetch,
      daemonCloudOn,
      daemonMarketOrigins,
      { publicMarketplace: daemonMarketCatalogOn },
    )
    const daemonMarketCall = (call: MarketCall) => {
      const signed = account
      if (!accountBase) {
        return Promise.resolve({
          error: { code: 'signed_out' as const, status: null, message: t('daemon.noAccount') },
        })
      }
      return runMarketCall(call, {
        base: accountBase,
        fetch: daemonMarketAuthFetch,
        anonymousFetch: daemonMarketPublicFetch,
        withToken: (run) =>
          daemonCloudOn() && signed
            ? signed.withAccessToken(run, (error) => error instanceof MarketUnauthorized)
            : Promise.reject(new NotSignedIn()),
        signedOut: (error) => error instanceof NotSignedIn,
        allowAnonymous: daemonMarketCatalogOn,
      })
    }
    let themesRef: ThemeStore | null = null
    let daemonAgentFolders: AgentFolders | null = null
    const running = new Hosts({
      bundleDir: options.bundleDir,
      dataPath: options.dataPath,
      version: options.version,
      systemLocale,
      daemonInfo: {
        os: daemonOs,
        arch: process.arch,
        ...(daemonUser ? { user: daemonUser } : {}),
      },
      settings: () => settings.get(),
      marketKeys: () => marketKeys.contentsForHost(),
      sshVault: () => sshVault.snapshot(),
      sshSecrets: () => sshSecrets.pushPayload(),
      onSshAudit: (record) => void sshAudit.append(record),
      onSshProbeResults: (results) => void sshVault.applyProbeResults(results),
      onSyncedDataChanged: () => configSync?.localChanged(),
      marketOAuth: (serverId, state) => void marketKeys.setOAuth(serverId, state),
      ensureProtocolBridge: (onProgress) =>
        ensureProtocolBridge(nativePlugins, (progress) => onProgress(progress.percent)),
      installMcp: (entries) => installDiscoveredMcp(settings, marketKeys, entries, log),
      mcpBackupKey: () =>
        marketKeys.ensureBackupKey().then(
          () => null,
          (error: unknown) => (error as Error).message,
        ),
      pluginSecret: (pluginId, key, value) =>
        marketKeys.setPluginSecret(pluginId, key, value).then(
          () => null,
          (error: unknown) => (error as Error).message,
        ),
      botWebhookSecret: (entryId, value) =>
        marketKeys.setBotWebhookSecret(entryId, value).then(
          () => null,
          (error: unknown) => (error as Error).message,
        ),
      botChannelSecret: (connectionId, values) =>
        marketKeys.setBotChannelSecrets(connectionId, values).then(
          () => null,
          (error: unknown) => (error as Error).message,
        ),
      providerKey: (providerId, value, addresses) =>
        marketKeys.setProviderKey(providerId, value, addresses).then(
          () => null,
          (error: unknown) => (error as Error).message,
        ),
      firstStart: (harnesses) => settings.firstStart(harnesses),
      agentUsed: (agentId) => settings.agentUsed(agentId),
      pluginThemes: () => admin?.refreshThemes(),
      pluginRecalls: (list) => void nativePlugins.applyRecalls(list),
      privateKey: identity.privateKey,
      deviceKey: deviceKey?.privateKey ?? null,
      devicePlatform,
      accessToken: async () =>
        signedIn() && account
          ? ((await account.currentToken().catch(() => null))?.token ?? null)
          : null,
      newIdentity: async () => (await newHostKey(options.dataPath)).privateKey,
      relayKey: relayKey?.privateKey ?? null,
      accessKey: primaryAccessKey,
      accessKeys: () => accessKeyStore.current(),
      relayGroups: () => account?.knownRelayGroups() ?? undefined,
      newRelayKey: async () => (await newRelayHostKey(options.dataPath)).privateKey,
      relayUrl,
      pushUrl,
      signedIn,
      accountProblem,
      accountId: () => {
        const status = account?.status()
        return status?.state === 'signed-in' ? status.account.id : null
      },
      marketAccount,
      projectMoves: (moves) =>
        settings.followMoves(moves, process.platform as 'darwin' | 'win32' | 'linux'),
      settingsCall: (call) =>
        answerSettingsCall(call, {
          settings,
          desktop: false,
          facts: () => ({
            'remote.devices': hosts?.remoteAccess().devices.length ?? null,
            'advanced.data-folder': options.dataPath,
          }),
          beforeChange: async (patch, patchOptions) => {
            const validated = validateSettingsPatch(patch)
            const merged = mergeSettings(settings.get(), validated, patchOptions)
            await assertSafeScratchSettingsOnDisk(merged, validated, {
              userDataPath: settings.dataPath,
            })
          },
          addAgent: async (harnessId, name, configDir) => {
            if (!daemonAgentFolders) throw new Error('Daemon agent registry is still starting.')
            daemonAgentFolders.remember(configDir)
            return daemonAgentFolders.add(harnessId, name, configDir, { readOnlyExisting: true })
          },
        }),
      themeCall: (call) =>
        themesRef
          ? answerThemeCall(call, {
              themes: themesRef,
              chosenId: () => settings.get().appearance.colorTheme,
              selectTheme: (id) => {
                const { colorTheme, themeComponents } = settings.get().appearance
                const installed = themesRef?.state().installed ?? []
                settings.update({ appearance: themeChoice(id, installed, themeComponents) })
                if (settings.get().appearance.colorTheme !== colorTheme) themesRef?.choose(id)
              },
            })
          : Promise.resolve({ error: 'The daemon themes store is still starting.' }),
      marketCall: daemonMarketCall,
      hostName: os.hostname(),
      env: hostEnv,
      inspector: (name, url) => debugPorts?.setInspector(name, url),
      timings: options.timings,
      sshPort,
      sshPortChanged: (port) => {
        writeSshPort(options.dataPath, port).catch((error: unknown) => {
          log.warn(`Could not keep the port for SSH: ${(error as Error).message}`)
        })
      },
      admin: async (deviceId, method, params) =>
        admin
          ? admin.answer(deviceId, method, params)
          : { error: { code: 'unavailable', message: t('hostAdmin.starting') } },
      discoveryChanged: (event) => {
        admin?.discoveryChanged(event)
        for (const watcher of requestWatchers) watcher.notify({ type: 'discovery', event })
        if (event.request.state === 'confirm' && !event.request.deviceConfirmed) {
          log.info('A device of the account asks to be added; see "kettu requests"')
        }
      },
      deviceJoined: (device, via) => {
        admin?.deviceJoined(device, via)
        log.info(`Device ${device.id} joined (${via})`)
      },
      relayUnauthorized: (token) => relayToken?.unauthorized(token),
      syncPeerNotified: (notification) => configSync?.handleIncomingPeerNotification(notification),
      syncHandoffConfirm: (prompt) => configSync?.handleIncomingKeyHandoffConfirm(prompt),
      pluginSyncBackendsChanged: () => void configSync?.onPluginBackendsChanged(),
      ownRelayCapsChanged: () => void configSync?.onAccountChanged(),
    })
    hosts = running
    if (account) {
      const signed = account
      const mainRelay = new RelayFeatures(() => readRelayFeatures(relayUrl))
      relayToken = new RelayToken({
        current: (refused) => signed.currentToken(refused),
        exchange: async () =>
          (await mainRelay.has(RELAY_TOKENS_FEATURE)) ? signed.relayToken() : null,
        signedIn,
        needed: () => true,
        send: (token, relay) => running.setToken(token, relay),
      })
    }
    const multiOwnDeps = () => ({
      list: () => settings.get().remote.ownRelays,
      keyOf: (id: string) => accessKeyStore.current()[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        await accessKeyStore.set(id, key)
      },
      deleteKeyFor: async (id: string) => {
        await accessKeyStore.delete(id)
      },
      add: (entry: Parameters<typeof settings.addOwnRelay>[0]) => settings.addOwnRelay(entry),
      update: (patch: Parameters<typeof settings.updateOwnRelay>[0]) =>
        settings.updateOwnRelay(patch),
      remove: (id: string) => settings.removeOwnRelay(id),
      flush: () => settings.flush(),
      changed: () => running.relayChanged(),
      check: async (opts: Parameters<typeof checkRelayHere>[0]) => {
        const checked = await checkRelayHere(opts)
        if (checked.ok) running.seedOwnRelayFeatures(checked.url, checked.pin, checked.features)
        return checked
      },
    })
    ownRelay = (input) => {
      const resolveTargetId = (): string => {
        const list = settings.get().remote.ownRelays
        const normalizedUrl = input.url.trim().replace(/\/+$/, '')
        const byUrl = list.find((entry) => entry.url === normalizedUrl)
        if (byUrl) return byUrl.id
        const fallback =
          list.find((entry) => entry.id === 'default') ?? (list.length === 1 ? list[0] : undefined)
        return fallback?.id ?? 'default'
      }
      return useOwnRelay(input, {
        key: () => accessKeyStore.current()[resolveTargetId()] ?? primaryAccessKey(),
        saveKey: async (key) => {
          const targetId = resolveTargetId()
          await accessKeyStore.set(targetId, key)
        },
        current: () => settings.get().remote.ownRelay,
        apply: (own) => settings.useOwnRelay(own),
        changed: () => running.relayChanged(),
        check: async (opts) => {
          const checked = await checkRelayHere(opts)
          if (checked.ok) running.seedOwnRelayFeatures(checked.url, checked.pin, checked.features)
          return checked
        },
      })
    }
    ownRelayAdd = (input) => addOwnRelay(input, multiOwnDeps())
    ownRelayUpdate = (input) => updateOwnRelay(input, multiOwnDeps())
    ownRelayRemove = (id) => removeOwnRelay(id, multiOwnDeps())
    const updaterFetch = proxiedFetch(
      () => settings.get().proxy,
      options.env,
      () => ownRelayBypassUrls(settings.get()),
    )
    const themesDir = path.join(options.dataPath, 'themes')
    const themeTweaksDir = path.join(options.dataPath, 'theme-tweaks')
    const sourcesFile = path.join(options.dataPath, 'theme-sources.json')
    const pluginThemesFile = path.join(options.dataPath, PLUGIN_THEMES_FILE)
    setThemeAppVersion(options.version)
    const [daemonThemeFolder, daemonThemeSources, daemonPluginThemes] = await Promise.all([
      readThemeFolder(themesDir),
      readThemeSources(sourcesFile),
      readPluginThemes(pluginThemesFile),
    ])
    const daemonThemeTweaks = await readThemeTweaksFolder(
      themeTweaksDir,
      (id) =>
        daemonThemeFolder.installed.find((item) => item.id === id) ??
        daemonPluginThemes.installed.find((item) => item.id === id) ??
        null,
      (id) =>
        daemonThemeFolder.packageRoots?.get(id) ?? daemonPluginThemes.packageRoots?.get(id) ?? null,
    )
    const themes = new ThemeStore(
      daemonThemeFolder,
      daemonThemeSources,
      daemonPluginThemes,
      settings.get().appearance.colorTheme || BUILTIN_THEME_ID,
      {
        dir: themesDir,
        tweaksDir: themeTweaksDir,
        initialTweaks: daemonThemeTweaks,
        sourcesFile,
        pluginFile: pluginThemesFile,
        market: {
          call: daemonMarketCall,
          cloudEnabled: daemonMarketCatalogOn,
          signedIn: () => daemonCloudOn() && account?.status().state === 'signed-in',
        },
        // The daemon has no window to show a theme in; each device shows the one it chose.
        select: () => {},
        changed: () => {
          admin?.themesChanged(themes.hostThemes())
          configSync?.localChanged()
        },
      },
    )
    themesRef = themes
    const sharingStore = await SharingStore.load(options.dataPath, {
      encrypt: async (text) => text,
      decrypt: async (encoded) => encoded,
    })
    sharingStoreToFlush = sharingStore
    const configSyncLog = createLogger('config-sync')
    const resolvedDaemonDeviceId =
      (await loadAccountDeviceId(options.dataPath, (message) => configSyncLog.warn(message)).catch(
        () => undefined,
      )) ?? os.hostname()
    const configSyncFetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      return updaterFetch(url, init ?? {})
    }) as typeof fetch
    const configSyncAccessToken = async (): Promise<string | null> => {
      if (!signedIn() || !account) return null
      return (await account.currentToken().catch(() => null))?.token ?? null
    }
    const ownRelaySyncConfigs = () => {
      const remote = settings.get().remote
      return resolveOwnRelaySyncConfigs({
        ownRelays: orderedEnabledOwnRelays(remote),
        accessKeys: accessKeyStore.current(),
        featuresFor: (relay) => running.ownRelayFeatures(relay.url, relay.pin),
        createFetch: createPinnedRelayFetch,
      })
    }
    const ownRelaySyncConfigFor = (backendId: string) => {
      const configs = ownRelaySyncConfigs()
      const targetId = parseOwnRelaySyncBackendId(backendId)
      if (targetId) return configs.find((item) => item.id === targetId) ?? null
      return (
        configs.find((item) => item.id === 'default') ??
        configs.find((item) => item.supportsSync) ??
        configs[0] ??
        null
      )
    }
    configSync = new ConfigSyncService({
      userDataPath: options.dataPath,
      getDeviceId: () => resolvedDaemonDeviceId,
      getDeviceName: hostName,
      getHostId: async () => {
        const pub = running.publicKey()
        const bytes = pub ? Buffer.from(pub, 'base64') : null
        return bytes && bytes.length === 32 ? deviceId(bytes) : null
      },
      getAccountStatus: () =>
        account?.status() ?? { state: 'signed-out', reason: null, failure: null },
      isCloudEnabled: () => settings.get().cloud.enabled,
      getAccessToken: configSyncAccessToken,
      ...(accountBase ? { accountBaseUrl: accountBase } : {}),
      ...(accountProblem !== null
        ? { officialUnavailable: `The daemon cannot use an account: ${accountProblem}` }
        : {}),
      identityCipher: NO_SYSTEM_ENCRYPTION,
      adapter: new DesktopLocalSyncAdapter({
        userDataPath: options.dataPath,
        settings,
        themes,
        sshVault,
        marketKeys,
        sshSecrets,
        ownRelayKeys: {
          read: () =>
            accessKeyStore.readForSync((reloaded) => {
              if (Object.keys(reloaded).length > 0) running.relayChanged()
            }),
          set: async (id, key) => {
            const normalized = key.trim()
            if (!normalized) return
            await accessKeyStore.set(id, normalized)
            running.relayChanged()
          },
          delete: async (id) => {
            await accessKeyStore.delete(id)
            running.relayChanged()
          },
        },
        cloudflareToken: {
          read: async () => {
            const stored = sharingStore.account()
            if (!stored) return null
            if (!stored.plainText) {
              throw new Error('Encrypted Cloudflare token cannot be decrypted in daemon mode')
            }
            return sharingStore.token()
          },
          write: async (token) => {
            const stored = sharingStore.account()
            if (stored && !stored.plainText) {
              throw new Error('Encrypted Cloudflare token cannot be modified in daemon mode')
            }
            const trimmed = typeof token === 'string' ? token.trim() : ''
            if (!trimmed) {
              if (stored) {
                sharingStore.removeAccount()
                await sharingStore.flush()
              }
              return
            }
            const currentToken = stored ? await sharingStore.token().catch(() => null) : null
            if (currentToken === trimmed) return
            const accounts = await findAccounts(configSyncFetch, trimmed)
            const preferred =
              (stored
                ? accounts.find((acc) => acc.id === stored.accountId && acc.subdomain !== null)
                : undefined) ?? accounts.find((acc) => acc.subdomain !== null)
            if (!preferred?.subdomain) {
              throw new Error(
                'Synced Cloudflare token matched no account with a workers.dev subdomain',
              )
            }
            await sharingStore.connect(preferred.id, preferred.subdomain, trimmed, true)
            await sharingStore.flush()
          },
        },
        hostAliases: {
          list: () => {
            const known = running.knownHostsSnapshot()
            if (known === null) return null
            return known
              .filter(
                (host) =>
                  !host.removed &&
                  (host.displayName !== undefined ||
                    (host.relayRoute !== undefined && host.relayRoute !== 'follow')),
              )
              .map((host) => ({
                hostId: host.id,
                ...(host.displayName !== undefined ? { displayName: host.displayName } : {}),
                ...(host.relayRoute !== undefined && host.relayRoute !== 'follow'
                  ? { relayRoute: host.relayRoute }
                  : {}),
              }))
          },
          apply: async (alias) => {
            if (alias.displayName !== undefined) {
              if (!running.setHostDisplayName(alias.hostId, alias.displayName)) {
                const pub = running.publicKey()
                const bytes = pub ? Buffer.from(pub, 'base64') : null
                if (bytes && bytes.length === 32 && (await deviceId(bytes)) === alias.hostId) {
                  const normalized = normalizeHostDisplayName(alias.displayName)
                  const next =
                    normalized === null || normalized === os.hostname() ? null : normalized
                  if (next !== settings.get().remote.name) {
                    settings.update({ remote: { name: next } })
                  }
                }
              }
            }
            if (alias.relayRoute !== undefined) {
              running.setHostRelayRoute(alias.hostId, alias.relayRoute)
            }
          },
          remove: (hostId) => {
            running.setHostDisplayName(hostId, null)
            running.setHostRelayRoute(hostId, 'follow')
          },
        },
        agentHost: {
          readSnapshot: () => running.readConfigSyncSnapshot(),
          applyChanges: (request) => running.applyConfigSyncChanges(request),
        },
        log: configSyncLog,
      }),
      listOwnRelaySyncConfigs: ownRelaySyncConfigs,
      ensureOwnRelaySyncCapabilities: async () => {
        await running.ensureOwnRelayCapabilities()
      },
      listPluginBackends: (): ConfigSyncBackendOption[] =>
        running.listPluginSyncBackends().map((backend) => ({
          id: backend.id,
          name: backend.name,
          kind: 'plugin',
          pluginId: backend.pluginId,
          settingsRevision: backend.settingsRevision,
          ...(backend.description ? { description: backend.description } : {}),
          requiresPro: false,
        })),
      createBackend: (backendId) => {
        if (backendId === 'kettu-cloud') {
          if (!accountBase) throw new Error('Account service URL is not configured')
          return new KettuCloudSyncBackend({
            accountUrl: accountBase,
            getAccessToken: configSyncAccessToken,
            deviceId: resolvedDaemonDeviceId,
            fetch: configSyncFetch,
          })
        }
        if (isOwnRelaySyncBackendId(backendId)) {
          const own = ownRelaySyncConfigFor(backendId)
          if (!own || !own.supportsSync) {
            throw new Error('Self-hosted relay sync backend is not available or lacks sync support')
          }
          return new KettuCloudSyncBackend({
            id: backendId,
            syncBaseUrl: `${own.url.replace(/\/+$/, '')}/v1/sync`,
            getAccessToken: own.getAccessKey,
            deviceId: resolvedDaemonDeviceId,
            fetch: own.fetch,
          })
        }
        if (parsePluginSyncBackendId(backendId)) {
          return createInstalledPluginSyncBackend({
            backendId,
            availableBackends: running.listPluginSyncBackends(),
            invoke: (call) => running.invokePluginSyncBackend(call),
          })
        }
        throw new Error(`Unsupported sync storage backend: ${backendId}`)
      },
      listOnlinePeers: () => running.onlinePeers(),
      sendPeerNotification: (notification) => running.sendSyncPeerNotification(notification),
      requestRemoteKeyHandoff: (params) => running.requestSyncKeyHandoff(params),
      answerRemoteKeyHandoffConfirm: (confirmId, approved, masterKeyBase64) =>
        running.answerSyncKeyHandoffConfirm(confirmId, approved, masterKeyBase64),
      fetch: configSyncFetch,
      log: configSyncLog,
    })
    running.onHostsChanged(() => {
      configSync?.onOnlinePeersChanged()
      configSync?.localChanged()
    })
    configSync.onChange((state) => admin?.syncChanged(state))
    const daemonSync = configSync
    void daemonSync
      .start()
      .then(() =>
        daemonSync.startAutomatic({
          hostReady: () => running.agentReady(),
          online: () => hasNetwork(),
          handOver: () => running.syncedChanges.ask(),
        }),
      )
      .catch((error: unknown) => {
        configSyncLog.warn(`Daemon config sync init failed: ${String(error)}`)
      })
    const updater = new DaemonUpdater({
      version: options.version,
      bundleDir: options.bundleDir,
      service: options.env[SERVICE_ENV] === '1',
      container: runsFromDockerImage(options.env),
      env: options.env,
      proxy: () => settings.get().proxy,
      ownRelayUrl: () => ownRelayBypassUrls(settings.get()),
      logDir: logFolder(),
      resumeDir: path.join(options.dataPath, RESUME_CACHE_DIR_NAME),
      releaseOptions: () => {
        const current = settings.get()
        return {
          cloudEnabled: current.cloud.enabled,
          source: current.updates.source,
          channel: current.updates.channel,
        }
      },
      fetch: ((input, init) => updaterFetch(String(input), init ?? {})) as typeof fetch,
      busyWork: (timeoutMs) => collectBusyWork(timeoutMs),
      isInitiatorOnline: (deviceId) => running.remoteAccess().online.includes(deviceId),
      onChanged: (next) => admin?.updatesChanged(next),
      skipped: skippedUpdate,
      saveSkipped: (version) => {
        writeSkippedUpdate(options.dataPath, version).catch((error: unknown) => {
          log.warn(`Could not keep the skipped update: ${String(error)}`)
        })
      },
    })
    updaterRef = updater
    running.onBusyChanged(() => updater.notifyBusyChanged())
    running.onRemoteChanged(() => updater.notifyRemoteChanged())
    const storageCleanup = createDaemonStorageCleanup({
      dataPath: options.dataPath,
      version: options.version,
      bundleDir: options.bundleDir,
      isUpdateBusy: () => {
        const status = updater.getStatus()
        return (
          status.state.kind === 'downloading' ||
          status.state.kind === 'ready' ||
          status.state.kind === 'moving' ||
          status.phase === 'accepted' ||
          status.phase === 'downloading' ||
          status.phase === 'ready' ||
          status.phase === 'moving' ||
          status.phase === 'awaiting_confirmation' ||
          status.phase === 'waiting_for_idle' ||
          status.phase === 'awaiting_host_confirmation' ||
          status.phase === 'restarting'
        )
      },
      rebuildSearchIndex: () => running.rebuildSearchIndex(),
    })
    admin = await startDaemonAdmin({
      dataPath: options.dataPath,
      version: options.version,
      settings,
      hosts: running,
      env: options.env,
      marketKeys,
      sshVault,
      sshAudit,
      themes,
      sync: configSync,
      onAgentFolders: (folders) => {
        daemonAgentFolders = folders
      },
      useOwnRelay: useOwn,
      addOwnRelay: addOwn,
      updateOwnRelay: updateOwn,
      removeOwnRelay: async (id) => {
        await removeOwn(id)
      },
      reorderRelays: async (order) => {
        settings.reorderRelays(order)
        running.relayChanged()
      },
      setRelayMode: async (mode: RelayRoutingMode) => {
        settings.setRelayMode(mode)
        running.relayChanged()
      },
      updates: updater,
      runningWork: () => collectBusyWork(2_000),
      report: async (request) =>
        bundleForDevice(
          await daemonReport(
            running,
            { version: options.version, dataPath: options.dataPath, settings: settings.get() },
            request,
          ),
          request,
          reportShelf,
        ),
      submitReport: async (ref) => {
        const shelved = reportShelf.get(ref)
        if (accountProblem !== null) {
          log.warn(`Could not submit a report: the account cannot be used: ${accountProblem}`)
        }
        if (!shelved?.request || !account) return { ok: false, reason: 'failed' }
        // Reuse the daemon's single Account instance so report submission shares its single-flight
        // refresh lock and never races with relay/market token rotations.
        return submitBundle(shelved.file, shelved.request.description, options.version, account)
      },
      attachAccount: createDaemonAccountAttacher({
        file: accountFile(options.dataPath),
        cipher: NO_SYSTEM_ENCRYPTION,
        account,
        log,
      }),
      diagnostics: {
        status: () => daemonDiagnosticsStatus(),
        clearVerbose: async () => {
          const folder = logFolder()
          if (folder) await clearDaemonVerboseRecords(folder)
        },
      },
      storage: storageCleanup,
    })
    /** Applies the detailed records setting to the daemon and its agent host, until it ends. */
    const applyVerbose = (): void => {
      if (verboseTimer) clearTimeout(verboseTimer)
      verboseTimer = null
      const until = settings.get().diagnostics.verboseUntil
      const now = Date.now()
      if (until !== null && until <= now) {
        // The change comes back here, with the setting off.
        settings.update({ diagnostics: { verboseUntil: null } })
        return
      }
      const verbose = until !== null
      // A debug run logs at the debug level whether or not detailed records are on.
      const level = verbose || debugPorts ? 'debug' : 'info'
      if (verbose !== verboseRecords())
        log.info(verbose ? 'Detailed records on' : 'Detailed records off')
      setLogLevel(level)
      setVerboseRecords(verbose)
      running.setLogLevel(level, verbose)
      if (until !== null) {
        verboseTimer = setTimeout(applyVerbose, Math.min(until - now, MAX_TIMER_MS))
        verboseTimer.unref()
      }
    }
    applyVerbose()
    settings.onChange((_, changed) => {
      if (changed.has('diagnostics')) applyVerbose()
      if (changed.has('remote')) void account?.syncClientName()
      if (changed.has('updates')) updater.settingsChanged(changed)
    })
    running.start()
    if (signedIn()) void account?.syncClientName()
    relayToken?.update()
    const clockJump = watchClockJump((jumpMs) => {
      log.info(`Wall clock jumped forward by ${Math.round(jumpMs / 1000)}s; resuming connections`)
      account?.onResume(jumpMs)
      relayToken?.resume()
      running.resume()
      configSync?.resumed()
    })
    clockJumpRef = clockJump
    // A container names its relay(s) in the environment, checked and applied at every start.
    const relayLinksRaw = options.env[RELAY_LINKS_ENV]?.trim()
    const relayLink = options.env[RELAY_LINK_ENV]?.trim()
    if (relayLinksRaw) {
      void applyRelayLinks(relayLinksRaw)
    } else if (relayLink) {
      void applyRelayLink(relayLink)
    }

    async function applyRelayLink(link: string): Promise<void> {
      const parsed = parseRelayLink(link)
      if (!parsed?.key) {
        log.error(`${RELAY_LINK_ENV} must be the link the relay printed, with its key`)
        return
      }
      const current = settings.get().remote
      const existing = current.ownRelays.find((entry) => entry.url === parsed.url)
      if (
        existing &&
        existing.enabled &&
        existing.pin === parsed.pin &&
        accessKeyStore.current()[existing.id] === parsed.key
      ) {
        return
      }
      const result = await useOwn({ url: parsed.url, key: parsed.key, pin: parsed.pin })
      if (result.ok) log.info(`Using the relay in ${RELAY_LINK_ENV}`)
      else log.error(`The relay in ${RELAY_LINK_ENV} did not pass its check: ${result.problem}`)
    }

    async function applyRelayLinks(raw: string): Promise<void> {
      const items = raw
        .split(/[\r\n,]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
      // The log names a relay by its place in the variable, since its address is the owner's own.
      for (const [index, item] of items.entries()) {
        const which = `relay ${index + 1} in ${RELAY_LINKS_ENV}`
        const parsed = parseRelayLink(item)
        if (!parsed?.key) {
          log.error(`${RELAY_LINKS_ENV} contains an invalid relay link (missing key or URL)`)
          continue
        }
        const existing = settings.get().remote.ownRelays.find((entry) => entry.url === parsed.url)
        if (existing) {
          if (
            existing.enabled &&
            existing.pin === parsed.pin &&
            accessKeyStore.current()[existing.id] === parsed.key
          ) {
            continue
          }
          const updated = await updateOwn({
            id: existing.id,
            url: parsed.url,
            key: parsed.key,
            pin: parsed.pin,
            enabled: true,
          })
          if (updated.ok) log.info(`Updated ${which}`)
          else log.error(`The ${which} failed its check: ${updated.problem}`)
          continue
        }
        const added = await addOwn({ url: parsed.url, key: parsed.key, pin: parsed.pin })
        if (added.ok) log.info(`Added ${which}`)
        else log.error(`The ${which} failed its check: ${added.problem}`)
      }
    }
    log.info(
      `Kettu daemon ${options.version} running (pid ${process.pid}), data in ${options.dataPath}`,
    )

    const stopWatchingThemes = watchThemeFolder(themesDir, () => themes.refresh({ rescan: true }))
    started = true
    let stopped: Promise<void> | null = null
    return {
      nativePlugins,
      summary: buildDaemonStartupSummary({
        version: options.version,
        pid: process.pid,
        dataPath: options.dataPath,
        controlSocket: options.controlSocket,
        remote: settings.get().remote,
        signedIn: signedIn(),
        accessKeys: accessKeyStore.current(),
      }),
      stop: () => {
        stopped ??= (async () => {
          stopping = true
          log.info('Stopping')
          if (verboseTimer) {
            clearTimeout(verboseTimer)
            verboseTimer = null
          }
          clockJump.stop()
          updater.stop()
          stopWatchingThemes()
          await configSync?.flushAutomatic()
          configSync?.stop()
          relayToken?.stop()
          account?.stop()
          await Promise.all([account?.flush(), nativePlugins.dispose(), running.stop()])
          try {
            await flushBeforeExit(
              [
                { name: 'settings', flush: () => settings.flush(EXIT_FLUSH_OPTIONS) },
                { name: 'market-keys', flush: () => marketKeys.flush() },
                { name: 'ssh-audit', flush: () => sshAudit.flush() },
                { name: 'sharing', flush: () => sharingStore.flush(EXIT_FLUSH_OPTIONS) },
              ],
              log,
            )
          } finally {
            // Held until now, so a daemon that starts meanwhile cannot run hosts beside these.
            await release(claimed, runtimeRecordPath)
          }
          log.info('Stopped')
        })()
        return stopped
      },
    }
  } finally {
    if (!started) {
      stopping = true
      if (verboseTimer) {
        clearTimeout(verboseTimer)
        verboseTimer = null
      }
      const errorText = (error: unknown): string =>
        error instanceof Error ? error.message : String(error)
      const stopQuietly = (name: string, fn: () => void): void => {
        try {
          fn()
        } catch (error) {
          log.warn(`Could not stop ${name} during startup rollback: ${errorText(error)}`)
        }
      }
      const settleQuietly = async (
        name: string,
        fn: (() => Promise<void>) | undefined,
      ): Promise<void> => {
        if (!fn) return
        try {
          await fn()
        } catch (error) {
          log.warn(`Could not clean up ${name} during startup rollback: ${errorText(error)}`)
        }
      }
      stopQuietly('clock-jump watcher', () => clockJumpRef?.stop())
      stopQuietly('updater', () => updaterRef?.stop())
      stopQuietly('config sync', () => configSync?.stop())
      stopQuietly('relay token', () => relayToken?.stop())
      stopQuietly('account', () => account?.stop())
      await Promise.all([
        settleQuietly('account', account ? () => account!.flush() : undefined),
        settleQuietly(
          'native plugins',
          nativePluginsRef ? () => nativePluginsRef!.dispose() : undefined,
        ),
        settleQuietly('hosts', hosts ? () => hosts!.stop() : undefined),
      ])
      await Promise.all([
        settleQuietly('settings', settingsToFlush ? () => settingsToFlush!.flush() : undefined),
        settleQuietly(
          'market keys',
          marketKeysToFlush ? () => marketKeysToFlush!.flush() : undefined,
        ),
        settleQuietly('ssh audit', sshAuditToFlush ? () => sshAuditToFlush!.flush() : undefined),
        settleQuietly(
          'sharing store',
          sharingStoreToFlush ? () => sharingStoreToFlush!.flush() : undefined,
        ),
      ])
      await settleQuietly('control socket', () => release(claimed, runtimeRecordPath))
    }
  }

  // Asked for as soon as the socket listens, before the key and the hosts exist.
  async function status(): Promise<DaemonStatus> {
    const keyFile = keyPath(options.dataPath)
    const idle = { state: 'idle', pid: null, restarts: 0 } as const
    return {
      version: options.version,
      pid: process.pid,
      startedAt,
      stopping,
      dataPath: options.dataPath,
      service: options.env[SERVICE_ENV] === '1',
      key: { storage: 'file', path: keyFile, private: await keyIsPrivate(keyFile) },
      hosts: hosts?.status() ?? { agent: idle, terminal: idle, remote: idle },
      connectedDevices: hosts?.connectedDevices() ?? null,
      direct: hosts?.directStatus() ?? null,
      debug: debugPorts ? { inspectors: debugPorts.status().inspectors, file: debugFile() } : null,
      ...(hosts
        ? {
            relay: hosts.relayReport(),
            webRemoteAdmin: settings.get().remote.webRemoteAdmin,
            remoteHosts: hosts.remoteHostsSummary(),
          }
        : {}),
    }
  }

  function terminalReport(): TerminalReport {
    return { allowed: true }
  }

  function webAdminReport(): WebAdminReport {
    return { enabled: settings.get().remote.webRemoteAdmin }
  }

  function directReport(): DirectReport {
    const { port, web, addresses, listen = null } = settings.get().remote.direct
    return { port, web, own: addresses, listen, status: starting().directStatus() }
  }

  function proxyReport(): ProxyReport {
    const current = settings.get()
    return buildProxyReport(current.proxy, options.env, ownRelayBypassUrls(current), true)
  }

  /** Applies a change to the settings, refused with the store's reason when it is not valid. */
  function changeSettings(patch: unknown): void {
    try {
      settings.update(patch)
    } catch (error) {
      if (error instanceof SettingsError) throw new ControlError('invalid_params', error.message)
      throw error
    }
  }
}

async function release(
  claimed: ClaimedControlSocket,
  runtimeRecordPath: string | null,
): Promise<void> {
  await claimed.release(
    runtimeRecordPath
      ? () =>
          clearRuntimeDaemonRecord(runtimeRecordPath, {
            pid: process.pid,
            controlSocket: claimed.socketPath,
          })
      : undefined,
  )
}
