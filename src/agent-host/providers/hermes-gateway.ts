// The gateway daemon of Hermes Agent. Its ACP process only views a session: the first session of a
// home folder starts a daemon, detached, that serves the requests and keeps running after the
// process ends. A session on a model API runs on a home folder of its own, so that daemon is the
// session's: it is stopped when the session ends, and again when the host starts for one a crash
// left behind. Nothing here ever stops a daemon that is not recorded in a home of Kettu's own, and
// a recorded process is only signalled once it proves to be the gateway of that very home.

import { execFile, spawn } from 'node:child_process'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { spawnArguments } from '../agent-process'
import { deleteEnv, needsShell, type Env } from '../find-command'
import { runTool } from '../process-tree'

/** A process a harness starts on its own for a session on a model provider and leaves running. */
export interface ProviderDaemon {
  kind: 'hermes-gateway'
  /** The folder the daemon was started for, by path relative to the run's folder. */
  home: string
}

/** The home folder of a session's Hermes, in the run's own folder. */
export const HERMES_HOME_FOLDER = 'home'

/** The record a gateway writes into its home, and the kind it carries. */
const RECORD_FILE = 'gateway.pid'
const RECORD_KIND = 'hermes-gateway'

/** What a home holds once a gateway was started for it. */
const CONTROL_FILES: readonly string[] = [
  RECORD_FILE,
  'gateway.lock',
  'gateway_state.json',
  'gateway-starts.log',
]

/** How long `hermes gateway stop` may take, it being given up on after that. */
const STOP_COMMAND_TIMEOUT_MS = 20_000
/** How long a Windows CIM query or `taskkill` call may take before timing out. */
const WINDOWS_INSPECT_TIMEOUT_MS = 10_000
const WINDOWS_TASKKILL_TIMEOUT_MS = 10_000
/** How long a gateway has to leave after SIGTERM, and after SIGKILL / taskkill. */
const TERM_GRACE_MS = 5_000
const KILL_GRACE_MS = 2_000
const POLL_MS = 100
/** The start of a process is read in whole seconds, so a record's time gets this much room. */
const START_TOLERANCE_MS = 2_000
// Windows file times count 100 ns intervals from 1601-01-01T00:00:00Z.
const FILETIME_EPOCH_MS = 11_644_473_600_000

export interface GatewayRecord {
  pid: number
  /** The home the gateway says it serves. */
  home: string
  /** When the record was last written. */
  writtenAt: number
}

export interface ProcessInfo {
  command: string
  /** When the process started, in ms since the epoch; null when it cannot be read. */
  startedAt: number | null
  /** The `HERMES_HOME` of its environment; null when the environment cannot be read. */
  home: string | null
}

/** What stopping a daemon needs from the system, which a test replaces. */
export interface GatewayDeps {
  platform: Platform
  /** The process with `pid`, or null when none runs; `home` is the one its environment is looked at for. */
  inspect(pid: number, home: string): Promise<ProcessInfo | null>
  /** Whether a process with `pid` runs. */
  alive(pid: number): boolean
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void
  /** Ends a process and its descendants on Windows (`taskkill /T /F /PID`). */
  killTree?(pid: number): Promise<void>
  sleep(ms: number): Promise<void>
  /** Runs `hermes` and resolves once it ended or `timeoutMs` passed; never rejects. */
  run(
    command: string,
    args: readonly string[],
    env: Env,
    cwd: string,
    timeoutMs: number,
  ): Promise<void>
  ownPid: number
}

function stripWindowsExtendedPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\') || value.startsWith('\\\\?\\unc\\')) {
    return `\\\\${value.slice('\\\\?\\UNC\\'.length)}`
  }
  if (value.startsWith('\\\\?\\')) return value.slice('\\\\?\\'.length)
  return value
}

