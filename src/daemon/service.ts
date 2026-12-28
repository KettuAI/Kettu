// `kettu service`: the daemon as a systemd user unit with linger on Linux, so it runs from boot and
// after the user logs out, or as a LaunchAgent on macOS. Either one runs `kettu run` and starts it
// again whenever it exits.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ensurePrivateFolder } from '@shared/log/make-folder'
import { DATA_ENV, HomeDirectoryError, logPath } from './paths'
import {
  findUnforwardedServiceEnvNames,
  formatBackupNotice,
  formatUnforwardedEnvNotice,
  mergeServiceCommandEnv,
  parseLaunchAgentPlistEnvironment,
  parseSystemdUnitFileEnvironment,
  systemdEnvWord,
  writeServiceBackup,
} from './service-env'
import { quoteCliValue } from './terminal-text'

export const LAUNCH_AGENT_LABEL = 'sh.kettu.daemon'
export const SYSTEMD_UNIT = 'kettu.service'
const DEFAULT_LINGER_DIR = '/var/lib/systemd/linger'

// launchd kills an agent 5 s after SIGTERM unless told otherwise; the daemon may take 6 s for a
// host to stop and 2 s more to kill it, then lets the control socket go.
export const LAUNCHD_EXIT_TIMEOUT_S = 20
// Covers LAUNCHD_EXIT_TIMEOUT_S plus teardown headroom after `launchctl bootout` returns early.
export const LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS = [
  500, 1000, 1500, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000,
] as const
const LAUNCHD_SHORT_BOOTSTRAP_RETRY_DELAYS_MS = [500, 1000, 1500, 2000] as const
// systemd defaults to 90 s; 45 s gives a busy daemon and its cgroup time to stop cleanly without
// stalling an upgrade for a minute and a half if a child wedges.
export const SYSTEMD_STOP_TIMEOUT_S = 45
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000
// Exceeds both SYSTEMD_STOP_TIMEOUT_S and systemd's 90 s default (for existing units or drop-ins)
// plus startup overhead, so runTool never aborts a slow restart or stop mid-flight.
export const SERVICE_STOP_TIMEOUT_MS = 120_000

/** The command line the service runs, and the variables it sets. */
export interface ServiceCommand {
  program: string
  args: string[]
  env: Record<string, string>
}

export interface RunToolOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface CommandResult {
  /** Process exit code, or null when terminated by a timeout, signal, or non-numeric exec error. */
  code: number | null
  stdout: string
  stderr: string
  /** Signal that terminated the process, when killed by a signal or timeout. */
  signal?: NodeJS.Signals | null
  /** True when the tool exceeded its timeout and was killed. */
  timedOut?: boolean
  /** Timeout in milliseconds that elapsed when timedOut is true. */
  timeoutMs?: number
}

/** Runs a system tool and captures exit status, timeout, or signal termination without throwing. */
export function runTool(
  command: string,
  args: string[],
  options?: RunToolOptions,
): Promise<CommandResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, ...(options?.env ? { env: options.env } : {}) },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout, stderr })
          return
        }
        if (error.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({
            code: null,
            stdout,
            stderr,
            signal: error.signal ?? null,
            timedOut: true,
            timeoutMs,
          })
          return
        }
        if (error.signal) {
          resolve({
            code: null,
            stdout,
            stderr,
            signal: error.signal,
          })
          return
        }
        if (typeof error.code === 'number') {
          resolve({ code: error.code, stdout, stderr })
          return
        }
        if (error.code === 'ENOENT') {
          resolve({ code: 127, stdout, stderr: stderr || error.message })
          return
        }
        if (error.code === 'EACCES') {
          resolve({ code: 126, stdout, stderr: stderr || error.message })
          return
        }
        resolve({ code: null, stdout, stderr: stderr || error.message })
      },
    )
  })
}

export interface ServiceDeps {
  platform: NodeJS.Platform
  home?: string
  env: NodeJS.ProcessEnv
  uid: number
  /** Login name for this uid, when known; used for systemd bus fallback and hints. */
  username?: string
  /** Runs a system tool, such as systemctl or launchctl, and never throws for its exit code. */
  run(command: string, args: string[], options?: RunToolOptions): Promise<CommandResult>
  /** Where the service file goes, when a test names a folder of its own. */
  dir?: string
  /** Base folder for Linux runtime directories (/run/user by default), for tests. */
  runtimeRoot?: string
  /** Base folder for systemd linger marker files (/var/lib/systemd/linger by default), for tests. */
  lingerDir?: string
  /** Delay helper for launchd bootstrap retries (setTimeout by default), for tests. */
  sleep?(ms: number): Promise<void>
}

export class ServiceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ServiceError'
  }
}

/** The service's command: the program running this CLI, `run`, and the data folder it uses. */
export function serviceCommand(
  program: string,
  script: string,
  env: NodeJS.ProcessEnv,
  serviceEnv: string,
): ServiceCommand {
  const variables: Record<string, string> = { [serviceEnv]: '1' }
  const data = env[DATA_ENV]?.trim()
  if (data) variables[DATA_ENV] = path.resolve(data)
  return { program, args: [script, 'run'], env: variables }
}

