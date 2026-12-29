// Entry of the `kettu` CLI under Node.js, built into out/daemon/main.cjs beside the hosts' bundles.

import { blockInspectorSignal } from '@shared/log/debug-inspector'
import { tightenDir, tightenFile } from '@shared/log/make-folder'
import { logProcessFailures, openProcessLog, writeLog } from '@shared/log/process-log'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { mcpBridgeFile } from '@shared/mcp-bridge'
import { addressText } from '@shared/remote/address'
import type { OwnRelayProblem } from '@shared/remote/own-relay'
import {
  createShortPairingCode,
  redeemShortPairingCode,
  revokeShortPairingCode,
  type ShortPairingFetch,
} from '@shared/remote/short-pairing'
import type { RelayReport } from '@shared/remote/status'
import {
  parseReportRequest,
  reportIssueUrl,
  type ReportBuildResult,
  type ReportRequest,
  type ReportSubmitFailure,
} from '@shared/report'
import type { ProxySettings } from '@shared/settings'
import { version } from '../../package.json'
import { applyProxy } from '../agent-host/shell-env'
import { AccountApi, accountBaseUrl, clientInfo } from '../main/account/service'
import { accountFile, loadAccountDeviceId, readAccount } from '../main/account/store'
import { readJsonFile } from '../main/json-file'
import { parseSettingsFile, SettingsError } from '../main/settings-schema'
import { nodeSystemReleaseForRun } from '../main/system-name'
import { accountLine, login, logout } from './account'
import { formatDaemonPerfOutput } from './perf'
import { runAgentsCli } from './agents-cli'
import { HELP, parseCommand, PROXY_HELP, type Command } from './args'
import { isWslLinux, runLoopbackBridge } from './bridge'
import {
  callControl,
  connectControl,
  ControlError,
  NotRunning,
  type ControlClient,
  type DaemonStatus,
} from './control'
import { AlreadyRunning, SERVICE_ENV, startDaemon, type RunningDaemon } from './daemon'
import {
  createOutputErrorRecorder,
  endWithOutput,
  ignoreOutputErrors,
  writeOutputSafely,
  type OutputStreamName,
} from './closed-output'
import { markDebugRun, unmarkDebugRun } from './debug'
import { changePort, directReport, showDirect } from './direct'
import {
  addHostSsh,
  discoveredHostsReport,
  hostsReport,
  pairHostDiscovered,
  pairHostLink,
} from './host-cli'
import {
  checkDataFolder,
  checkLogFolder,
  DataFolderError,
  NO_SYSTEM_ENCRYPTION,
  prepareDaemonLogFolder,
  prepareDataFolder,
  privateFolder,
} from './key'
import { runExternalMcpCommand, type ExternalMcpCommand } from './mcp-cli'
import { noRecordsText, parseTime, readLogs, startLogFollow, type LogFilter } from './logs'
import { pairDevice, pairSshForward } from './pair'
import { downloadVerifiedPackage, RESUME_CACHE_DIR_NAME } from './package-download'
import {
  daemonPart,
  inspectReportSettings,
  logsOnlyReport,
  reportsFolder,
  submitCliBundle,
  type InspectedReportSettings,
} from './problem-report'
import { ReportOutputError, checkReportOutput, isDiskRefusal, saveReport } from './report-output'
import { escapeControlChars } from './terminal-text'
import { runRequestCommand, watchRequests } from './requests'
import { DaemonSignIn } from './sign-in'
import { ownRelayBypassUrls, proxiedFetch, type OwnRelayBypassInput } from './proxy'
import { runProxyCommand, type ProxyCliCommand } from './proxy-cli'
import {
  controlSocketPath,
  DATA_ENV,
  dataPath,
  HomeDirectoryError,
  logFolderPath,
  logPath,
  safeHome,
  safeSystemUser,
  safeUid,
} from './paths'
import { terminalQuestions, type ConfirmTerminal } from './questions'
import { devicesReport, runningReport, stoppedReport, webAdminReport } from './report'
import { stoppedSettingsWarning } from './settings-guard'
import { reportSyncNow, reportSyncSetEnabled, syncInitReport, syncStatusReport } from './sync-cli'
import { guardStart } from './start-guard'
import { terminalCommand } from './terminal'
import { confirmDaemonRestart, type RestartGuardAction } from './restart-guard'
import {
  formatDaemonStartLine,
  formatDaemonStopLine,
  SERVICE_OUTPUT_TRIM_INTERVAL_MS,
  trimServiceOutputLog,
} from './run-output'
import { runWithShutdownSignals } from './run-signals'
import { resolveCliDaemonTarget, resolveServiceInstallTarget } from './runtime'
import {
  inspectSystemdService,
  installService,
  isServiceInstalled,
  restartService,
  runTool,
  serviceCommand,
  ServiceError,
  uninstallService,
  type ServiceDeps,
} from './service'
import { daemonUserAgent, RELEASES_ENV, resolveReleaseSources, update, UpdateError } from './update'

const SUPPORTED: readonly NodeJS.Platform[] = ['darwin', 'linux']
const START_WAIT_MS = 20_000
const STOP_WAIT_MS = 15_000

/** A failure the CLI reports in a line of its own, without a stack. */
class Failure extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message)
  }
}

/** The exit code of a command that needs the daemon when none runs, as `kettu status` exits. */
const NOT_RUNNING = 3

const out = (text: string): void => void process.stdout.write(text)
/** How the commands that give access tell whether a person is at the terminal. */
const confirmTerminal = (): ConfirmTerminal => ({
  error: (message) => void process.stderr.write(`kettu: ${message}\n`),
  stdinIsTTY: process.stdin.isTTY === true,
  stdoutIsTTY: process.stdout.isTTY === true,
})
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The login name; none where the uid has no passwd entry, as in some containers. */
function systemUser(): string | undefined {
  return safeSystemUser()
}

/** The daemon's status, or null when it is not running. */
async function statusOf(socket: string): Promise<DaemonStatus | null> {
  try {
    return await callControl(socket, 'status', undefined)
  } catch (error) {
    if (error instanceof NotRunning) return null
    throw error
  }
}

const UNUSABLE_SOCKET_CODES = new Set(['ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'])

/** Probes a candidate socket during Linux auto-discovery, deferring path errors to checkDataFolder. */
async function probeStatusOf(socket: string): Promise<DaemonStatus | null> {
  try {
    return await statusOf(socket)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && UNUSABLE_SOCKET_CODES.has(code)) return null
    throw error
  }
}

/** 在 `kettu restart` / `kettu update` 重启服务前检查活跃内置终端与服务 cgroup 后台进程并请求确认。 */
async function confirmServiceRestart(
  socket: string,
  running: DaemonStatus,
  action: RestartGuardAction,
  force: boolean,
): Promise<boolean> {
  const questions = terminalQuestions(process.stdin, process.stdout)
  try {
    return await confirmDaemonRestart({
      action,
      force,
      running,
      platform: process.platform,
      callerPid: process.pid,
      fetchBusyWork: (excludePids) => callControl(socket, 'busy.get', { excludePids }, 5_000),
      terminal: {
        write: out,
        error: (message) => void process.stderr.write(`kettu: ${message}\n`),
        interactive: process.stdin.isTTY === true,
        ask: (question) => questions.ask(question),
      },
    })
  } finally {
    questions.close()
  }
}

const RELAY_READY_WAIT_MS = 3_000

/** Waits briefly for a just-enabled relay to finish connecting so pairing links carry it. */
async function waitForRelay(client: ControlClient, signal: AbortSignal): Promise<RelayReport> {
  let relay = await client.call('relay.get', undefined)
  const needsWait = (report: RelayReport): boolean =>
    report.state === 'on' &&
    (report.relays.length === 0 ||
      report.relays.every(({ connection }) => connection.state === 'connecting'))
  const deadline = Date.now() + RELAY_READY_WAIT_MS
  while (!signal.aborted && needsWait(relay) && Date.now() < deadline) {
    await delay(300)
    if (signal.aborted) break
    relay = await client.call('relay.get', undefined)
  }
  return relay
}

