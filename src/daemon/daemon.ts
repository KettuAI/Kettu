// `kettu run`: what main does in the desktop app, without windows. It holds the control socket,
// the host's key and the settings, starts the hosts and stops them in order. It alone writes the
// settings, so a change from the CLI comes through the control socket and applies at once.

import { OWN_RELAY_SYNC_BACKEND_ID, type ConfigSyncBackendOption } from '@shared/config-sync'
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
import { normalizeHostDisplayName } from '@shared/remote/hosts'
import { PUSH_URL, PUSH_URL_ENV, pushUrlFrom } from '@shared/remote/push'
import { RELAY_TOKENS_FEATURE, RELAY_URL, RELAY_URL_ENV, relayUrlFrom } from '@shared/remote/relay'
import {
  RELAY_LINK_ENV,
  parseRelayLink,
  type OwnRelayCheck,
  type OwnRelayInput,
} from '@shared/remote/own-relay'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { useOwnRelay } from '../main/own-relay'
import { loadAccessKey, saveAccessKey } from '../main/remote-identity'
import { checkRelayHere, createPinnedRelayFetch } from '../remote-host/relay-net'
import type { HostAdmin } from '../main/host-admin'
import { Account, NotSignedIn } from '../main/account'
import { accountBaseUrl, AccountApi, clientInfo, DAEMON_CLIENT } from '../main/account/service'
import { accountFile, loadAccountDeviceId } from '../main/account/store'
import { MarketUnauthorized, runMarketCall } from '../main/market-api'
import { locale as currentLocale, setLocale, t } from '../main/i18n'
import { createLogger } from '../main/log'
import { MarketKeys, marketKeysFile } from '../main/market-keys'
import {
  ensureProtocolBridge,
  registerProtocolBridge,
} from '../main/native-plugins/protocol-bridge'
import { SshAuditLog, sshAuditFile } from '../main/ssh-audit'
import { SshSecretsStore, sshSecretsFile } from '../main/ssh-secrets'
import { SshVault, sshVaultFile } from '../main/ssh-vault'
import { findAccounts } from '../main/sharing/cloudflare'
import { SharingStore } from '../main/sharing/store'
import { KettuCloudSyncBackend } from '../main/sync/cloud-backend'
import { DesktopLocalSyncAdapter } from '../main/sync/local-adapter'
import { PluginSyncStorageBackend } from '../main/sync/plugin-backend'
import { ConfigSyncService, resolveOwnRelaySyncConfig } from '../main/sync/service'
import {
  readPluginThemes,
  readThemeFolder,
  readThemeSources,
  readThemeTweaksFolder,
  ThemeStore,
} from '../main/themes'
import { installDiscoveredMcp } from '../main/mcp-install'
import { watchClockJump } from '../main/clock-jump'
import { RelayFeatures, RelayToken, readRelayFeatures } from '../main/relay-token'
import { nodeSystemNameForRun, nodeSystemReleaseForRun } from '../main/system-name'
import type { RemoteIdentity } from '../main/remote-identity'
import { SettingsStore } from '../main/settings'
import { answerSettingsCall } from '../main/settings-call'
import { answerThemeCall } from '../main/theme-call'
import { SettingsError } from '../main/settings-schema'
import { createDaemonAccountAttacher } from './account'
import { startDaemonAdmin } from './admin'
import {
  callControl,
  ControlError,
  NotRunning,
  serveControl,
  type ControlConnection,
  type ControlHandlers,
  type ControlServer,
  type DaemonBusyWorkReport,
  type DaemonStatus,
  type DirectReport,
  type ProxyReport,
  type TerminalReport,
  type WebAdminReport,
} from './control'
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
import { applyDaemonProcessProxy, ownRelayBypassUrl, proxiedFetch } from './proxy'
import { buildProxyReport } from './proxy-cli'
import { createDaemonNativePlugins, type DaemonNativePlugins } from './native-plugins'
import { keyPath } from './paths'
import { clearReports, daemonReport, reportsFolder, submitBundle } from './problem-report'
import { DaemonUpdater } from './remote-updater'
import { readSshPort, writeSshPort } from './ssh-port'
import { createStorageCleanupService } from '../main/storage-cleanup'