function requireServiceHome(deps: ServiceDeps): string {
  if (!deps.home) throw new HomeDirectoryError()
  return deps.home
}

function serviceDir(deps: ServiceDeps): string {
  if (deps.dir) return deps.dir
  if (deps.platform === 'darwin') {
    return path.join(requireServiceHome(deps), 'Library', 'LaunchAgents')
  }
  const config = deps.env.XDG_CONFIG_HOME?.trim()
  const base =
    config && path.isAbsolute(config) ? config : path.join(requireServiceHome(deps), '.config')
  return path.join(base, 'systemd', 'user')
}

export function serviceFile(deps: ServiceDeps): string {
  const name = deps.platform === 'darwin' ? `${LAUNCH_AGENT_LABEL}.plist` : SYSTEMD_UNIT
  return path.join(serviceDir(deps), name)
}

// eslint-disable-next-line no-control-regex -- intentionally rejects C0, DEL and C1 control chars in service files.
const SERVICE_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/

function assertNoServiceControlChars(value: string, label: string, guidance: string): void {
  if (SERVICE_CONTROL_CHAR_RE.test(value)) {
    throw new ServiceError(
      `Cannot install service: ${label} contains a newline or control character; ${guidance}.`,
    )
  }
}

function assertValidServiceCommand(
  command: ServiceCommand,
  options?: { dataPath?: string; log?: string },
): void {
  assertNoServiceControlChars(
    command.program,
    'program path',
    'move the executable to a path without control characters',
  )
  for (const arg of command.args) {
    assertNoServiceControlChars(
      arg,
      'command argument',
      'move the installation to a path without control characters',
    )
  }
  if (options?.dataPath !== undefined) {
    assertNoServiceControlChars(
      options.dataPath,
      'data directory path',
      `choose a different path or ${DATA_ENV} without control characters`,
    )
  }
  if (options?.log !== undefined) {
    assertNoServiceControlChars(
      options.log,
      'log path',
      `choose a different data directory path or ${DATA_ENV} without control characters`,
    )
  }
  for (const [name, value] of Object.entries(command.env)) {
    if (SERVICE_CONTROL_CHAR_RE.test(name)) {
      throw new ServiceError(
        'Cannot install service: an environment variable name contains a newline or control character; remove or update it before installing the service.',
      )
    }
    if (SERVICE_CONTROL_CHAR_RE.test(value)) {
      if (name === DATA_ENV) {
        throw new ServiceError(
          `Cannot install service: ${DATA_ENV} contains a newline or control character; choose a different data directory path.`,
        )
      }
      // Never include the variable's value in the error message, as preserved env vars may hold secrets.
      throw new ServiceError(
        `Cannot install service: environment variable ${quoteCliValue(name)} contains a newline or control character; remove or update it before installing the service.`,
      )
    }
  }
}

// systemd reads `%` as a specifier and `$` as a variable even inside quotes.
function systemdWord(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%')
    .replaceAll('$', '$$$$')
  return `"${escaped}"`
}