function relayPairingWarning(relay: RelayReport): string | null {
  if (relay.own) return null
  if (relay.state === 'signed_out' && relay.accountProblem) {
    return (
      `Note: the daemon cannot use a Kettu account: ${relay.accountProblem}.\n` +
      'This pairing code only works on the same local network or VPN.'
    )
  }
  if (relay.state === 'signed_out') {
    return (
      'Note: this computer is not signed in to a Kettu account and has no relay configured.\n' +
      'This pairing code only works on the same local network or VPN.\n' +
      'To connect from a phone over the internet, press Ctrl-C and run `kettu login` first.'
    )
  }
  if (relay.state === 'off') {
    return (
      'Note: relays are turned off, so this pairing code only works on the same local network or VPN.\n' +
      'Run `kettu relay kettu` or `kettu relay use <link>` to connect from anywhere.'
    )
  }
  return null
}

function shortPairingConfig(
  proxy: ProxySettings,
  ownRelayUrls: OwnRelayBypassInput = null,
): { base: string; fetch: ShortPairingFetch } | null {
  try {
    const base = accountBaseUrl(process.env)
    return {
      base,
      fetch: (url, init) =>
        proxiedFetch(
          () => proxy,
          process.env,
          () => ownRelayUrls,
        )(url, init ?? {}),
    }
  } catch {
    return null
  }
}

async function pair(
  socket: string,
  data: string,
  command: Extract<Command, { kind: 'pair' }>,
): Promise<number> {
  let client: ControlClient
  try {
    client = await connectControl(socket)
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    throw error
  }
  const stop = new AbortController()
  const abort = (): void => stop.abort()
  process.once('SIGINT', abort)
  const questions = terminalQuestions(process.stdin, process.stdout)
  try {
    const { status, web } = await client.call('direct.get', undefined)
    const relay = await waitForRelay(client, stop.signal)
    if (stop.signal.aborted) return 130
    const own = relay.own
    const directWeb = web === true
    const ssh = pairSshForward(process.env, status, directWeb, os.hostname())
    const settings = await readSettings(data)
    const shortConfig = settings.cloud.enabled
      ? shortPairingConfig(settings.proxy, ownRelayBypassUrls(settings))
      : null
    if (command.code && !shortConfig) {
      out(
        settings.cloud.enabled
          ? 'The Kettu account service URL is invalid, which 8-character codes need. Use the link instead.\n\n'
          : "8-character codes need Kettu's cloud services, which are off here. Use the link instead.\n\n",
      )
    }
    return await pairDevice(
      client,
      { ...confirmTerminal(), write: out, ask: questions.ask },
      stop.signal,
      {
        ssh,
        ownRelayWeb: own?.web ? own.url : null,
        directWeb,
        noQr: command.noQr,
        yes: command.yes,
        relayWarning: relayPairingWarning(relay),
        watchDiscovery: true,
        discoverable: relay.state === 'on',
        shortCodeOffered: shortConfig !== null && !command.code,
        ...(command.code && shortConfig
          ? {
              createShortCode: async (link: string, expiresAt: number) =>
                (
                  await createShortPairingCode({
                    base: shortConfig.base,
                    link,
                    expiresAt,
                    fetch: shortConfig.fetch,
                    signal: stop.signal,
                  })
                )?.code ?? null,
              revokeShortCode: (code: string) =>
                revokeShortPairingCode({
                  base: shortConfig.base,
                  code,
                  fetch: shortConfig.fetch,
                }),
            }
          : {}),
      },
    )
  } catch (error) {
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  } finally {
    questions.close()
    process.off('SIGINT', abort)
  }
}