const log = createLogger('daemon')

/** Set in the service's environment, so the daemon can say it runs as one. */
export const SERVICE_ENV = 'KETTU_DAEMON_SERVICE'

/** Names the direct connections' port at every start, in place of the one picked on the first. */
export const DIRECT_PORT_ENV = 'KETTU_DIRECT_PORT'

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
  version: string
  bundleDir: string
  env: NodeJS.ProcessEnv
  /** `kettu run --debug`; a marker `kettu restart --debug` left asks for the same. */
  debug: boolean
  timings?: HostTimings
}

/** Something already listens on the data folder's control socket. */
export class AlreadyRunning extends Error {
  constructor(readonly pid: number | null) {
    super(
      pid === null
        ? 'Something already listens on the control socket'
        : `A Kettu daemon is already running on this data folder (pid ${pid})`,
    )
    this.name = 'AlreadyRunning'
  }
}

export interface RunningDaemon {
  /** Stops the hosts, then lets the control socket go; the same promise for every call. */
  stop(): Promise<void>
  /** 无头守护进程托管的 Tier 3 原生插件运行时（自动屏蔽桌面专属插件）。 */
  readonly nativePlugins: DaemonNativePlugins
}

/** Listens on the control socket, the lock on the data folder, unless a daemon answers on it. */
async function claimControlSocket(
  socketPath: string,
  serve: () => Promise<ControlServer>,
): Promise<ControlServer> {
  let pid: number | null = null
  try {
    pid = (await callControl(socketPath, 'status', undefined, 5000)).pid
  } catch (error) {
    // Anything else listens but does not answer as a daemon would, so it is left alone.
    if (!(error instanceof NotRunning)) throw new AlreadyRunning(null)
  }
  if (pid !== null) throw new AlreadyRunning(pid)
  // Left by a daemon that was killed.
  await rm(socketPath, { force: true })
  try {
    return await serve()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new AlreadyRunning(null)
    throw error
  }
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
  // Set once the settings and the keys are read: checks the owner's relay and switches to it.
  let ownRelay: ((input: OwnRelayInput) => Promise<OwnRelayCheck>) | null = null
  const useOwn = (input: OwnRelayInput): Promise<OwnRelayCheck> => {
    if (!ownRelay) throw new ControlError('unavailable', 'The daemon is starting')
    return ownRelay(input)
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
  const collectBusyWork = async (
    timeoutMs: number,
    excludePids?: readonly number[],
  ): Promise<DaemonBusyWorkReport> => {
    const runningHosts = hosts
    const isService = options.env[SERVICE_ENV] === '1'
    const [sessions, terminalResult] = runningHosts
      ? await Promise.all([
          runningHosts.busySessions(timeoutMs),
          runningHosts.busyTerminalsChecked(timeoutMs, excludePids),
        ])
      : [[], { terminals: [], covered: false }]
    const alreadyReportedPids = new Set<number>()
    for (const terminal of terminalResult.terminals) {
      if (typeof terminal.pid === 'number' && terminal.pid > 0) {
        alreadyReportedPids.add(terminal.pid)
      }
    }
    const cgroup = await detectServiceCgroupProcesses({
      platform: process.platform,
      daemonPid: process.pid,
      service: isService,
      terminalHostPid: runningHosts?.status().terminal.pid ?? null,
      terminalHostCovered: terminalResult.covered,
      alreadyReportedPids,
      excludePids,
    })
    return {
      sessions,
      terminals: mergeBusyTerminals(terminalResult.terminals, cgroup.processes),
      systemdCgroupKill: cgroup.inServiceCgroup,
    }
  }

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
    'relay.set': async ({ choice, official, own }) => {
      const running = starting()
      const remotePatch: { relay?: boolean; ownRelayEnabled?: boolean } = {}
      if (choice === 'kettu') remotePatch.relay = true
      if (choice === 'off') {
        remotePatch.relay = false
        remotePatch.ownRelayEnabled = false
      }
      if (official !== undefined) remotePatch.relay = official
      if (own !== undefined) remotePatch.ownRelayEnabled = own
      changeSettings({ remote: remotePatch })
      return running.relayReport()
    },
    'proxy.get': async () => {
      starting()
      return proxyReport()
    },
    'proxy.set': async ({ proxy }) => {
      starting()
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
    'sync.status': () => runSyncAction((service) => service.getState()),
    'sync.init': () => runSyncAction((service) => service.enableFresh()),
    'sync.restore': ({ recoveryCode }) =>
      runSyncAction((service) => service.restoreWithRecoveryCode(recoveryCode)),
    'sync.handoff': (params) =>
      runSyncAction((service) => service.requestKeyHandoff(params?.targetHostId)),
    'sync.now': () => runSyncAction((service) => service.syncNow()),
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
  const server = await claimControlSocket(options.controlSocket, () =>
    serveControl(options.controlSocket, handlers, (message) => log.warn(message)),
  )

  let settings: SettingsStore
  let identity: RemoteIdentity
  let relayKey: RemoteIdentity | null = null
  let deviceKey: RemoteIdentity | null = null
  let sshPort: number | null
  try {
    await chmod(options.controlSocket, 0o600)
    identity = await loadHostKey(options.dataPath, (message) => log.warn(message))
    settings = await SettingsStore.load(options.dataPath)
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
    const wantedWebAdmin = options.env[WEB_REMOTE_ADMIN_ENV]?.trim()
    if (wantedWebAdmin) {
      const enabled = parseWebAdminEnv(wantedWebAdmin)
      if (enabled === null) {
        log.error(`${WEB_REMOTE_ADMIN_ENV} must be on/off or 1/0; it is ignored`)
      } else if (enabled !== settings.get().remote.webRemoteAdmin) {
        settings.update({ remote: { webRemoteAdmin: enabled } })
      }
    }
    sshPort = await readSshPort(options.dataPath)
    // The daemon always serves devices; the first run picks the direct connections' port, which
    // hold on while the relay is not in use.
    if (!settings.get().remote.enabled) settings.update({ remote: { enabled: true } })
    await clearReports(options.dataPath)
  } catch (error) {
    await release(server, options.controlSocket)
    throw error
  }
  // The text main's modules write follows the daemon's language, as its hosts' does.
  const systemLocale = matchLocale([Intl.DateTimeFormat().resolvedOptions().locale])
  setLocale(resolveLocale(settings.get().general.language, systemLocale))
  const syncProcessProxy = (): void => {
    const current = settings.get()
    applyDaemonProcessProxy(current.proxy, options.env, ownRelayBypassUrl(current))
  }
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
  // The own relay's key, in a file only the user can read, as the host's private key is.
  let accessKey = await loadAccessKey(options.dataPath, NO_SYSTEM_ENCRYPTION).catch(
    (error: unknown) => {
      log.error(`The own relay's access key cannot be read: ${(error as Error).message}`)
      return null
    },
  )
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
    log.error(`The account cannot be used: ${(error as Error).message}`)
  }
  // `kettu login` writes the sign-in; the daemon refreshes its tokens for the relay from it.
  const hostName = (): string => settings.get().remote.name?.trim() || os.hostname()
  let account: Account | null = null
  let relayToken: RelayToken | null = null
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
          () => ownRelayBypassUrl(settings.get()),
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
    return status?.state === 'signed-in'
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
    servers: () => settings.get().marketplace.mcp,
    changed: (contents) => hosts?.marketKeysChanged(contents),
    log: createLogger('market-keys'),
  })
  const sshSecrets = await SshSecretsStore.load({
    file: sshSecretsFile(options.dataPath),
    cipher: null,
    changed: (secrets) => hosts?.sshSecretsChanged(secrets),
    log: createLogger('ssh-secrets'),
  })
  const sshVault = await SshVault.load({
    file: sshVaultFile(options.dataPath),
    secrets: sshSecrets,
    changed: (snapshot) => {
      hosts?.sshVaultChanged(snapshot)
      admin?.sshVaultChanged(snapshot)
    },
    log: createLogger('ssh-vault'),
  })
  const sshAudit = new SshAuditLog(sshAuditFile(options.dataPath), createLogger('ssh-audit'))
  const nativePlugins = createDaemonNativePlugins({
    dataPath: options.dataPath,
    version: options.version,
    settings,
    env: options.env,
    log: createLogger('native-plugins'),
  })
  registerProtocolBridge(nativePlugins, { appVersion: options.version })
  await nativePlugins.init().catch((error: unknown) => {
    log.warn(
      `Could not initialize headless native plugins: ${error instanceof Error ? error.message : String(error)}`,
    )
  })
  settings.onChange((_, changed) => {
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
  const daemonMarketCall = (call: MarketCall) => {
    const signed = account
    if (!accountBase) {
      return Promise.resolve({
        error: { code: 'signed_out' as const, status: null, message: t('daemon.noAccount') },
      })
    }
    return runMarketCall(call, {
      base: accountBase,
      fetch: proxiedFetch(
        () => settings.get().proxy,
        options.env,
        () => ownRelayBypassUrl(settings.get()),
      ),
      withToken: (run) =>
        signed
          ? signed.withAccessToken(run, (error) => error instanceof MarketUnauthorized)
          : Promise.reject(new NotSignedIn()),
      signedOut: (error) => error instanceof NotSignedIn,
      allowAnonymous: () => settings.get().cloud.enabled,
    })
  }
  let themesRef: ThemeStore | null = null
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
    providerKey: (providerId, value) =>
      marketKeys.setProviderKey(providerId, value).then(
        () => null,
        (error: unknown) => (error as Error).message,
      ),
    firstStart: (harnesses) => settings.firstStart(harnesses),
    pluginThemes: () => admin?.refreshThemes(),
    privateKey: identity.privateKey,
    deviceKey: deviceKey?.privateKey ?? null,
    devicePlatform,
    accessToken: async () =>
      signedIn() && account
        ? ((await account.currentToken().catch(() => null))?.token ?? null)
        : null,
    newIdentity: async () => (await newHostKey(options.dataPath)).privateKey,
    relayKey: relayKey?.privateKey ?? null,
    accessKey: () => accessKey,
    newRelayKey: async () => (await newRelayHostKey(options.dataPath)).privateKey,
    relayUrl,
    pushUrl,
    signedIn,
    accountId: () => {
      const status = account?.status()
      return status?.state === 'signed-in' ? status.account.id : null
    },
    marketAccount,
    settingsCall: (call) =>
      answerSettingsCall(call, {
        settings,
        desktop: false,
        facts: () => ({
          'remote.devices': hosts?.remoteAccess().devices.length ?? null,
          'advanced.data-folder': options.dataPath,
        }),
      }),
    themeCall: (call) =>
      themesRef
        ? answerThemeCall(call, {
            themes: themesRef,
            chosenId: () => settings.get().appearance.colorTheme,
            selectTheme: (id) => {
              settings.update({ appearance: { colorTheme: id } })
              themesRef?.choose(id)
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
  ownRelay = (input) =>
    useOwnRelay(input, {
      key: () => accessKey,
      saveKey: async (key) => {
        await saveAccessKey(options.dataPath, NO_SYSTEM_ENCRYPTION, key)
        accessKey = key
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
  const updaterFetch = proxiedFetch(
    () => settings.get().proxy,
    options.env,
    () => ownRelayBypassUrl(settings.get()),
  )
  const themesDir = path.join(options.dataPath, 'themes')
  const themeTweaksDir = path.join(options.dataPath, 'theme-tweaks')
  const sourcesFile = path.join(options.dataPath, 'theme-sources.json')
  const pluginThemesFile = path.join(options.dataPath, PLUGIN_THEMES_FILE)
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
      market: { call: daemonMarketCall, cloudEnabled: () => settings.get().cloud.enabled },
      // The daemon has no window to show a theme in; each device shows the one it chose.
      select: () => {},
      changed: () => admin?.themesChanged(themes.hostThemes()),
    },
  )
  themesRef = themes
  const sharingStore = await SharingStore.load(options.dataPath, {
    encrypt: async (text) => text,
    decrypt: async (encoded) => encoded,
  })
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
  const ownRelaySyncConfig = () => {
    const { ownRelayEnabled, ownRelay } = settings.get().remote
    return resolveOwnRelaySyncConfig({
      ownRelayEnabled,
      ownRelay,
      accessKey,
      features: ownRelay ? running.ownRelayFeatures(ownRelay.url, ownRelay.pin) : null,
      createFetch: createPinnedRelayFetch,
    })
  }
  configSync = new ConfigSyncService({
    userDataPath: options.dataPath,
    getDeviceId: () => resolvedDaemonDeviceId,
    getDeviceName: hostName,
    getAccountStatus: () =>
      account?.status() ?? { state: 'signed-out', reason: null, failure: null },
    isCloudEnabled: () => settings.get().cloud.enabled,
    getAccessToken: configSyncAccessToken,
    ...(accountBase ? { accountBaseUrl: accountBase } : {}),
    identityCipher: NO_SYSTEM_ENCRYPTION,
    adapter: new DesktopLocalSyncAdapter({
      userDataPath: options.dataPath,
      settings,
      themes,
      sshVault,
      marketKeys,
      sshSecrets,
      ownRelayKey: {
        read: async () => accessKey,
        write: async (key) => {
          const normalized = key && key.trim().length > 0 ? key : null
          await saveAccessKey(options.dataPath, NO_SYSTEM_ENCRYPTION, normalized)
          accessKey = normalized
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
            configSyncLog.warn(
              'Synced Cloudflare token matched no account with a workers.dev subdomain',
            )
            return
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
                  (host.relayRoute !== undefined && host.relayRoute !== 'auto')),
            )
            .map((host) => ({
              hostId: host.id,
              ...(host.displayName !== undefined ? { displayName: host.displayName } : {}),
              ...(host.relayRoute !== undefined && host.relayRoute !== 'auto'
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
                const next = normalized === null || normalized === os.hostname() ? null : normalized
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
          running.setHostRelayRoute(hostId, 'auto')
        },
      },
      agentHost: {
        readSnapshot: () => running.readConfigSyncSnapshot(),
        applyChanges: (request) => running.applyConfigSyncChanges(request),
      },
      log: configSyncLog,
    }),
    getOwnRelaySyncConfig: ownRelaySyncConfig,
    ensureOwnRelaySyncCapabilities: async () => {
      await running.ensureOwnRelayCapabilities()
    },
    listPluginBackends: (): ConfigSyncBackendOption[] =>
      running.listPluginSyncBackends().map((backend) => ({
        id: backend.id,
        name: backend.name,
        kind: 'plugin',
        pluginId: backend.pluginId,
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
      if (backendId === OWN_RELAY_SYNC_BACKEND_ID) {
        const own = ownRelaySyncConfig()
        if (!own || !own.supportsSync) {
          throw new Error('Self-hosted relay sync backend is not available or lacks sync support')
        }
        return new KettuCloudSyncBackend({
          id: OWN_RELAY_SYNC_BACKEND_ID,
          syncBaseUrl: `${own.url.replace(/\/+$/, '')}/v1/sync`,
          getAccessToken: own.getAccessKey,
          deviceId: resolvedDaemonDeviceId,
          fetch: own.fetch,
        })
      }
      if (parsePluginSyncBackendId(backendId)) {
        return new PluginSyncStorageBackend({
          backendId,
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
  running.onHostsChanged(() => configSync?.onOnlinePeersChanged())
  configSync.onChange((state) => admin?.syncChanged(state))
  void configSync.start().catch((error: unknown) => {
    configSyncLog.warn(`Daemon config sync init failed: ${String(error)}`)
  })
  const updater = new DaemonUpdater({
    version: options.version,
    bundleDir: options.bundleDir,
    service: options.env[SERVICE_ENV] === '1',
    env: options.env,
    proxy: () => settings.get().proxy,
    ownRelayUrl: () => ownRelayBypassUrl(settings.get()),
    logDir: logFolder(),
    releaseOptions: () => {
      const current = settings.get()
      return { cloudEnabled: current.cloud.enabled, source: current.updates.source }
    },
    fetch: ((input, init) => updaterFetch(String(input), init ?? {})) as typeof fetch,
    busyWork: (timeoutMs) => collectBusyWork(timeoutMs),
    onChanged: (next) => admin?.updatesChanged(next),
  })
  const daemonVersionsDir =
    path.basename(path.dirname(options.bundleDir)) === 'versions'
      ? path.dirname(options.bundleDir)
      : null
  const storageCleanup = createStorageCleanupService({
    userDataPath: options.dataPath,
    logsDir: () => logFolder(),
    platform: process.platform,
    currentVersion: options.version,
    updaterCacheDir: null,
    dmgFolder: null,
    daemonTmpDir: os.tmpdir(),
    daemonVersionsDir,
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
    log: createLogger('storage-cleanup'),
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
    useOwnRelay: useOwn,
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
  let verboseTimer: NodeJS.Timeout | null = null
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
  })
  running.start()
  if (signedIn()) void account?.syncClientName()
  relayToken?.update()
  const clockJump = watchClockJump((jumpMs) => {
    log.info(`Wall clock jumped forward by ${Math.round(jumpMs / 1000)}s; resuming connections`)
    relayToken?.resume()
    running.resume()
  })
  // A container names its relay in the environment, checked and applied at every start.
  const relayLink = options.env[RELAY_LINK_ENV]?.trim()
  if (relayLink) void applyRelayLink(relayLink)

  async function applyRelayLink(link: string): Promise<void> {
    const parsed = parseRelayLink(link)
    if (!parsed?.key) {
      log.error(`${RELAY_LINK_ENV} must be the link the relay printed, with its key`)
      return
    }
    const current = settings.get().remote
    if (
      current.ownRelayEnabled &&
      current.ownRelay?.url === parsed.url &&
      current.ownRelay.pin === parsed.pin &&
      accessKey === parsed.key
    ) {
      return
    }
    const result = await useOwn({ url: parsed.url, key: parsed.key, pin: parsed.pin })
    if (result.ok) log.info(`Using the relay at ${parsed.url}`)
    else log.error(`The relay in ${RELAY_LINK_ENV} did not pass its check: ${result.problem}`)
  }
  log.info(
    `Kettu daemon ${options.version} running (pid ${process.pid}), data in ${options.dataPath}`,
  )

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
    const { port, web, addresses } = settings.get().remote.direct
    return { port, web, own: addresses, status: starting().directStatus() }
  }

  function proxyReport(): ProxyReport {
    const current = settings.get()
    return buildProxyReport(current.proxy, options.env, ownRelayBypassUrl(current), true)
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

  let stopped: Promise<void> | null = null
  return {
    nativePlugins,
    stop: () => {
      stopped ??= (async () => {
        stopping = true
        log.info('Stopping')
        clockJump.stop()
        updater.stop()
        configSync?.stop()
        relayToken?.stop()
        account?.stop()
        await Promise.all([nativePlugins.dispose(), running.stop()])
        await Promise.all([
          settings.flush(),
          marketKeys.flush(),
          sshAudit.flush(),
          sharingStore.flush(),
        ])
        // Held until now, so a daemon that starts meanwhile cannot run hosts beside these.
        await release(server, options.controlSocket)
        log.info('Stopped')
      })()
      return stopped
    },
  }
}

async function release(server: ControlServer, socketPath: string): Promise<void> {
  await server.close()
  await rm(socketPath, { force: true })
}