export function systemdUnit(command: ServiceCommand): string {
  assertValidServiceCommand(command)
  const exec = [command.program, ...command.args].map(systemdWord).join(' ')
  const env = Object.entries(command.env)
    .map(([name, value]) => systemdEnvWord(`${name}=${value}`))
    .join(' ')
  return `[Unit]
Description=Kettu daemon
Documentation=https://github.com/KettuAI/Kettu

[Service]
Type=simple
ExecStart=${exec}
Environment=${env}
Restart=always
RestartSec=2
# Keep KillMode=mixed to prevent orphan host/agent leaks; CLI and desktop warn before restarting active terminal/cgroup processes.
KillMode=mixed
# Keep the daemon and other sessions alive if a child is OOM-killed on cgroup v2 (systemd >= 243).
OOMPolicy=continue
TimeoutStopSec=${SYSTEMD_STOP_TIMEOUT_S}s

[Install]
WantedBy=default.target
`
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function launchAgent(command: ServiceCommand, log: string): string {
  assertValidServiceCommand(command, { log })
  const args = [command.program, ...command.args]
    .map((arg) => `\t\t<string>${xml(arg)}</string>`)
    .join('\n')
  const env = Object.entries(command.env)
    .map(([name, value]) => `\t\t<key>${xml(name)}</key>\n\t\t<string>${xml(value)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCH_AGENT_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${args}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${env}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ExitTimeOut</key>
\t<integer>${LAUNCHD_EXIT_TIMEOUT_S}</integer>
\t<key>StandardOutPath</key>
\t<string>${xml(log)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(log)}</string>
</dict>
</plist>
`
}

function formatTimeout(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`
}

function resultDetail(result: CommandResult): string {
  const output = (result.stderr || result.stdout).trim()
  if (result.timedOut) {
    const after = result.timeoutMs ? ` after ${formatTimeout(result.timeoutMs)}` : ''
    return `timed out${after}${output ? `: ${output}` : ''}`
  }
  if (result.signal) {
    return `terminated by signal ${result.signal}${output ? `: ${output}` : ''}`
  }
  if (result.code === null) {
    return output ? `failed: ${output}` : 'failed'
  }
  return `failed with ${result.code}${output ? `: ${output}` : ''}`
}

function failure(what: string, result: CommandResult): ServiceError {
  return new ServiceError(`${what} ${resultDetail(result)}`)
}

async function must(
  deps: ServiceDeps,
  command: string,
  args: string[],
  options?: RunToolOptions,
): Promise<void> {
  const result = await deps.run(command, args, options)
  if (result.code !== 0) throw failure(`${command} ${args.join(' ')}`, result)
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function readOptionalBuffer(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function readOptionalFileMode(file: string): Promise<number | null> {
  try {
    return (await stat(file)).mode & 0o777
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function stagedTempPath(file: string): string {
  return path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
}

async function writeFileAtomic(
  file: string,
  content: string | Buffer,
  mode = 0o644,
): Promise<void> {
  const tmp = stagedTempPath(file)
  try {
    await writeFile(tmp, content, { mode })
    await chmod(tmp, mode)
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

async function isRegularFile(target: string): Promise<boolean> {
  try {
    const info = await lstat(target)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

async function isSocket(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isSocket()
  } catch {
    return false
  }
}

function dbusUnixPath(socketPath: string): string {
  const encoded = socketPath.replace(/[^0-9A-Za-z_./-]/g, (ch) =>
    Array.from(
      Buffer.from(ch, 'utf8'),
      (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
    ).join(''),
  )
  return `unix:path=${encoded}`
}

/**
 * Derives the environment for `systemctl --user` on Linux. Non-interactive SSH exec channels
 * often omit `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` even while the user's systemd
 * manager is active under `/run/user/<uid>`, so missing entries are filled when those paths exist.
 */
export async function systemdUserEnv(deps: ServiceDeps): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...deps.env }
  let runtimeDir = env.XDG_RUNTIME_DIR?.trim() || ''
  if (!runtimeDir && Number.isInteger(deps.uid) && deps.uid >= 0) {
    const candidate = path.join(deps.runtimeRoot ?? '/run/user', String(deps.uid))
    if (await isDirectory(candidate)) {
      runtimeDir = candidate
      env.XDG_RUNTIME_DIR = runtimeDir
    }
  }
  const busAddress = env.DBUS_SESSION_BUS_ADDRESS?.trim() || ''
  if (!busAddress && runtimeDir) {
    const busSocket = path.join(runtimeDir, 'bus')
    if (await isSocket(busSocket)) {
      env.DBUS_SESSION_BUS_ADDRESS = dbusUnixPath(busSocket)
    }
  }
  return env
}

const BUS_CONNECT_ERROR =
  /failed to connect to (?:user scope )?bus|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR/i

function systemdUserName(deps: ServiceDeps): string | null {
  const candidate = deps.username?.trim() || deps.env.USER?.trim() || deps.env.LOGNAME?.trim()
  if (
    !candidate ||
    candidate === '.' ||
    candidate === '..' ||
    candidate.startsWith('-') ||
    /[\s@/\\]/.test(candidate)
  ) {
    return null
  }
  return candidate
}

async function isLingerEnabled(deps: ServiceDeps, username: string): Promise<boolean> {
  const status = await deps.run('loginctl', ['show-user', username, '-p', 'Linger', '--value'])
  if (status.code === 0) {
    const value = status.stdout.trim().toLowerCase()
    if (value === 'yes') return true
    if (value === 'no') return false
  }
  // Fall back to systemd-logind's linger marker file when `loginctl show-user` cannot answer
  // (for example, from a non-systemd cgroup or an older loginctl without --value).
  return isFile(path.join(deps.lingerDir ?? DEFAULT_LINGER_DIR, username))
}

function isBusConnectionError(result: CommandResult): boolean {
  return BUS_CONNECT_ERROR.test(`${result.stderr}\n${result.stdout}`)
}

function systemdFailure(
  deps: ServiceDeps,
  args: string[],
  result: CommandResult,
  fallbackResult?: CommandResult,
): ServiceError {
  const base = failure(`systemctl ${args.join(' ')}`, result)
  if (!isBusConnectionError(result)) return base
  const user = systemdUserName(deps) ?? '$USER'
  const fallbackOutput = fallbackResult
    ? (fallbackResult.stderr || fallbackResult.stdout).trim() ||
      (fallbackResult.timedOut || fallbackResult.signal ? resultDetail(fallbackResult) : '')
    : ''
  const extra = fallbackOutput ? ` (--machine=${user}@.host also failed: ${fallbackOutput})` : ''
  const hint =
    'Could not connect to the systemd user service manager; ensure a systemd user session is ' +
    `running (for example, enable linger with \`sudo loginctl enable-linger ${user}\` or set ` +
    `XDG_RUNTIME_DIR=/run/user/${deps.uid}).`
  return new ServiceError(`${base.message}${extra}\n${hint}`)
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function unquoteSystemdEnvValue(raw: string): string {
  if (raw.startsWith("$'") && raw.endsWith("'") && raw.length >= 3) {
    const inner = raw.slice(2, -1)
    let out = ''
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!
      if (ch !== '\\' || i + 1 >= inner.length) {
        out += ch
        continue
      }
      const next = inner[++i]!
      switch (next) {
        case 'n':
          out += '\n'
          break
        case 'r':
          out += '\r'
          break
        case 't':
          out += '\t'
          break
        case '\\':
        case "'":
        case '"':
          out += next
          break
        case 'x': {
          const hex = inner.slice(i + 1, i + 3)
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16))
            i += 2
          } else {
            out += '\\x'
          }
          break
        }
        default:
          out += `\\${next}`
          break
      }
    }
    return out
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1).replaceAll("'\\''", "'")
  }
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    const inner = raw.slice(1, -1)
    let out = ''
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1]!
        if (next === '\\' || next === '"' || next === '$' || next === '`') {
          out += next
          i++
          continue
        }
      }
      out += ch
    }
    return out
  }
  return raw
}