function samePath(a: string, b: string, platform: Platform): boolean {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const left = paths.resolve(platform === 'win32' ? stripWindowsExtendedPrefix(a) : a)
  const right = paths.resolve(platform === 'win32' ? stripWindowsExtendedPrefix(b) : b)
  return platform === 'win32' || platform === 'darwin'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

async function realOrResolved(
  target: string,
  platform: Platform = process.platform as Platform,
): Promise<string> {
  try {
    return await realpath(target)
  } catch {
    const paths = platform === 'win32' ? path.win32 : path.posix
    return paths.resolve(platform === 'win32' ? stripWindowsExtendedPrefix(target) : target)
  }
}

/**
 * The gateway a home records, or null when the home has no record that is a regular file in it
 * (never a link, which could lead to the record of another home) or when the record does not say it
 * is a gateway's of that home.
 */
export async function readGatewayRecord(
  home: string,
  platform: Platform = process.platform as Platform,
): Promise<GatewayRecord | null> {
  const file = path.join(home, RECORD_FILE)
  let info
  try {
    info = await lstat(file)
  } catch {
    return null
  }
  if (!info.isFile()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  const { pid, kind } = record
  const recordedHome = record.hermes_home
  if (kind !== RECORD_KIND || typeof recordedHome !== 'string' || recordedHome === '') return null
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) return null
  const recorded = await realOrResolved(recordedHome, platform)
  const own = await realOrResolved(home, platform)
  if (!samePath(recorded, own, platform)) return null
  return { pid, home: recordedHome, writtenAt: info.mtimeMs }
}

/** Whether a command line is the one of a gateway that serves, as `python -m hermes_cli.main ... gateway run`. */
export function isGatewayCommand(command: string): boolean {
  return (
    /\bhermes/i.test(command) && /(?:^|\s)["']*gateway["']*\s+["']*run["']*(?:\s|$)/.test(command)
  )
}

async function matchesGatewayRecord(
  home: string,
  record: GatewayRecord,
  deps: GatewayDeps,
): Promise<boolean> {
  if (record.pid === deps.ownPid || !deps.alive(record.pid)) return false
  const own = await realOrResolved(home, deps.platform)
  const info = await deps.inspect(record.pid, own)
  if (!info || !isGatewayCommand(info.command)) return false
  if (info.home !== null) {
    return samePath(await realOrResolved(info.home, deps.platform), own, deps.platform)
  }
  if (info.startedAt === null) return false
  return info.startedAt <= record.writtenAt + START_TOLERANCE_MS
}

/**
 * The process that may be stopped for a home, or null: one the home records as its gateway, that
 * still runs as a gateway, and whose environment names this home when it can be read. The start of
 * the process must come before the record was last written, so that a process that took the
 * number of a gateway long gone is never taken for it.
 */
export async function ownedGatewayPid(home: string, deps: GatewayDeps): Promise<number | null> {
  const record = await readGatewayRecord(home, deps.platform)
  if (!record) return null
  return (await matchesGatewayRecord(home, record, deps)) ? record.pid : null
}

async function waitGone(pid: number, ms: number, deps: GatewayDeps): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += POLL_MS) {
    if (!deps.alive(pid)) return true
    await deps.sleep(POLL_MS)
  }
  return !deps.alive(pid)
}

async function forceStopGatewayPid(pid: number, deps: GatewayDeps): Promise<'killed' | 'left'> {
  if (deps.platform === 'win32') {
    try {
      if (deps.killTree) await deps.killTree(pid)
      else deps.signal(pid, 'SIGKILL')
    } catch {
      return deps.alive(pid) ? 'left' : 'killed'
    }
    return (await waitGone(pid, KILL_GRACE_MS, deps)) ? 'killed' : 'left'
  }
  try {
    deps.signal(pid, 'SIGKILL')
  } catch {
    return 'left'
  }
  return (await waitGone(pid, KILL_GRACE_MS, deps)) ? 'killed' : 'left'
}

/**
 * Ends the gateway a home records: on POSIX, SIGTERM then SIGKILL once it did not leave in time;
 * on Windows, `taskkill /T /F /PID` for its process tree after proving the recorded process is the
 * gateway of that home. Resolves to what was done.
 */
export async function endGateway(
  home: string,
  deps: GatewayDeps,
): Promise<'none' | 'stopped' | 'killed' | 'left'> {
  const pid = await ownedGatewayPid(home, deps)
  if (pid === null) return 'none'
  if (deps.platform === 'win32') return forceStopGatewayPid(pid, deps)
  try {
    deps.signal(pid, 'SIGTERM')
  } catch {
    return 'left'
  }
  if (await waitGone(pid, TERM_GRACE_MS, deps)) return 'stopped'
  if ((await ownedGatewayPid(home, deps)) !== pid) return 'left'
  return forceStopGatewayPid(pid, deps)
}

async function hasControlFiles(home: string): Promise<boolean> {
  for (const name of CONTROL_FILES) {
    if (
      await lstat(path.join(home, name)).then(
        () => true,
        () => false,
      )
    )
      return true
  }
  return false
}