/** A command of `kettu direct`, which goes through the running daemon's control socket. */
async function direct(
  socket: string,
  command: Extract<
    Command,
    {
      kind:
        'direct' | 'direct-port' | 'direct-add' | 'direct-remove' | 'direct-listen' | 'direct-web'
    }
  >,
): Promise<number> {
  try {
    switch (command.kind) {
      case 'direct': {
        const client = await connectControl(socket)
        try {
          return await showDirect(client, out)
        } finally {
          client.close()
        }
      }
      case 'direct-port': {
        const client = await connectControl(socket)
        const questions = terminalQuestions(process.stdin, process.stdout)
        try {
          return await changePort(
            client,
            {
              write: out,
              error: (message) => void process.stderr.write(`kettu: ${message}\n`),
              interactive: process.stdin.isTTY === true,
              ask: (question) => questions.ask(question),
            },
            command.port,
            command.yes,
          )
        } finally {
          questions.close()
          client.close()
        }
      }
      case 'direct-add':
        await callControl(socket, 'direct.add', command.address)
        out(`Added ${addressText(command.address)}, which devices try first.\n`)
        return 0
      case 'direct-remove':
        await callControl(socket, 'direct.remove', command.address)
        out(`Removed ${addressText(command.address)}.\n`)
        return 0
      case 'direct-listen': {
        const report = await callControl(socket, 'direct.listen', { listen: command.listen })
        out(directReport(report))
        return report.status?.state === 'failed' ? 1 : 0
      }
      case 'direct-web': {
        const report = await callControl(socket, 'direct.web', { enabled: command.enabled })
        out(directReport(report))
        return 0
      }
    }
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** `kettu mcp [status|on|off|http on|http off|port|rotate-token]` */
async function externalMcp(socket: string, command: ExternalMcpCommand): Promise<number> {
  try {
    return await runExternalMcpCommand(
      { call: (method, params) => callControl(socket, method, params) },
      command,
      {
        write: out,
        error: (message) => void process.stderr.write(`kettu: ${message}\n`),
      },
    )
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** `kettu web-admin`, with `on` or `off` to change it, through the running daemon. */
async function webAdmin(
  socket: string,
  command: Extract<Command, { kind: 'web-admin' | 'web-admin-set' }>,
): Promise<number> {
  try {
    const report =
      command.kind === 'web-admin'
        ? await callControl(socket, 'web-admin.get', undefined)
        : await callControl(socket, 'web-admin.set', { enabled: command.enabled })
    out(webAdminReport(report.enabled))
    return 0
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** `kettu terminal`, through the running daemon. */
async function terminal(
  socket: string,
  command: Extract<Command, { kind: 'terminal' | 'terminal-set' }>,
): Promise<number> {
  try {
    out(await terminalCommand(socket, command))
    return 0
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** What a check of the owner's relay that did not pass says, by its problem. */
const RELAY_PROBLEMS: Record<OwnRelayProblem, string> = {
  address: 'That is not a relay address. Paste the link the relay printed.',
  kettu: 'That is the Kettu relay. Run kettu relay kettu to use it.',
  http: 'Use https. Only a relay on this computer itself may use http.',
  key: 'The link has no access key. On the relay, kettu-relay link prints the link with its key.',
  unreachable: 'Cannot reach the relay. Check that it runs and that its port is open.',
  certificate: 'The relay showed a certificate that is not valid, or not the pinned one.',
  not_kettu: 'That address does not answer as a Kettu relay.',
  protocol: 'That relay speaks another protocol. Update the relay or this computer.',
  no_access_key: 'That relay takes no access key, so it is not a relay of your own.',
  key_refused:
    'The relay refused this key. On the relay, kettu-relay link prints the link with its current key.',
  duplicate: 'A self-hosted relay with that URL is already configured.',
  limit_reached: 'Maximum number of saved or enabled self-hosted relays reached.',
  not_found: 'No self-hosted relay with that ID exists.',
  invalid_name: 'Relay name must be at most 64 characters without control characters.',
}

/** Formats one self-hosted relay line for `kettu relay` output. */
function formatOwnRelayLine(own: NonNullable<RelayReport['own']>): string {
  const { id, name, url, enabled, rtt, version, pinned, connection } = own
  const label = name ? `${name} (${id ?? url})` : id ? `${id} (${url})` : url
  const ownState =
    enabled === false
      ? 'disabled'
      : (connection?.state ?? (rtt !== null ? 'connected' : 'connecting'))
  const facts = [
    ownState,
    ...(enabled === false || rtt === null ? [] : [`${rtt} ms`]),
    ...(version ? [`relay ${version}`] : []),
    ...(pinned ? ['certificate pinned'] : []),
  ]
  return `Self-hosted relay ${label}: ${facts.join(', ')}.`
}

/** The relays as `kettu relay` says them. */
function relayLine(report: RelayReport): string {
  const lines: string[] = []
  if (report.state === 'signed_out' && report.accountProblem) {
    lines.push(`The Kettu relay: off, since no account can be used: ${report.accountProblem}.`)
  } else if (report.state === 'signed_out') {
    lines.push('The Kettu relay, once this computer is signed in: run kettu login.')
  } else if (report.state === 'on') {
    const state = report.relays[0]?.connection.state ?? 'connecting'
    const connected = report.relays.some(({ connection }) => connection.state === 'connected')
    const pools: string[] = []
    if (report.officialEnabled) pools.push('Quality Pool')
    if (report.communityEnabled !== false) pools.push('Sponsor Pool')
    const poolSuffix = pools.length > 0 ? ` (${pools.join(', ')})` : ''
    lines.push(`The Kettu relay${poolSuffix}: ${connected ? 'connected' : state}.`)
  }
  const activeOwn =
    report.ownRelays && report.ownRelays.length > 0
      ? report.ownRelays.filter((entry) => entry.enabled !== false)
      : report.own
        ? [report.own]
        : []
  for (const own of activeOwn) {
    lines.push(formatOwnRelayLine(own))
  }
  if (lines.length === 0) {
    return 'No relay: devices connect directly, over a VPN or over SSH.\n'
  }
  return `${lines.join('\n')}\n`
}

/** Detailed multi-relay configuration and status for `kettu relay list`. */
function relayListText(report: RelayReport): string {
  const lines: string[] = []
  const mode = report.mode ?? 'priority'
  lines.push(`Mode: ${mode}`)
  if (report.order && report.order.length > 0) {
    lines.push(`Order: ${report.order.join(' > ')}`)
  }
  const officialStatus = !report.officialEnabled
    ? 'off'
    : report.state === 'signed_out'
      ? 'signed out'
      : report.state === 'on'
        ? report.officialRelays?.some((r) => r.connection.state === 'connected')
          ? 'connected'
          : (report.officialRelays?.[0]?.connection.state ?? 'connecting')
        : 'off'
  const communityStatus =
    report.communityEnabled === false
      ? 'off'
      : report.state === 'signed_out'
        ? 'signed out'
        : report.state === 'on'
          ? (report.communityRelays ?? report.relays).some(
              (r) => r.connection.state === 'connected',
            )
            ? 'connected'
            : ((report.communityRelays ?? report.relays)[0]?.connection.state ?? 'connecting')
          : 'off'
  lines.push(`Quality Relay Pool (official): ${officialStatus}`)
  lines.push(`Sponsor Relay Pool (community): ${communityStatus}`)
  const savedOwn = report.ownRelays ?? (report.own ? [report.own] : [])
  if (savedOwn.length === 0) {
    lines.push('Self-hosted relays: none')
  } else {
    lines.push('Self-hosted relays:')
    for (const own of savedOwn) {
      lines.push(`  - ${formatOwnRelayLine(own)}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** `kettu relay`, with `list`, `add`, `remove`, `enable`, `disable`, `order`, `mode`, `use`, `kettu`, `own`, or `off`. */
async function relay(
  socket: string,
  command: Extract<
    Command,
    {
      kind:
        | 'relay'
        | 'relay-list'
        | 'relay-use'
        | 'relay-add'
        | 'relay-remove'
        | 'relay-toggle'
        | 'relay-order'
        | 'relay-mode'
        | 'relay-set'
    }
  >,
): Promise<number> {
  try {
    if (command.kind === 'relay-use') {
      const result = await callControl(socket, 'relay.use', { link: command.link }, 60_000)
      if (!result.ok) {
        process.stderr.write(`kettu: ${RELAY_PROBLEMS[result.problem]}\n`)
        return 1
      }
      out(
        `Using your own relay at ${result.url}. Devices online now moved over with this computer.\n`,
      )
      return 0
    }
    if (command.kind === 'relay-add') {
      const result = await callControl(
        socket,
        'relay.add',
        { link: command.link, ...(command.name !== undefined ? { name: command.name } : {}) },
        60_000,
      )
      if (!result.ok) {
        process.stderr.write(`kettu: ${RELAY_PROBLEMS[result.problem]}\n`)
        return 1
      }
      out(`Added self-hosted relay ${result.id ? `${result.id} (${result.url})` : result.url}.\n`)
      return 0
    }
    if (command.kind === 'relay-list') {
      const report = await callControl(socket, 'relay.get', undefined)
      out(relayListText(report))
      return 0
    }
    if (command.kind === 'relay-remove') {
      const report = await callControl(socket, 'relay.remove', { target: command.target })
      out(relayListText(report))
      return 0
    }
    if (command.kind === 'relay-toggle') {
      const report = await callControl(socket, 'relay.toggle', {
        target: command.target,
        enabled: command.enabled,
      })
      out(relayListText(report))
      return 0
    }
    if (command.kind === 'relay-order') {
      const report = await callControl(socket, 'relay.order', { targets: command.targets })
      out(relayListText(report))
      return 0
    }
    if (command.kind === 'relay-mode') {
      const report = await callControl(socket, 'relay.mode', { mode: command.mode })
      out(relayListText(report))
      return 0
    }
    const report =
      command.kind === 'relay'
        ? await callControl(socket, 'relay.get', undefined)
        : await callControl(socket, 'relay.set', {
            ...(command.official !== undefined ? { official: command.official } : {}),
            ...(command.own !== undefined ? { own: command.own } : {}),
          })
    out(relayLine(report))
    return 0
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** Runs an install script with its output on this terminal, and resolves to its exit code. */
async function runInstallScript(
  script: string,
  args: string[],
  env: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-update-'))
  try {
    const file = path.join(dir, 'install.sh')
    await writeFile(file, script)
    return await new Promise<number>((resolve, reject) => {
      spawn('/bin/sh', [file, ...args], { stdio: 'inherit', env: { ...baseEnv, ...env } })
        .once('error', reject)
        .once('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)))
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * `kettu ssh-setup`: what the desktop app connects with when it adds this computer over SSH, as
 * one line of JSON, once the device its request names is added. The login it came over proves the
 * device is the owner's, as pairing would.
 */
async function sshSetup(socket: string, request: string | null): Promise<number> {
  let params: unknown = {}
  if (request !== null) {
    try {
      params = JSON.parse(request)
    } catch {
      throw new Failure('The request is not JSON', 2)
    }
  }
  const started = Date.now()
  for (;;) {
    try {
      const setup = await callControl(socket, 'ssh.setup', params as { device: null })
      out(`${JSON.stringify(setup)}\n`)
      return 0
    } catch (error) {
      if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
      // A daemon the install just started may not take channels yet.
      const starting = error instanceof ControlError && error.code === 'unavailable'
      if (starting && Date.now() - started < START_WAIT_MS) {
        await delay(500)
        continue
      }
      if (error instanceof ControlError) throw new Failure(error.message)
      throw error
    }
  }
}

/** The settings as the daemon last wrote them, read and never written. */
async function readSettings(data: string) {
  const read = await readJsonFile(path.join(data, 'settings.json'))
  return parseSettingsFile(read.kind === 'ok' ? read.value : { version: 1 }).settings
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** What `kettu report` says when a report was saved but not submitted. */
const NOT_SUBMITTED: Record<ReportSubmitFailure, string> = {
  too_large:
    'The report is too large to submit; attach the saved file to an issue, or choose a shorter range or fewer extras',
  rate_limited:
    'Too many reports were submitted today; attach the saved file to an issue, or submit it tomorrow',
  unauthorized: 'The sign-in has ended; run kettu login, then kettu report again',
  signed_out: 'Not signed in; run kettu login, then kettu report again',
  network: 'Could not reach Kettu; check the connection and run kettu report --submit again',
  failed: 'The report could not be submitted',
}

/**
 * `kettu report`: the running daemon builds the bundle with its agents and sessions; without one,
 * it is the logs and settings alone. Either way the zip moves to where the owner said, and its
 * files are listed to look through before it is shared, then it is submitted with the daemon's
 * sign-in when the owner asks.
 */
async function report(
  socket: string,
  data: string,
  logs: string,
  command: Extract<Command, { kind: 'report' }>,
): Promise<number> {
  const questions =
    process.stdin.isTTY === true ? terminalQuestions(process.stdin, process.stdout) : null
  let built: ReportBuildResult | null = null
  let scratch: string | null = null
  try {
    const output = path.resolve(command.output ?? `kettu-report-${stamp(new Date())}.zip`)
    await checkReportOutput(output)
    let description = command.description
    if (description === null) {
      if (!questions) throw new Failure('Say what happened with --message', 2)
      description = (await questions.ask('What happened? '))?.trim() || null
      if (description === null) throw new Failure('Say what happened to save a report', 2)
    }
    let request: ReportRequest
    try {
      request = parseReportRequest({
        description,
        range: { kind: command.range },
        extras: command.extras,
        context: null,
      })
    } catch (error) {
      throw new Failure((error as Error).message, 2)
    }
    let from: string
    let inspectedSettings: InspectedReportSettings | null = null
    try {
      // A bundle with recent messages or crash dumps takes a while to pack.
      built = await callControl(socket, 'report.build', { request }, 180_000)
      from = reportsFolder(data)
    } catch (error) {
      if (error instanceof ControlError) throw new Failure(error.message)
      if (!(error instanceof NotRunning)) throw error
      process.stderr.write(
        'kettu: the daemon is not running, so the report holds the logs and settings alone\n',
      )
      inspectedSettings = await inspectReportSettings(data)
      if (inspectedSettings.warning) {
        process.stderr.write(`kettu: warning: ${inspectedSettings.warning}\n`)
      }
      scratch = await mkdtemp(path.join(os.tmpdir(), 'kettu-report-'))
      from = scratch
      built = await logsOnlyReport(
        request,
        daemonPart(version, null, inspectedSettings.status),
        inspectedSettings.settings,
        logs,
        scratch,
      )
    }
    if (!built.ok) {
      throw new Failure(
        built.reason === 'too_large'
          ? 'The report is too large; choose a shorter range or fewer extras'
          : `No report: ${built.message}`,
      )
    }
    // Only a bundle where the daemon writes them is moved.
    if (path.dirname(path.resolve(built.file)) !== path.resolve(from)) {
      throw new Failure('The daemon put the report somewhere else')
    }
    await saveReport(built.file, output)
    const width = Math.max(...built.files.map((file) => file.path.length))
    out(
      `Saved the report to ${output} (${sizeText(built.size)}). It holds:\n` +
        built.files
          .map((file) => `  ${file.path.padEnd(width)}  ${sizeText(file.size)}\n`)
          .join('') +
        'Look through it before you share it: anyone can download a file attached to a public issue.\n',
    )

    const liveInspected = inspectedSettings ?? (await inspectReportSettings(data))
    if (
      inspectedSettings === null &&
      liveInspected.status?.status === 'unreadable' &&
      liveInspected.warning
    ) {
      process.stderr.write(`kettu: warning: ${liveInspected.warning}\n`)
    }
    const reportSettings = liveInspected.settings
    const signIn = daemonSignIn(data, reportSettings.proxy, ownRelayBypassUrls(reportSettings))
    let submit = command.submit
    if (!submit && questions) {
      if (!(await signIn.signedIn())) {
        out('To submit reports to Kettu and get an id for an issue, sign in with kettu login.\n')
        return 0
      }
      const answer = await questions.ask(
        'Submit it to Kettu too, for an id to put in an issue? [y/N] ',
      )
      submit = /^y(es)?$/i.test(answer?.trim() ?? '')
    }
    if (!submit) return 0
    const submitted = await submitCliBundle({
      file: built.file,
      description: request.description,
      version,
      signIn,
      notifyDaemon: () => callControl(socket, 'account.reload', undefined, 5000),
      warn: (message) => void process.stderr.write(`kettu: ${message}\n`),
    })
    if (!submitted.ok) throw new Failure(NOT_SUBMITTED[submitted.reason])
    out(
      `Submitted as ${submitted.id}. To tell us what happened, open an issue with it:\n` +
        `  ${reportIssueUrl(submitted)}\n`,
    )
    return 0
  } finally {
    questions?.close()
    if (built?.ok) await rm(built.file, { force: true }).catch(() => {})
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

/** The sign-in `kettu login` keeps, for the CLI's own requests. */
function daemonSignIn(
  data: string,
  proxy: ProxySettings,
  ownRelayUrls: OwnRelayBypassInput = null,
): DaemonSignIn {
  let base: string
  try {
    base = accountBaseUrl(process.env)
  } catch (error) {
    throw new Failure((error as Error).message)
  }
  return new DaemonSignIn(
    new AccountApi(
      base,
      proxiedFetch(
        () => proxy,
        process.env,
        () => ownRelayUrls,
      ),
    ),
    accountFile(data),
    NO_SYSTEM_ENCRYPTION,
    (message) => void process.stderr.write(`kettu: ${message}\n`),
  )
}

/** The lines `kettu logs` writes at once. */
const LOG_LINES = 1000

/** `kettu logs`: the records of the log folder, which need no running daemon. */
async function logs(dir: string, command: Extract<Command, { kind: 'logs' }>): Promise<number> {
  const now = Date.now()
  const time = (value: string | null, option: string): number | null => {
    if (value === null) return null
    const at = parseTime(value, now)
    if (at === null) {
      throw new Failure(`${option} takes a time, or a span ago such as 30m, 2h or 1d`, 2)
    }
    return at
  }
  const filter: LogFilter = {
    process: command.process,
    level: command.level,
    op: command.op,
    since: time(command.since, '--since'),
    until: time(command.until, '--until'),
  }
  await checkLogFolder(dir)
  const writeRecords = async (records: readonly string[]): Promise<void> => {
    // Each part is waited for: written all at once, long logs would pile up behind a slow reader.
    for (let at = 0; at < records.length; at += LOG_LINES) {
      const part = records.slice(at, at + LOG_LINES).join('')
      await new Promise<void>((resolve) => process.stdout.write(part, () => resolve()))
    }
    const none = records.length === 0 ? noRecordsText(filter) : null
    // Not on stdout, which holds records alone.
    if (none) process.stderr.write(`kettu: ${none}\n`)
  }
  if (!command.follow) {
    await writeRecords(await readLogs(dir, filter))
    return 0
  }
  const session = await startLogFollow(dir, filter)
  const stop = new AbortController()
  const abort = (): void => stop.abort()
  process.once('SIGINT', abort)
  try {
    await writeRecords(session.records)
    await session.follow(out, stop.signal)
  } finally {
    process.off('SIGINT', abort)
    await session.close()
  }
  return 0
}

/** `kettu verbose on` or `off`, through the running daemon, which writes the settings. */
async function verbose(socket: string, on: boolean): Promise<number> {
  try {
    const { until } = await callControl(socket, 'verbose.set', { on })
    out(
      until === null
        ? 'Detailed records are off.\n'
        : `Detailed records are on until ${new Date(until).toLocaleString()}. They hold the full\n` +
            'messages with agents: prompts, code and tool output. kettu verbose off turns them off.\n',
    )
    return 0
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** `kettu perf on [--minutes N]` or `off`, toggling local-only performance sampling live. */
async function perf(socket: string, on: boolean, minutes?: number): Promise<number> {
  try {
    const res = await callControl(socket, 'perf.set', {
      on,
      ...(minutes !== undefined ? { minutes } : {}),
    })
    out(formatDaemonPerfOutput(res))
    return 0
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** `kettu login` or `kettu logout`, which need no running daemon. */
async function account(kind: 'login' | 'logout', data: string, noQr = false): Promise<number> {
  let base: string
  try {
    base = accountBaseUrl(process.env)
  } catch (error) {
    throw new Failure((error as Error).message)
  }
  // Read, never written: the running daemon alone writes its settings.
  const settings = await readSettings(data)
  const file = accountFile(data)
  await prepareDataFolder(data)
  await privateFolder(path.dirname(file))
  const stop = new AbortController()
  const abort = (): void => stop.abort()
  process.once('SIGINT', abort)
  try {
    const deps = {
      api: new AccountApi(
        base,
        proxiedFetch(
          () => settings.proxy,
          process.env,
          () => ownRelayBypassUrls(settings),
        ),
      ),
      file,
      cipher: NO_SYSTEM_ENCRYPTION,
      clientInfo: async () => {
        const [osRelease, deviceId] = await Promise.all([
          nodeSystemReleaseForRun(),
          loadAccountDeviceId(
            data,
            (message) => void process.stderr.write(`kettu: ${message}\n`),
          ).catch(() => undefined),
        ])
        return clientInfo({
          kind: 'daemon',
          name: settings.remote.name?.trim() || os.hostname(),
          os: osRelease,
          arch: process.arch,
          version,
          user: systemUser(),
          ...(deviceId ? { device_id: deviceId } : {}),
        })
      },
      write: out,
      error: (message: string) => void process.stderr.write(`kettu: ${message}\n`),
      signal: stop.signal,
      live: process.stdout.isTTY === true,
      noQr,
    }
    return await (kind === 'login' ? login(deps) : logout(deps))
  } finally {
    process.off('SIGINT', abort)
  }
}

/** The account line of `kettu status`. */
async function statusAccount(data: string): Promise<string> {
  const stored = await readAccount(accountFile(data), (message) =>
    process.stderr.write(`kettu: ${message}\n`),
  )
  return accountLine(stored)
}

async function until<T>(check: () => Promise<T | null>, ms: number): Promise<T | null> {
  const started = Date.now()
  for (;;) {
    const value = await check().catch(() => null)
    if (value !== null || Date.now() - started > ms) return value
    await delay(250)
  }
}

async function proxyCli(socket: string, data: string, command: ProxyCliCommand): Promise<number> {
  try {
    const {
      text,
      warning,
      exitCode = 0,
    } = await runProxyCommand({
      socketPath: socket,
      dataPath: data,
      command,
      env: process.env,
      platform: process.platform,
    })
    if (warning) process.stderr.write(`kettu: warning: ${warning}\n`)
    out(text)
    return exitCode
  } catch (error) {
    if (error instanceof ControlError || error instanceof SettingsError) {
      throw new Failure(error.message)
    }
    throw error
  }
}

async function run(
  command: Exclude<
    Command,
    { kind: 'help' | 'proxy-help' | 'version' | 'usage' | 'mcp' | 'bridge' | 'agents' }
  >,
  recordRunOutputError?: (stream: OutputStreamName, error: unknown) => void,
) {
  const home = safeHome(process.env)
  const cwd = process.cwd()
  const uid = safeUid()
  const service: ServiceDeps = {
    platform: process.platform,
    home,
    env: process.env,
    uid,
    username: systemUser(),
    run: runTool,
  }

  if (command.kind === 'run') {
    const data = dataPath({ platform: process.platform, home, env: process.env, cwd })
    const socket = controlSocketPath(data)
    if (!socket) {
      throw new Failure(
        `The data folder's path is too long for a socket; set a shorter ${DATA_ENV}`,
      )
    }
    let disarmStartGuard = (): void => {}
    let logOpened = false
    return runWithShutdownSignals<RunningDaemon>({
      start: async (signal) => {
        await checkDataFolder(data)
        if (signal.aborted) throw signal.reason
        const logDir = logFolderPath({ platform: process.platform, home, env: process.env, cwd })
        const serviceOutputLog = process.platform === 'darwin' ? logPath(data) : null
        await prepareDaemonLogFolder(
          { platform: process.platform, env: process.env },
          logDir,
        ).catch(() => undefined)
        if (serviceOutputLog) {
          await tightenDir(path.dirname(serviceOutputLog))
          await tightenFile(serviceOutputLog)
        }
        if (signal.aborted) throw signal.reason
        disarmStartGuard = guardStart()
        openProcessLog({
          dir: logDir,
          name: 'daemon',
          // Warnings and errors go to stderr everywhere (terminal, journald, docker logs, launchd);
          // ordinary info stays in the log file so service output is neither flooded nor duplicated.
          echo: false,
          stderrLevel: 'warn',
          writeStderr: (text) =>
            void writeOutputSafely(process.stderr, text, (error) =>
              recordRunOutputError?.('stderr', error),
            ),
          onStderrError: (error) => recordRunOutputError?.('stderr', error),
          prune: true,
          ...(serviceOutputLog
            ? {
                pruneExclude: [serviceOutputLog],
                onPrune: () => trimServiceOutputLog(serviceOutputLog).then(() => undefined),
                pruneIntervalMs: SERVICE_OUTPUT_TRIM_INTERVAL_MS,
              }
            : {}),
        })
        logOpened = true
        logProcessFailures({ rejections: false })
        return startDaemon({
          dataPath: data,
          controlSocket: socket,
          logDir,
          version,
          bundleDir: __dirname,
          env: process.env,
          debug: command.debug,
          signal,
        })
      },
      onStarted: (daemon) => {
        disarmStartGuard()
        writeOutputSafely(process.stdout, formatDaemonStartLine(daemon.summary), (error) =>
          recordRunOutputError?.('stdout', error),
        )
      },
      onStopped: (reason) => {
        disarmStartGuard()
        if (logOpened) writeLog('info', 'daemon', `Stopped (${reason})`)
        writeOutputSafely(process.stdout, formatDaemonStopLine(reason), (error) =>
          recordRunOutputError?.('stdout', error),
        )
      },
      onStartError: (error) => {
        if (!logOpened) throw error
        const known =
          error instanceof Failure ||
          error instanceof HomeDirectoryError ||
          error instanceof AlreadyRunning ||
          error instanceof DataFolderError ||
          isDiskRefusal(error)
        const detail = known ? (error as Error).message : ((error as Error)?.stack ?? String(error))
        writeLog('error', 'daemon', `The daemon did not start: ${detail}`)
        return 1
      },
      onStopError: (error) => {
        writeLog(
          'error',
          'daemon',
          `The daemon stopped with an error: ${(error as Error)?.stack ?? String(error)}`,
        )
      },
      onForceExit: (signal, code) => {
        writeLog(
          'warn',
          'daemon',
          `Received ${signal} again during shutdown; forcing exit (${code})`,
        )
        process.exit(code)
      },
    })
  }

  if (command.kind === 'service-install') {
    const installTarget = await resolveServiceInstallTarget({
      platform: process.platform,
      home,
      env: process.env,
      cwd,
      service,
    })
    const installData = installTarget.dataPath
    const installSocket = installTarget.controlSocket
    if (!installSocket) {
      throw new Failure(
        `The data folder's path is too long for a socket; set a shorter ${DATA_ENV}`,
      )
    }
    await checkDataFolder(installData)
    const running = await statusOf(installSocket)
    if (running && !running.service) {
      throw new Failure(
        `A Kettu daemon runs in the foreground on this data folder (pid ${running.pid}); ` +
          'stop it before installing the service',
      )
    }
    await prepareDataFolder(installData)
    const program = await realpath(process.execPath).catch(() => process.execPath)
    const script = await realpath(process.argv[1]!)
    const installed = await installService(
      service,
      serviceCommand(program, script, process.env, SERVICE_ENV),
      installData,
    )
    const started = await until(async () => {
      const status = await statusOf(installSocket)
      return status && !status.stopping && status.pid !== running?.pid && status.version === version
        ? status
        : null
    }, START_WAIT_MS)
    const logs = installed.log ?? 'journalctl --user -u kettu'
    if (!started) {
      const current = await statusOf(installSocket)
      if (current && !current.stopping) {
        throw new Failure(
          `Installed ${installed.file}, but the previous daemon (${current.version}, pid ${current.pid}) is still running; see ${logs}`,
        )
      }
      throw new Failure(`Installed ${installed.file}, but the daemon did not start; see ${logs}`)
    }
    out(
      `Installed ${installed.file}\nThe daemon is running (pid ${started.pid}); its log: ${logs}\n`,
    )
    for (const notice of installed.notices ?? []) {
      out(`${notice}\n`)
    }
    if (process.platform === 'linux') {
      const procVersion = await readFile('/proc/version', 'utf8').catch(() => undefined)
      if (isWslLinux(process.platform, process.env, procVersion)) {
        out(
          'Note: WSL 2 may stop idle distributions once all Windows WSL terminals close. ' +
            'Add this distribution in Kettu for Windows (Add computer › WSL) for automatic wake ' +
            'and keepalive, or set vmIdleTimeout=-1 in %USERPROFILE%\\.wslconfig for standalone headless use.\n',
        )
      }
    }
    if (installed.warning) {
      process.stderr.write(`kettu: ${installed.warning}\n`)
      return 1
    }
    return 0
  }

  const target = await resolveCliDaemonTarget({
    platform: process.platform,
    home,
    env: process.env,
    cwd,
    uid,
    probeControl: probeStatusOf,
    inspectService: () => inspectSystemdService(service),
  })
  const data = target.dataPath
  const socket = target.controlSocket
  if (!socket) {
    throw new Failure(`The data folder's path is too long for a socket; set a shorter ${DATA_ENV}`)
  }
  await checkDataFolder(data)
  const logDir = target.logDir

  switch (command.kind) {
    case 'status': {
      const status = target.running !== undefined ? target.running : await statusOf(socket)
      const signedIn = await statusAccount(data)
      const settingsWarning = status ? null : await stoppedSettingsWarning(data)
      out(
        status
          ? runningReport(status, signedIn)
          : stoppedReport(version, data, signedIn, target.activeSystemdService, settingsWarning),
      )
      return status ? 0 : 3
    }

    case 'devices':
    case 'devices-remove': {
      try {
        if (command.kind === 'devices') {
          out(devicesReport(await callControl(socket, 'devices.list', undefined), Date.now()))
        } else {
          await callControl(socket, 'devices.remove', { id: command.id })
          out(`Removed the device ${command.id}.\n`)
        }
        return 0
      } catch (error) {
        if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
        if (error instanceof ControlError) throw new Failure(error.message)
        throw error
      }
    }

    case 'hosts':
    case 'hosts-discover':
    case 'hosts-add':
    case 'hosts-add-code':
    case 'hosts-pair':
    case 'hosts-ssh':
    case 'hosts-remove':
      return remoteHosts(socket, data, command)

    case 'requests':
    case 'requests-add':
    case 'requests-reject':
      return requests(socket, command)

    case 'pair':
      return pair(socket, data, command)

    case 'ssh-setup':
      return sshSetup(socket, command.request)

    case 'login':
    case 'logout': {
      const code = await account(
        command.kind,
        data,
        command.kind === 'login' ? command.noQr : false,
      )
      // A running daemon signs in to the relay, or out of it, with the new sign-in at once.
      await callControl(socket, 'account.reload', undefined, 5000).catch((error: unknown) => {
        if (error instanceof ControlError && error.code === 'unavailable') {
          process.stderr.write(`kettu: ${error.message}\n`)
        }
      })
      return code
    }

    case 'direct':
    case 'direct-port':
    case 'direct-add':
    case 'direct-remove':
    case 'direct-listen':
    case 'direct-web':
      return direct(socket, command)

    case 'web-admin':
    case 'web-admin-set':
      return webAdmin(socket, command)

    case 'terminal':
    case 'terminal-set':
      return terminal(socket, command)

    case 'mcp-status':
    case 'mcp-set':
    case 'mcp-rotate-token':
      return externalMcp(socket, command)

    case 'sync-status':
    case 'sync-init':
    case 'sync-restore':
    case 'sync-handoff':
    case 'sync-now':
    case 'sync-set-enabled':
    case 'sync-set-domain':
    case 'sync-set-backend':
    case 'sync-set-auto-trust':
    case 'sync-set-gate':
    case 'sync-reset':
      return configSyncCli(socket, command)

    case 'relay':
    case 'relay-list':
    case 'relay-use':
    case 'relay-add':
    case 'relay-remove':
    case 'relay-toggle':
    case 'relay-order':
    case 'relay-mode':
    case 'relay-set':
      return relay(socket, command)

    case 'proxy-status':
    case 'proxy-set':
    case 'proxy-clear':
    case 'proxy-off':
      return proxyCli(socket, data, command)

    case 'report':
      return report(socket, data, logDir, command)

    case 'logs':
      return logs(logDir, command)

    case 'verbose':
      return verbose(socket, command.on)

    case 'perf':
      return perf(socket, command.on, command.minutes)

    case 'restart': {
      const running = target.running !== undefined ? target.running : await statusOf(socket)
      if (running && !running.service) {
        throw new Failure(
          `A Kettu daemon runs in the foreground on this data folder (pid ${running.pid}); ` +
            `stop it and start it again with kettu run${command.debug ? ' --debug' : ''}`,
        )
      }
      if (running && !(await confirmServiceRestart(socket, running, 'restart', command.force))) {
        return 1
      }
      if (command.debug) await markDebugRun(data)
      let restarted: boolean
      try {
        restarted = await restartService(service)
      } catch (error) {
        if (command.debug) await unmarkDebugRun(data)
        throw error
      }
      if (!restarted) {
        if (command.debug) await unmarkDebugRun(data)
        throw new Failure(
          `No service is installed; run kettu service install, or kettu run${command.debug ? ' --debug' : ''} in the foreground`,
        )
      }
      // A debug run says so once its own inspector is open, a moment after the socket listens.
      const started = await until(async () => {
        const status = await statusOf(socket)
        const up = status && !status.stopping && status.pid !== running?.pid
        return up && (!command.debug || status.debug) ? status : null
      }, START_WAIT_MS)
      if (!started) throw new Failure('Restarted the service, but the daemon did not start')
      out(
        started.debug
          ? `The daemon runs in debug mode until its next restart (pid ${started.pid}); ` +
              'kettu status lists its inspectors.\n'
          : `The daemon is running again (pid ${started.pid}).\n`,
      )
      return 0
    }

    case 'service-uninstall': {
      if (!(await uninstallService(service))) {
        out('The service is not installed.\n')
        return 0
      }
      const stopped = await until(async () => {
        const status = await statusOf(socket)
        return status?.service ? null : true
      }, STOP_WAIT_MS)
      if (!stopped) throw new Failure('Removed the service, but its daemon is still running')
      out('Removed the service; its daemon has stopped.\n')
      return 0
    }

    case 'update': {
      const running = target.running !== undefined ? target.running : await statusOf(socket)
      const serviceInstalled = await isServiceInstalled(service)
      const settings = await readSettings(data)
      const releases = resolveReleaseSources(process.env[RELEASES_ENV], {
        cloudEnabled: settings.cloud.enabled,
        source: settings.updates.source,
      })
      const ownRelayUrls = ownRelayBypassUrls(settings)
      const updateFetch = proxiedFetch(
        () => settings.proxy,
        process.env,
        () => ownRelayUrls,
      )
      const installBaseEnv = applyProxy(
        process.env,
        settings.proxy,
        process.platform === 'darwin' ? 'darwin' : 'linux',
        ownRelayUrls.length > 0 ? { ownRelayUrl: ownRelayUrls[0], ownRelayUrls } : undefined,
      )
      const ua = daemonUserAgent(version, process.platform, process.arch)
      const fetchFn = ((input, init) => updateFetch(String(input), init ?? {})) as typeof fetch
      return update({
        version,
        bundleDir: __dirname,
        releases,
        channel: command.channel ?? settings.updates.channel,
        userAgent: ua,
        fetch: fetchFn,
        service: serviceInstalled,
        foreground: running !== null && !running.service,
        beforeInstall:
          serviceInstalled && running?.service
            ? () => confirmServiceRestart(socket, running, 'update', command.force)
            : undefined,
        downloadPackage: ({ version: targetVersion, fileName, expectedSha256, sources }) =>
          downloadVerifiedPackage({
            version: targetVersion,
            fileName,
            expectedSha256,
            sources,
            userAgent: ua,
            fetch: fetchFn,
            resumeDir: path.join(data, RESUME_CACHE_DIR_NAME),
            onLog: (message) => out(`${message}\n`),
          }),
        install: (script, args, env) =>
          runInstallScript(
            script,
            args,
            {
              ...env,
              ...(releases.length === 1 && releases[0] ? { [RELEASES_ENV]: releases[0] } : {}),
            },
            installBaseEnv,
          ),
        write: out,
      })
    }
  }
}

/**
 * `kettu mcp connect`, when it reaches Node.js rather than the bridge `bin/kettu` hands it to:
 * the bridge beside the daemon's own folder, run with the same stdio.
 */
function mcpBridge(args: string[]): Promise<number> {
  const bridge = path.join(__dirname, '..', 'helpers', mcpBridgeFile(process.platform))
  return new Promise((resolve) => {
    const child = spawn(bridge, args, { stdio: 'inherit' })
    child.on('error', (error) => {
      process.stderr.write(`kettu: the MCP bridge cannot run: ${error.message}\n`)
      resolve(1)
    })
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

/**
 * Commands whose work does not stop half way when nothing reads their output any more. `run` is
 * handled separately by `ignoreOutputErrors` so any stdout/stderr write error keeps it alive.
 */
const FINISHES: ReadonlySet<Command['kind']> = new Set([
  'restart',
  'service-install',
  'service-uninstall',
  'update',
])

async function main(argv: string[]): Promise<number> {
  // Suppress Node.js's built-in SIGUSR1 inspector activation immediately for every CLI command.
  blockInspectorSignal()
  const command = parseCommand(argv)
  const recordRunOutputError =
    command.kind === 'run'
      ? createOutputErrorRecorder((stream, detail) => {
          // File-only so a failing stderr never triggers another stderr write.
          writeLog(
            'warn',
            'daemon',
            `Could not write daemon ${stream} output (${detail}); continuing with log file only`,
            undefined,
            { fileOnly: true },
          )
        })
      : null
  if (recordRunOutputError) {
    ignoreOutputErrors(process, recordRunOutputError)
  } else {
    endWithOutput(FINISHES.has(command.kind))
  }
  if (command.kind === 'help') {
    out(HELP)
    return 0
  }
  if (command.kind === 'proxy-help') {
    out(PROXY_HELP)
    return 0
  }
  if (command.kind === 'version') {
    out(`${version}\n`)
    return 0
  }
  if (command.kind === 'usage') {
    process.stderr.write(
      `kettu: ${escapeControlChars(command.message)}. Run kettu --help for usage.\n`,
    )
    return 2
  }
  if (command.kind === 'mcp') return mcpBridge(command.args)
  if (command.kind === 'bridge') return runLoopbackBridge(command.port)
  if (command.kind === 'agents') {
    const stop = new AbortController()
    const onSigint = (): void => stop.abort()
    process.once('SIGINT', onSigint)
    try {
      return await runAgentsCli(command.args, {
        signal: stop.signal,
        ...(SUPPORTED.includes(process.platform)
          ? {
              toggleDaemonCliAgents: async (enabled: boolean) => {
                const home = safeHome(process.env)
                const cwd = process.cwd()
                const uid = safeUid()
                const daemonTarget = await resolveCliDaemonTarget({
                  platform: process.platform,
                  home,
                  env: process.env,
                  cwd,
                  uid,
                  probeControl: probeStatusOf,
                })
                if (!daemonTarget.controlSocket) {
                  throw new Failure(
                    `The data folder's path is too long for a socket; set a shorter ${DATA_ENV}`,
                  )
                }
                await checkDataFolder(daemonTarget.dataPath)
                try {
                  return await callControl(daemonTarget.controlSocket, 'agents.cli.set', {
                    enabled,
                  })
                } catch (error) {
                  if (error instanceof NotRunning) {
                    throw new Failure(error.message, NOT_RUNNING)
                  }
                  if (error instanceof ControlError) throw new Failure(error.message)
                  throw error
                }
              },
            }
          : {}),
      })
    } finally {
      process.off('SIGINT', onSigint)
    }
  }
  if (!SUPPORTED.includes(process.platform)) {
    process.stderr.write('kettu: the daemon runs on macOS and Linux\n')
    return 1
  }
  try {
    return await run(command, recordRunOutputError ?? undefined)
  } catch (error) {
    const known =
      error instanceof Failure ||
      error instanceof HomeDirectoryError ||
      error instanceof ReportOutputError ||
      error instanceof AlreadyRunning ||
      error instanceof DataFolderError ||
      error instanceof ServiceError ||
      error instanceof UpdateError ||
      isDiskRefusal(error)
    const rawDetail = known ? (error as Error).message : ((error as Error)?.stack ?? String(error))
    const line = `kettu: ${escapeControlChars(rawDetail, { keepNewlines: true })}\n`
    if (recordRunOutputError) {
      writeOutputSafely(process.stderr, line, (writeErr) =>
        recordRunOutputError('stderr', writeErr),
      )
    } else {
      process.stderr.write(line)
    }
    return error instanceof Failure ? error.code : 1
  }
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
  // Whatever still holds the event loop, such as a host that would not die, does not hold the exit.
  setTimeout(() => process.exit(code), 2000).unref()
})

/**
 * `kettu requests`: shows the device of the account that asks to be added, or answers it; the
 * answer goes to the request shown, so one that came meanwhile is not answered unseen.
 */
async function requests(
  socket: string,
  command: Extract<Command, { kind: 'requests' | 'requests-add' | 'requests-reject' }>,
): Promise<number> {
  if (command.kind === 'requests' && command.watch) {
    let client: ControlClient
    try {
      client = await connectControl(socket)
    } catch (error) {
      if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
      throw error
    }
    const stop = new AbortController()
    const abort = (): void => stop.abort()
    process.once('SIGINT', abort)
    const questions = terminalQuestions(process.stdin, process.stdout)
    try {
      return await watchRequests(
        client,
        { ...confirmTerminal(), write: out, ask: questions.ask },
        stop.signal,
      )
    } catch (error) {
      if (error instanceof ControlError) throw new Failure(error.message)
      throw error
    } finally {
      questions.close()
      process.off('SIGINT', abort)
    }
  }
  try {
    return await runRequestCommand(
      socket,
      command.kind === 'requests' ? { kind: 'requests' } : command,
      out,
    )
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

async function configSyncCli(
  socket: string,
  command: Extract<
    Command,
    {
      kind:
        | 'sync-status'
        | 'sync-init'
        | 'sync-restore'
        | 'sync-handoff'
        | 'sync-now'
        | 'sync-set-enabled'
        | 'sync-set-domain'
        | 'sync-set-backend'
        | 'sync-set-auto-trust'
        | 'sync-set-gate'
        | 'sync-reset'
    }
  >,
): Promise<number> {
  try {
    switch (command.kind) {
      case 'sync-status': {
        const state = await callControl(socket, 'sync.status', undefined)
        out(syncStatusReport(state))
        return 0
      }
      case 'sync-init': {
        const result = await callControl(socket, 'sync.init', undefined, 60_000)
        out(syncInitReport(result.state, result.recovery))
        return 0
      }
      case 'sync-restore': {
        const state = await callControl(
          socket,
          'sync.restore',
          { recoveryCode: command.recoveryCode },
          60_000,
        )
        out('Restored master key and pulled encrypted configuration.\n')
        out(syncStatusReport(state))
        return 0
      }
      case 'sync-handoff': {
        const state = await callControl(
          socket,
          'sync.handoff',
          command.targetHostId ? { targetHostId: command.targetHostId } : undefined,
          70_000,
        )
        out('Requested sync master key from paired computer over Noise.\n')
        if (state.handoff?.sasCode && !state.keyInitialized) {
          out(`Verification code: ${state.handoff.sasCode}\n`)
        }
        out(syncStatusReport(state))
        return 0
      }
      case 'sync-now': {
        const state = await callControl(
          socket,
          'sync.now',
          command.acceptReset ? { acceptGenerationReset: true } : undefined,
          60_000,
        )
        return reportSyncNow(state, {
          write: out,
          error: (message) => void process.stderr.write(`kettu: ${message}\n`),
        })
      }
      case 'sync-set-enabled': {
        const state = await callControl(
          socket,
          'sync.setEnabled',
          { enabled: command.enabled },
          60_000,
        )
        return reportSyncSetEnabled(command.enabled, state, {
          write: out,
          warn: (message) => void process.stderr.write(`kettu: warning: ${message}\n`),
        })
      }
      case 'sync-set-domain': {
        const state = await callControl(socket, 'sync.setDomain', {
          domain: command.domain,
          enabled: command.enabled,
        })
        out(`Sync domain ${command.domain}: ${command.enabled ? 'on' : 'off'}\n`)
        out(syncStatusReport(state))
        return 0
      }
      case 'sync-set-backend': {
        const state = await callControl(socket, 'sync.setBackend', {
          backendId: command.backendId,
        })
        out(syncStatusReport(state))
        return 0
      }
      case 'sync-set-auto-trust': {
        const state = await callControl(socket, 'sync.setAutoTrustHandoff', {
          enabled: command.enabled,
        })
        out(`Auto-trust paired key handoff: ${state.autoTrustPairedKeyHandoff ? 'on' : 'off'}\n`)
        return 0
      }
      case 'sync-set-gate': {
        const state = await callControl(socket, 'sync.setRequireExecutableGate', {
          enabled: command.enabled,
        })
        out(`Executable asset approval gate: ${state.requireExecutableGate ? 'on' : 'off'}\n`)
        return 0
      }
      case 'sync-reset': {
        if (!command.yes) {
          throw new Failure(
            'Refusing to wipe the remote encrypted sync vault without --yes. Re-run with `kettu sync reset --yes`.',
          )
        }
        const state = await callControl(socket, 'sync.reset', undefined, 60_000)
        out(`Reset remote encrypted sync vault (vault generation ${state.vaultGeneration}).\n`)
        out(syncStatusReport(state))
        return 0
      }
    }
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  }
}

/** Manage paired outbound remote hosts via `kettu hosts` subcommands. */
async function remoteHosts(
  socket: string,
  data: string,
  command: Extract<
    Command,
    {
      kind:
        | 'hosts'
        | 'hosts-discover'
        | 'hosts-add'
        | 'hosts-add-code'
        | 'hosts-pair'
        | 'hosts-ssh'
        | 'hosts-remove'
    }
  >,
): Promise<number> {
  if (
    command.kind === 'hosts' ||
    command.kind === 'hosts-discover' ||
    command.kind === 'hosts-remove'
  ) {
    try {
      if (command.kind === 'hosts') {
        out(hostsReport(await callControl(socket, 'hosts.list', undefined)))
      } else if (command.kind === 'hosts-discover') {
        const found = await callControl(socket, 'hosts.discover', undefined, 20_000)
        const relay =
          found.state === 'signed_out' ? await callControl(socket, 'relay.get', undefined) : null
        out(
          relay?.state === 'signed_out' && relay.accountProblem
            ? `The daemon cannot use a Kettu account to find hosts: ${relay.accountProblem}.\n`
            : discoveredHostsReport(found),
        )
      } else {
        await callControl(socket, 'hosts.remove', { id: command.id })
        out(`Removed the host ${command.id}.\n`)
      }
      return 0
    } catch (error) {
      if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
      if (error instanceof ControlError) throw new Failure(error.message)
      throw error
    }
  }
  let client: ControlClient
  try {
    client = await connectControl(socket)
  } catch (error) {
    if (error instanceof NotRunning) throw new Failure(error.message, NOT_RUNNING)
    throw error
  }
  const stop = new AbortController()
  const abort = (): void => stop.abort()
  process.once('SIGINT', abort)
  const questions = terminalQuestions(process.stdin, process.stdout)
  try {
    const terminal = { write: out, ask: questions.ask }
    if (command.kind === 'hosts-add') {
      return await pairHostLink(client, command.link, terminal, stop.signal)
    }
    if (command.kind === 'hosts-add-code') {
      const settings = await readSettings(data)
      if (!settings.cloud.enabled) {
        client.close()
        throw new Failure(
          'Short pairing codes require Kettu cloud services; paste the full pairing link instead.',
        )
      }
      const shortConfig = shortPairingConfig(settings.proxy, ownRelayBypassUrls(settings))
      if (!shortConfig) {
        client.close()
        throw new Failure('The Kettu account service URL is invalid.')
      }
      const redeemed = await redeemShortPairingCode({
        base: shortConfig.base,
        code: command.code,
        fetch: shortConfig.fetch,
        signal: stop.signal,
      })
      if (stop.signal.aborted) {
        client.close()
        return 130
      }
      if (!redeemed.ok) {
        client.close()
        const messages = {
          invalid: 'That is not a valid 8-character short pairing code.',
          not_found:
            'That pairing code is invalid, expired, or has already been used. Run `kettu pair --code` on the host for a new code.',
          rate_limited: 'Too many pairing code attempts; wait a moment and try again.',
          unreachable: 'Could not reach Kettu to look up that pairing code. Check your connection.',
        } as const
        throw new Failure(messages[redeemed.reason])
      }
      return await pairHostLink(client, redeemed.link, terminal, stop.signal)
    }
    if (command.kind === 'hosts-pair') {
      return await pairHostDiscovered(
        client,
        command.relayId,
        command.reverse,
        { ...confirmTerminal(), ...terminal },
        stop.signal,
      )
    }
    return await addHostSsh(client, command.address, terminal, stop.signal)
  } catch (error) {
    if (error instanceof ControlError) throw new Failure(error.message)
    throw error
  } finally {
    questions.close()
    process.off('SIGINT', abort)
  }
}