/** Parses `systemctl --user show-environment` output into an environment map. */
export function parseSystemdEnvironment(stdout: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq)
    if (!ENV_KEY_RE.test(key)) continue
    env[key] = unquoteSystemdEnvValue(line.slice(eq + 1))
  }
  return env
}

/** Parses a systemd unit `Environment=` property value (space-separated, optionally quoted). */
export function parseSystemdUnitEnvironment(raw: string): NodeJS.ProcessEnv {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let inToken = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next
          i++
          continue
        }
      }
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (inToken) tokens.push(current)

  const env: NodeJS.ProcessEnv = {}
  for (const token of tokens) {
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    const key = token.slice(0, eq)
    if (!ENV_KEY_RE.test(key)) continue
    env[key] = token.slice(eq + 1)
  }
  return env
}

function isSystemOrRuntimePath(target: string, normalizedRuntime: string): boolean {
  if (
    target.startsWith('/etc/') ||
    target.startsWith('/run/') ||
    target.startsWith('/usr/') ||
    target.startsWith('/lib/')
  ) {
    return true
  }
  if (
    normalizedRuntime &&
    (target === normalizedRuntime || target.startsWith(`${normalizedRuntime}/`))
  ) {
    return true
  }
  return false
}

/**
 * Extracts the persistent user configuration unit directory (`<user_config>/systemd/user`) from
 * `systemctl --user show -p UnitPath --value`.
 */
export function parseSystemdUnitDir(unitPathStdout: string, runtimeDir?: string): string | null {
  const trimmed = unitPathStdout.trim()
  if (!trimmed) return null
  const normalizedRuntime = runtimeDir?.trim().replace(/\/+$/, '') ?? ''
  // Split on whitespace preceding an absolute path so spaces inside a directory name stay intact.
  const entries = trimmed.split(/\s+(?=\/)/)
  for (const rawEntry of entries) {
    const entry = rawEntry.trim().replace(/\/+$/, '')
    if (!entry.startsWith('/')) continue
    // systemd lists the user's persistent config unit dir before /etc/systemd/user and data dirs after.
    if (entry === '/etc/systemd/user') break
    if (!entry.endsWith('/systemd/user')) continue
    if (isSystemOrRuntimePath(entry, normalizedRuntime)) continue
    return entry
  }
  return null
}

function isUserUnitPath(filePath: string, runtimeDir?: string): boolean {
  const normalized = filePath.replace(/\/+$/, '')
  const normalizedRuntime = runtimeDir?.trim().replace(/\/+$/, '') ?? ''
  return (
    path.isAbsolute(normalized) &&
    path.basename(normalized) === SYSTEMD_UNIT &&
    !isSystemOrRuntimePath(normalized, normalizedRuntime)
  )
}

interface SystemctlRunner {
  runtimeDir: string | undefined
  run(subArgs: string[], timeoutMs?: number): Promise<void>
  tryRun(subArgs: string[], timeoutMs?: number): Promise<CommandResult>
}

export interface SystemdServiceInspection {
  /** Environment block of the systemd user manager (`show-environment`), or null if unreachable. */
  managerEnv: NodeJS.ProcessEnv | null
  /** True when a `kettu.service` unit file is loaded or present in the user manager's unit path. */
  installed: boolean
  /** `ActiveState` of `kettu.service` (e.g. `active`, `activating`, `inactive`), or null. */
  activeState: string | null
  /** `SubState` of `kettu.service` (e.g. `running`, `dead`), or null. */
  subState: string | null
  /** `MainPID` of `kettu.service` when > 0, or null. */
  mainPid: number | null
  /** `FragmentPath` of `kettu.service` when loaded by systemd, or null. */
  fragmentPath: string | null
  /** `Environment=` variables declared on `kettu.service`. */
  unitEnv: NodeJS.ProcessEnv
}