export interface StopGatewayOptions {
  /** The session's home folder, as a path. */
  home: string
  /** What the harness is started with, and the words that go before its subcommand. */
  command: string
  args: readonly string[]
  /** The environment the session's process had. */
  env: Env
  platform?: Platform
  deps?: Partial<GatewayDeps>
  log?: (level: 'info' | 'warn', message: string) => void
}

/**
 * Stops the daemon of a session that ended. Hermes' own `gateway stop` goes first, with the
 * session's home and `--yes`, since it refuses over a turn still running; it only looks at the
 * home it is given. Once it is done, or given up on after its time, a daemon that is still
 * recorded is ended by its pid after the checks above.
 */
export async function stopHermesGateway(options: StopGatewayOptions): Promise<void> {
  const deps = gatewayDeps({
    ...(options.platform ? { platform: options.platform } : {}),
    ...options.deps,
  })
  const { home } = options
  if (!(await hasControlFiles(home))) return
  const priorRecord = await readGatewayRecord(home, deps.platform)
  // The command is Hermes' own, which starts the way a session does: it must not publish launchers
  // or install anything either.
  const env: Env = { ...options.env }
  deleteEnv(env, 'HERMES_HOME', deps.platform)
  deleteEnv(env, 'HERMES_DISABLE_LAZY_INSTALLS', deps.platform)
  env.HERMES_HOME = home
  env.HERMES_DISABLE_LAZY_INSTALLS = '1'
  await deps.run(
    options.command,
    [...options.args, 'gateway', 'stop', '--yes'],
    env,
    path.dirname(home),
    STOP_COMMAND_TIMEOUT_MS,
  )
  let outcome = await endGateway(home, deps)
  // `hermes gateway stop` may unlink `gateway.pid` while the daemon is still shutting down and
  // holding file handles in `home`; wait for that verified process to exit (or force-stop it if
  // it hangs) before the caller deletes the session folder.
  if (
    outcome === 'none' &&
    priorRecord !== null &&
    priorRecord.pid !== deps.ownPid &&
    deps.alive(priorRecord.pid) &&
    (await matchesGatewayRecord(home, priorRecord, deps))
  ) {
    if (!(await waitGone(priorRecord.pid, TERM_GRACE_MS, deps))) {
      outcome = (await matchesGatewayRecord(home, priorRecord, deps))
        ? await forceStopGatewayPid(priorRecord.pid, deps)
        : 'left'
    }
  }
  if (outcome === 'killed' || outcome === 'left') {
    options.log?.(
      'warn',
      outcome === 'killed'
        ? 'The gateway of a session on a model API had to be killed'
        : 'The gateway of a session on a model API could not be stopped',
    )
  }
}

/**
 * Stops the gateways that sessions on a model API left running, as when the host starts after a
 * crash. It looks only in the homes of the runs folder, and goes by the pid each records.
 */
export async function stopLeftoverGateways(
  runsFolder: string,
  options: {
    platform?: Platform
    deps?: Partial<GatewayDeps>
    log?: StopGatewayOptions['log']
    /** Restricts cleanup to run folder names snapshotted before host:ready. */
    onlyRuns?: readonly string[]
  } = {},
): Promise<number> {
  const deps = gatewayDeps({
    ...(options.platform ? { platform: options.platform } : {}),
    ...options.deps,
  })
  const root = await realOrResolved(runsFolder, deps.platform)
  let runs: readonly string[]
  if (options.onlyRuns !== undefined) {
    runs = options.onlyRuns
  } else {
    try {
      runs = await readdir(root)
    } catch {
      return 0
    }
  }
  if (runs.length === 0) return 0
  let stopped = 0
  await Promise.all(
    runs.map(async (name) => {
      const home = path.join(root, name, HERMES_HOME_FOLDER)
      const real = await realpath(home).catch(() => null)
      if (!real) return
      const relation = path.relative(root, real)
      if (relation === '' || relation.startsWith('..') || path.isAbsolute(relation)) return
      const outcome = await endGateway(real, deps)
      if (outcome === 'stopped' || outcome === 'killed') {
        stopped += 1
        options.log?.(
          'info',
          'Stopped the gateway of a session on a model API a crash left running',
        )
      } else if (outcome === 'left') {
        options.log?.('warn', 'A gateway of a session on a model API could not be stopped')
      }
    }),
  )
  return stopped
}