async function createSystemctlRunner(deps: ServiceDeps): Promise<SystemctlRunner> {
  const env = await systemdUserEnv(deps)
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim() || undefined
  const user = systemdUserName(deps)
  let useMachine = false

  const callOptions = (timeoutMs?: number): RunToolOptions =>
    timeoutMs === undefined ? { env } : { env, timeoutMs }

  const tryRun = async (subArgs: string[], timeoutMs?: number): Promise<CommandResult> => {
    const options = callOptions(timeoutMs)
    if (useMachine && user) {
      return deps.run('systemctl', [`--machine=${user}@.host`, '--user', ...subArgs], options)
    }
    const direct = await deps.run('systemctl', ['--user', ...subArgs], options)
    if (direct.code === 0 || !user || !isBusConnectionError(direct)) return direct
    const machine = await deps.run(
      'systemctl',
      [`--machine=${user}@.host`, '--user', ...subArgs],
      options,
    )
    if (machine.code === 0) {
      useMachine = true
      return machine
    }
    return direct
  }

  const run = async (subArgs: string[], timeoutMs?: number): Promise<void> => {
    const options = callOptions(timeoutMs)
    if (useMachine && user) {
      const machineArgs = [`--machine=${user}@.host`, '--user', ...subArgs]
      const result = await deps.run('systemctl', machineArgs, options)
      if (result.code !== 0) throw systemdFailure(deps, machineArgs, result)
      return
    }
    const directArgs = ['--user', ...subArgs]
    const direct = await deps.run('systemctl', directArgs, options)
    if (direct.code === 0) return
    if (user && isBusConnectionError(direct)) {
      const machineArgs = [`--machine=${user}@.host`, '--user', ...subArgs]
      const machine = await deps.run('systemctl', machineArgs, options)
      if (machine.code === 0) {
        useMachine = true
        return
      }
      throw systemdFailure(deps, directArgs, direct, machine)
    }
    throw systemdFailure(deps, directArgs, direct)
  }

  return { runtimeDir, run, tryRun }
}

/** Reads the systemd user manager's environment block on Linux, or null when unreachable. */
export async function systemdManagerEnvironment(
  deps: ServiceDeps,
  runner?: SystemctlRunner,
): Promise<NodeJS.ProcessEnv | null> {
  if (deps.platform === 'darwin') return null
  const systemctl = runner ?? (await createSystemctlRunner(deps))
  const result = await systemctl.tryRun(['show-environment'])
  if (result.code !== 0) return null
  return parseSystemdEnvironment(result.stdout)
}

async function resolveSystemdUnitDir(
  deps: ServiceDeps,
  systemctl: SystemctlRunner,
): Promise<string> {
  if (deps.dir) return deps.dir
  const unitPath = await systemctl.tryRun(['show', '-p', 'UnitPath', '--value'])
  if (unitPath.code === 0) {
    const parsed = parseSystemdUnitDir(unitPath.stdout, systemctl.runtimeDir)
    if (parsed) return parsed
  }
  const managerEnv = await systemdManagerEnvironment(deps, systemctl)
  if (managerEnv !== null) {
    const config = managerEnv.XDG_CONFIG_HOME?.trim()
    const base =
      config && path.isAbsolute(config) ? config : path.join(requireServiceHome(deps), '.config')
    return path.join(base, 'systemd', 'user')
  }
  return path.join(requireServiceHome(deps), '.config', 'systemd', 'user')
}

async function resolveInstalledSystemdUnitFile(
  deps: ServiceDeps,
  systemctl: SystemctlRunner,
): Promise<string | null> {
  if (deps.dir) {
    const file = path.join(deps.dir, SYSTEMD_UNIT)
    return (await exists(file)) ? file : null
  }
  let primary: string | null = null
  try {
    primary = path.join(await resolveSystemdUnitDir(deps, systemctl), SYSTEMD_UNIT)
  } catch (error) {
    if (!(error instanceof HomeDirectoryError)) throw error
  }
  if (primary && (await exists(primary))) return primary
  const fragment = await systemctl.tryRun(['show', '-p', 'FragmentPath', '--value', SYSTEMD_UNIT])
  if (fragment.code === 0) {
    const loaded = fragment.stdout.trim()
    if (loaded && isUserUnitPath(loaded, systemctl.runtimeDir) && (await exists(loaded))) {
      return loaded
    }
  }
  const fallbacks: string[] = []
  if (deps.home) {
    fallbacks.push(path.join(deps.home, '.config', 'systemd', 'user', SYSTEMD_UNIT))
  }
  try {
    fallbacks.push(serviceFile(deps))
  } catch (error) {
    if (!(error instanceof HomeDirectoryError)) throw error
  }
  for (const candidate of fallbacks) {
    if (candidate !== primary && (await exists(candidate))) return candidate
  }
  return null
}

/** Resolves the target service file path, querying the systemd user manager on Linux. */
export async function resolveServiceFile(deps: ServiceDeps): Promise<string> {
  if (deps.dir || deps.platform === 'darwin') return serviceFile(deps)
  const systemctl = await createSystemctlRunner(deps)
  return path.join(await resolveSystemdUnitDir(deps, systemctl), SYSTEMD_UNIT)
}

/** Reports whether the Kettu daemon service file is installed for this user. */
export async function isServiceInstalled(deps: ServiceDeps): Promise<boolean> {
  if (deps.dir || deps.platform === 'darwin') {
    try {
      return await exists(serviceFile(deps))
    } catch (error) {
      if (error instanceof HomeDirectoryError) return false
      throw error
    }
  }
  const systemctl = await createSystemctlRunner(deps)
  return (await resolveInstalledSystemdUnitFile(deps, systemctl)) !== null
}

/** Inspects the Linux systemd user manager environment and `kettu.service` unit state. */
export async function inspectSystemdService(
  deps: ServiceDeps,
): Promise<SystemdServiceInspection | null> {
  if (deps.platform === 'darwin') return null
  const systemctl = await createSystemctlRunner(deps)
  const managerEnv = await systemdManagerEnvironment(deps, systemctl)
  const show = await systemctl.tryRun([
    'show',
    '-p',
    'ActiveState',
    '-p',
    'SubState',
    '-p',
    'MainPID',
    '-p',
    'FragmentPath',
    '-p',
    'Environment',
    SYSTEMD_UNIT,
  ])
  const props: Record<string, string> = {}
  if (show.code === 0) {
    for (const line of show.stdout.split(/\r?\n/)) {
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      props[line.slice(0, eq)] = line.slice(eq + 1)
    }
  }
  const activeState = props.ActiveState?.trim() || null
  const subState = props.SubState?.trim() || null
  const pidNum = Number.parseInt(props.MainPID?.trim() || '', 10)
  const mainPid = Number.isSafeInteger(pidNum) && pidNum > 0 ? pidNum : null
  const fragmentPath = props.FragmentPath?.trim() || null
  const unitEnv = parseSystemdUnitEnvironment(props.Environment ?? '')

  const defaultConfig = managerEnv?.XDG_CONFIG_HOME?.trim()
  const configBase =
    defaultConfig && path.isAbsolute(defaultConfig)
      ? defaultConfig
      : deps.home
        ? path.join(deps.home, '.config')
        : null
  const unitDir = deps.dir ? deps.dir : configBase ? path.join(configBase, 'systemd', 'user') : null
  const defaultUnitFile = deps.home
    ? path.join(deps.home, '.config', 'systemd', 'user', SYSTEMD_UNIT)
    : null
  const resolvedUnitFile = unitDir ? path.join(unitDir, SYSTEMD_UNIT) : null
  const installed =
    Boolean(fragmentPath && path.isAbsolute(fragmentPath) && (await exists(fragmentPath))) ||
    (resolvedUnitFile !== null && (await exists(resolvedUnitFile))) ||
    (!deps.dir &&
      defaultUnitFile !== null &&
      resolvedUnitFile !== defaultUnitFile &&
      (await exists(defaultUnitFile)))

  if (managerEnv === null && show.code !== 0 && !installed) return null
  return {
    managerEnv,
    installed,
    activeState,
    subState,
    mainPid,
    fragmentPath,
    unitEnv,
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function isAcceptableBootoutResult(result: CommandResult): boolean {
  if (result.timedOut || result.signal) return false
  // 0: unloaded, 3/113: not loaded, 36 (EINPROGRESS): teardown accepted and still draining.
  return result.code === 0 || result.code === 3 || result.code === 36 || result.code === 113
}

function isRetryableLaunchctlBootstrapFailure(result: CommandResult): boolean {
  if (result.timedOut || result.signal) return false
  // 112: domain not found, 125: domain does not support action, 126/127: exec error / not found.
  if (
    result.code === null ||
    result.code === 112 ||
    result.code === 125 ||
    result.code === 126 ||
    result.code === 127
  ) {
    return false
  }
  return true
}

async function isLaunchAgentLoaded(deps: ServiceDeps, target: string): Promise<boolean> {
  return (await deps.run('launchctl', ['print', target])).code === 0
}

async function bootstrapLaunchAgent(
  deps: ServiceDeps,
  domain: string,
  file: string,
  retryDelaysMs: readonly number[],
): Promise<CommandResult> {
  const sleep = deps.sleep ?? delay
  let result = await deps.run('launchctl', ['bootstrap', domain, file])
  for (const waitMs of retryDelaysMs) {
    if (result.code === 0 || !isRetryableLaunchctlBootstrapFailure(result)) break
    await sleep(waitMs)
    result = await deps.run('launchctl', ['bootstrap', domain, file])
  }
  return result
}

export interface Installed {
  file: string
  /** Where the daemon's output goes; journald's on Linux. */
  log: string | null
  /** Why the service may stop when the user logs out, if it may. */
  warning: string | null
  /** Informational notices (backup of unparseable previous file, unforwarded shell env names). */
  notices?: string[]
  /** Backup path when an existing service file could not be parsed before rewriting. */
  backupFile?: string | null
  /** Sorted names (never values) of KETTU_* and proxy vars in the shell not written to the service. */
  unforwardedEnv?: string[]
}

/** Writes the service file and starts the service, replacing one already there. */
export async function installService(
  deps: ServiceDeps,
  command: ServiceCommand,
  dataPath: string,
): Promise<Installed> {
  assertValidServiceCommand(command, {
    dataPath,
    ...(deps.platform === 'darwin' ? { log: logPath(dataPath) } : {}),
  })
  if (deps.platform === 'darwin') {
    const file = serviceFile(deps)
    const domain = `gui/${deps.uid}`
    // launchd runs a LaunchAgent in a desktop session; over SSH alone there is none to join.
    if ((await deps.run('launchctl', ['print', domain])).code !== 0) {
      throw new ServiceError(
        'launchd runs the service only while you are logged in to this Mac at its desktop. ' +
          'Log in there, or turn on automatic login, and run this again.',
      )
    }
    const log = logPath(dataPath)
    const target = `${domain}/${LAUNCH_AGENT_LABEL}`
    const previousPlist = await readOptionalBuffer(file)
    const previousMode = previousPlist !== null ? await readOptionalFileMode(file) : null
    const targetMode = previousMode ?? 0o644
    const parsedPrevious =
      previousPlist !== null ? parseLaunchAgentPlistEnvironment(previousPlist) : null
    const effectiveCommand = parsedPrevious?.ok
      ? mergeServiceCommandEnv(command, parsedPrevious.env)
      : command
    // Validate and render the plist before creating folders, backups, or mutating launchd.
    const nextPlist = Buffer.from(launchAgent(effectiveCommand, log), 'utf8')
    const needsBackup = previousPlist !== null && parsedPrevious !== null && !parsedPrevious.ok
    await ensurePrivateFolder(path.dirname(log))
    await mkdir(path.dirname(file), { recursive: true })
    const wasLoaded = await isLaunchAgentLoaded(deps, target)
    const plistUnchanged =
      previousPlist !== null && previousPlist.equals(nextPlist) && (await isRegularFile(file))
    const stagedFile = stagedTempPath(file)
    let stagedWritten = false
    let stagedReplaced = false
    let backupFile: string | null = null
    let bootoutAttempted = false
    let bootoutSucceeded = false
    let bootstrapAttempted = false
    try {
      if (!plistUnchanged) {
        await writeFile(stagedFile, nextPlist, { mode: targetMode })
        await chmod(stagedFile, targetMode)
        stagedWritten = true
      }
      const lintTarget = plistUnchanged ? file : stagedFile
      const lint = await deps.run('plutil', ['-lint', lintTarget])
      if (lint.code !== 0 && lint.code !== 127) {
        throw failure(`plutil -lint ${lintTarget}`, lint)
      }
      await must(deps, 'launchctl', ['enable', target])
      if (wasLoaded) {
        bootoutAttempted = true
        // A service already running stops first, so it starts from the file just written.
        const bootout = await deps.run('launchctl', ['bootout', target], {
          timeoutMs: SERVICE_STOP_TIMEOUT_MS,
        })
        if (!isAcceptableBootoutResult(bootout)) {
          throw failure(`launchctl bootout ${target}`, bootout)
        }
        bootoutSucceeded = true
      }
      if (!plistUnchanged) {
        if (needsBackup && previousPlist !== null) {
          backupFile = await writeServiceBackup(file, previousPlist)
        }
        await rename(stagedFile, file)
        stagedReplaced = true
      }
      // bootout can return before the old process is gone, which fails bootstrap until it exits.
      const retryDelays = wasLoaded
        ? LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS
        : LAUNCHD_SHORT_BOOTSTRAP_RETRY_DELAYS_MS
      bootstrapAttempted = true
      const result = await bootstrapLaunchAgent(deps, domain, file, retryDelays)
      if (result.code !== 0) throw failure(`launchctl bootstrap ${domain} ${file}`, result)
      const unforwardedEnv = findUnforwardedServiceEnvNames(deps.env, effectiveCommand.env)
      const notices: string[] = []
      if (backupFile) notices.push(formatBackupNotice(backupFile))
      if (unforwardedEnv.length > 0) {
        notices.push(formatUnforwardedEnvNotice(file, unforwardedEnv, deps.platform))
      }
      return {
        file,
        log,
        warning: null,
        ...(notices.length > 0 ? { notices } : {}),
        ...(backupFile ? { backupFile } : {}),
        ...(unforwardedEnv.length > 0 ? { unforwardedEnv } : {}),
      }
    } catch (error) {
      // Restore the previous plist and LaunchAgent state if replacement failed after mutating
      // disk or unloading the old service.
      try {
        if (stagedReplaced) {
          if (previousPlist === null) {
            await rm(file, { force: true })
          } else {
            await writeFileAtomic(file, previousPlist, targetMode)
          }
        }
        if (backupFile) {
          await rm(backupFile, { force: true }).catch(() => {})
        }
        if (
          wasLoaded &&
          previousPlist !== null &&
          (!plistUnchanged || !bootstrapAttempted) &&
          (bootoutSucceeded || (bootoutAttempted && !(await isLaunchAgentLoaded(deps, target))))
        ) {
          await bootstrapLaunchAgent(deps, domain, file, LAUNCHD_SHORT_BOOTSTRAP_RETRY_DELAYS_MS)
        }
      } catch {
        // Preserve the original launchd or filesystem failure.
      }
      throw error
    } finally {
      if (stagedWritten && !stagedReplaced) {
        await rm(stagedFile, { force: true }).catch(() => {})
      }
    }
  }

  const systemctl = await createSystemctlRunner(deps)
  const file = path.join(await resolveSystemdUnitDir(deps, systemctl), SYSTEMD_UNIT)
  const previousUnit = await readOptionalBuffer(file)
  const parsedPrevious =
    previousUnit !== null ? parseSystemdUnitFileEnvironment(previousUnit) : null
  const effectiveCommand = parsedPrevious?.ok
    ? mergeServiceCommandEnv(command, parsedPrevious.env)
    : command
  // Validate and render the unit before creating directories, backups, or overwriting the file.
  const nextUnit = systemdUnit(effectiveCommand)
  await mkdir(path.dirname(file), { recursive: true })
  let backupFile: string | null = null
  if (previousUnit !== null && parsedPrevious !== null && !parsedPrevious.ok) {
    backupFile = await writeServiceBackup(file, previousUnit)
  }
  let reloaded = false
  await writeFile(file, nextUnit)
  try {
    await systemctl.run(['daemon-reload'])
    reloaded = true
    try {
      await systemctl.run(['enable', SYSTEMD_UNIT])
    } catch (error) {
      if (error instanceof ServiceError && !BUS_CONNECT_ERROR.test(error.message)) {
        throw new ServiceError(`${error.message} (unit file: ${file})`)
      }
      throw error
    }
    await systemctl.run(['restart', SYSTEMD_UNIT], SERVICE_STOP_TIMEOUT_MS)
  } catch (error) {
    // Keep the unit file on disk consistent with the running daemon if systemctl failed.
    try {
      if (previousUnit === null) {
        await rm(file, { force: true })
      } else {
        await writeFile(file, previousUnit)
      }
      if (backupFile) await rm(backupFile, { force: true }).catch(() => {})
      if (reloaded) await systemctl.tryRun(['daemon-reload'])
    } catch {
      // Preserve the original systemctl failure.
    }
    throw error
  }
  const unforwardedEnv = findUnforwardedServiceEnvNames(deps.env, effectiveCommand.env)
  const notices: string[] = []
  if (backupFile) notices.push(formatBackupNotice(backupFile))
  if (unforwardedEnv.length > 0) {
    notices.push(formatUnforwardedEnvNotice(file, unforwardedEnv, deps.platform))
  }
  const extra = {
    ...(notices.length > 0 ? { notices } : {}),
    ...(backupFile ? { backupFile } : {}),
    ...(unforwardedEnv.length > 0 ? { unforwardedEnv } : {}),
  }
  // Without linger, systemd stops the user's services when their last session ends.
  const username = systemdUserName(deps)
  if (username && (await isLingerEnabled(deps, username))) {
    return { file, log: null, warning: null, ...extra }
  }
  // Pass the username explicitly so loginctl resolves the UID via NSS instead of requiring
  // the caller's process to belong to a systemd-logind session cgroup (e.g. WSL2 terminals).
  const lingerArgs = username ? ['enable-linger', username] : ['enable-linger']
  const linger = await deps.run('loginctl', lingerArgs)
  const userLabel = username ?? '$USER'
  return {
    file,
    log: null,
    warning:
      linger.code === 0
        ? null
        : `${failure(`loginctl ${lingerArgs.join(' ')}`, linger).message}\n` +
          'The service stops when you log out until linger is on: ' +
          `sudo loginctl enable-linger ${userLabel}`,
    ...extra,
  }
}

/** Stops the service and removes its file; false when it was not installed. */
export async function uninstallService(deps: ServiceDeps): Promise<boolean> {
  if (deps.platform === 'darwin') {
    const file = serviceFile(deps)
    const installed = await exists(file)
    const result = await deps.run(
      'launchctl',
      ['bootout', `gui/${deps.uid}/${LAUNCH_AGENT_LABEL}`],
      { timeoutMs: SERVICE_STOP_TIMEOUT_MS },
    )
    // 3 and 113 mean no such service is loaded.
    if (result.code !== 0 && result.code !== 3 && result.code !== 113 && installed) {
      throw failure(`launchctl bootout gui/${deps.uid}/${LAUNCH_AGENT_LABEL}`, result)
    }
    await rm(file, { force: true })
    return installed
  }
  const systemctl = await createSystemctlRunner(deps)
  const file = await resolveInstalledSystemdUnitFile(deps, systemctl)
  if (!file) return false
  // Linger stays on: other services of the user may need it.
  await systemctl.run(['disable', '--now', SYSTEMD_UNIT], SERVICE_STOP_TIMEOUT_MS)
  await rm(file, { force: true })
  await systemctl.run(['daemon-reload'])
  return true
}

/** Stops the service's daemon and starts it again; false when no service is installed. */
export async function restartService(deps: ServiceDeps): Promise<boolean> {
  if (deps.platform === 'darwin') {
    if (!(await exists(serviceFile(deps)))) return false
    // -k stops the running daemon first; launchd waits for it as it does at logout.
    await must(deps, 'launchctl', ['kickstart', '-k', `gui/${deps.uid}/${LAUNCH_AGENT_LABEL}`], {
      timeoutMs: SERVICE_STOP_TIMEOUT_MS,
    })
  } else {
    const systemctl = await createSystemctlRunner(deps)
    if (!(await resolveInstalledSystemdUnitFile(deps, systemctl))) return false
    await systemctl.run(['restart', SYSTEMD_UNIT], SERVICE_STOP_TIMEOUT_MS)
  }
  return true
}