function execPs(args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'ps',
      [...args],
      { timeout: 5_000, env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 4 << 20 },
      (error, stdout) => resolve(error ? null : stdout.trim() || null),
    )
  })
}

/**
 * The `HERMES_HOME` in the text `ps eww` prints, which joins the environment with spaces. A path
 * with spaces in it cannot be told apart from the next variable, so the home that is expected is
 * looked for first, and only another home is cut at the next space.
 */
export function homeFromEnvironmentText(text: string, expected: string): string | null {
  const match = /(?:^|\s)HERMES_HOME=/.exec(text)
  if (!match) return null
  const rest = text.slice(match.index + match[0].length)
  if (
    rest.startsWith(expected) &&
    (rest.length === expected.length || /\s/.test(rest[expected.length]!))
  ) {
    return expected
  }
  return rest.split(/\s/)[0] ?? null
}

/** The `HERMES_HOME` of a process where the system lets it be read: /proc on Linux, else `ps`. */
async function environmentHome(pid: number, expected: string): Promise<string | null> {
  try {
    const raw = await readFile(`/proc/${pid}/environ`, 'utf8')
    for (const entry of raw.split('\0')) {
      if (entry.startsWith('HERMES_HOME=')) return entry.slice('HERMES_HOME='.length)
    }
    return null
  } catch {
    // Not Linux, or not the user's process.
  }
  // A program the system protects shows no environment, which reads as unknown.
  const text = await execPs(['eww', '-p', String(pid)])
  return text ? homeFromEnvironmentText(text, expected) : null
}

async function inspectPosix(pid: number, expected: string): Promise<ProcessInfo | null> {
  const command = await execPs(['-ww', '-o', 'command=', '-p', String(pid)])
  if (!command) return null
  const started = Date.parse((await execPs(['-o', 'lstart=', '-p', String(pid)])) ?? '')
  return {
    command,
    startedAt: Number.isNaN(started) ? null : started,
    home: await environmentHome(pid, expected),
  }
}

function windowsSystemTool(
  subpath: readonly string[],
  fallback: string,
  systemRoot?: string,
): string {
  const root = systemRoot ?? process.env.SystemRoot ?? process.env.SYSTEMROOT
  return root ? path.win32.join(root, ...subpath) : fallback
}

function windowsPowerShellPath(systemRoot?: string): string {
  return windowsSystemTool(
    ['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'],
    'powershell.exe',
    systemRoot,
  )
}

function windowsTaskkillPath(systemRoot?: string): string {
  return windowsSystemTool(['System32', 'taskkill.exe'], 'taskkill', systemRoot)
}

/** PowerShell CIM query for a single Windows process's creation time and command line. */
export function buildWindowsInspectScript(pid: number): string {
  return (
    `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" ` +
    '-Property ProcessId,CreationDate,CommandLine | ' +
    'ForEach-Object { ' +
    "$cmd = if ($_.CommandLine) { ($_.CommandLine -replace '[\\r\\n\\t]+', ' ') } else { '' }; " +
    '$ft = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; ' +
    '"{0}`t{1}`t{2}" -f $_.ProcessId, $ft, $cmd }'
  )
}

/** Parses `pid\tfileTimeUtc\tcommandLine` emitted by `buildWindowsInspectScript`. */
export function parseWindowsProcessInfo(text: string, expectedPid: number): ProcessInfo | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, '').trimEnd()
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const pidText = parts[0]?.trim() ?? ''
    const fileTimeText = parts[1]?.trim() ?? ''
    if (!/^\d+$/.test(pidText) || !/^\d+$/.test(fileTimeText)) continue
    if (Number(pidText) !== expectedPid) continue
    const command = parts.slice(2).join('\t').trim()
    if (!command) return null
    const ticks = BigInt(fileTimeText)
    const startedAt = ticks > 0n ? Number(ticks / 10_000n) - FILETIME_EPOCH_MS : null
    return { command, startedAt, home: null }
  }
  return null
}

export interface WindowsToolOptions {
  runToolFn?: typeof runTool
  timeoutMs?: number
  systemRoot?: string
}

/** Inspects a single Windows process via CIM; fails closed (null) on any query or parse error. */
export async function inspectWindowsProcess(
  pid: number,
  options: WindowsToolOptions = {},
): Promise<ProcessInfo | null> {
  if (!Number.isInteger(pid) || pid <= 1) return null
  const run = options.runToolFn ?? runTool
  const file = windowsPowerShellPath(options.systemRoot)
  const encoded = Buffer.from(buildWindowsInspectScript(pid), 'utf16le').toString('base64')
  const timeoutMs = options.timeoutMs ?? WINDOWS_INSPECT_TIMEOUT_MS
  try {
    const stdout = await run(
      file,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      timeoutMs,
    )
    return parseWindowsProcessInfo(stdout, pid)
  } catch {
    return null
  }
}

/** Terminates a Windows process tree with `taskkill.exe /T /F /PID <pid>`. */
export async function killWindowsProcessTree(
  pid: number,
  options: WindowsToolOptions = {},
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return
  const run = options.runToolFn ?? runTool
  const file = windowsTaskkillPath(options.systemRoot)
  const timeoutMs = options.timeoutMs ?? WINDOWS_TASKKILL_TIMEOUT_MS
  await run(file, ['/T', '/F', '/PID', String(pid)], timeoutMs).catch(
    (error: NodeJS.ErrnoException) => {
      // `taskkill` exits non-zero when the pid already exited; propagate timeouts and launch errors.
      if (error.code === 'ETIMEDOUT' || error.code === 'ENOENT' || error.code === 'EACCES') {
        throw error
      }
    },
  )
}

export interface RunCommandOptions {
  platform?: Platform
  spawnProcess?: typeof spawn
  killTree?: (pid: number) => Promise<void>
  killGraceMs?: number
}

/**
 * Runs `hermes gateway stop --yes`, routing Windows `.cmd`/`.bat` shims through `cmd.exe` via
 * `spawnArguments` just like `HostedRun.spawn`. Kills the whole process tree if it times out.
 */
export function runGatewayStopCommand(
  command: string,
  args: readonly string[],
  env: Env,
  cwd: string,
  timeoutMs: number,
  options: RunCommandOptions = {},
): Promise<void> {
  const platform = options.platform ?? (process.platform as Platform)
  const spawnProcess = options.spawnProcess ?? spawn
  const killTree = options.killTree ?? ((pid: number) => killWindowsProcessTree(pid))
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS
  return new Promise((resolve) => {
    const clean = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    )
    let child
    try {
      const {
        file,
        args: spawnArgs,
        windowsVerbatimArguments,
      } = spawnArguments({ command, args: [...args], shell: needsShell(command, platform) })
      child = spawnProcess(file, spawnArgs, {
        env: clean,
        cwd,
        stdio: 'ignore',
        detached: platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments,
      })
    } catch {
      resolve()
      return
    }
    let settled = false
    let timedOut = false
    let killDone = false
    let childExited = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer !== null) clearTimeout(killTimer)
      child.removeListener('error', onError)
      child.removeListener('exit', onExit)
      child.removeListener('close', onExit)
      resolve()
    }
    const onExit = (): void => {
      childExited = true
      if (!timedOut || killDone) finish()
    }
    const onError = (): void => {
      if (!child.pid) finish()
    }
    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      const pid = child.pid
      let killing: Promise<void> = Promise.resolve()
      if (pid) {
        if (platform === 'win32') {
          killing = Promise.resolve(killTree(pid)).catch(() => {})
        } else {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            try {
              child.kill('SIGKILL')
            } catch {
              // Already gone.
            }
          }
        }
      }
      void killing.finally(() => {
        killDone = true
        if (childExited) {
          finish()
          return
        }
        killTimer = setTimeout(finish, killGraceMs)
        killTimer.unref?.()
      })
    }, timeoutMs)
    timer.unref?.()
    child.once('error', onError)
    child.once('exit', onExit)
    child.once('close', onExit)
  })
}

export function gatewayDeps(overrides: Partial<GatewayDeps> = {}): GatewayDeps {
  const platform = overrides.platform ?? (process.platform as Platform)
  const killTree =
    overrides.killTree ??
    (platform === 'win32' ? (pid: number) => killWindowsProcessTree(pid) : undefined)
  return {
    platform,
    inspect: platform === 'win32' ? (pid) => inspectWindowsProcess(pid) : inspectPosix,
    alive: (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    },
    signal: (pid, signal) => process.kill(pid, signal),
    ...(killTree ? { killTree } : {}),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    run: (command, args, env, cwd, timeoutMs) =>
      runGatewayStopCommand(command, args, env, cwd, timeoutMs, {
        platform,
        ...(killTree ? { killTree } : {}),
      }),
    ownPid: process.pid,
    ...overrides,
  }
}
