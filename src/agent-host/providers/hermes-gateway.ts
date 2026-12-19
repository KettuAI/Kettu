// The gateway daemon of Hermes Agent. Its ACP process only views a session: the first session of a
// home folder starts a daemon, detached, that serves the requests and keeps running after the
// process ends. A session on a model API runs on a home folder of its own, so that daemon is the
// session's: it is stopped when the session ends, and again when the host starts for one a crash
// left behind. Nothing here ever stops a daemon that is not recorded in a home of Kettu's own, and
// a recorded process is only signalled once it proves to be the gateway of that very home.

import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { Env } from '../find-command'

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
/** How long a gateway has to leave after SIGTERM, and after SIGKILL. */
const TERM_GRACE_MS = 5_000
const KILL_GRACE_MS = 2_000
const POLL_MS = 100
/** The start of a process is read in whole seconds, so a record's time gets this much room. */
const START_TOLERANCE_MS = 2_000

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

function samePath(a: string, b: string, platform: Platform): boolean {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const left = paths.resolve(a)
  const right = paths.resolve(b)
  return platform === 'win32' || platform === 'darwin'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

async function realOrResolved(target: string): Promise<string> {
  try {
    return await realpath(target)
  } catch {
    return path.resolve(target)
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
  const recorded = await realOrResolved(recordedHome)
  const own = await realOrResolved(home)
  if (!samePath(recorded, own, platform)) return null
  return { pid, home: recordedHome, writtenAt: info.mtimeMs }
}

/** Whether a command line is the one of a gateway that serves, as `python -m hermes_cli.main ... gateway run`. */
export function isGatewayCommand(command: string): boolean {
  return /\bhermes/i.test(command) && /(?:^|\s)gateway\s+run(?:\s|$)/.test(command)
}

/**
 * The process that may be stopped for a home, or null: one the home records as its gateway, that
 * still runs as a gateway, and whose environment names this home when it can be read. The start of
 * the process must come before the record was last written, so that a process that took the
 * number of a gateway long gone is never taken for it.
 */
export async function ownedGatewayPid(home: string, deps: GatewayDeps): Promise<number | null> {
  const record = await readGatewayRecord(home, deps.platform)
  if (!record || record.pid === deps.ownPid) return null
  const own = await realOrResolved(home)
  const info = await deps.inspect(record.pid, own)
  if (!info || !isGatewayCommand(info.command)) return null
  if (info.home !== null) {
    return samePath(await realOrResolved(info.home), own, deps.platform) ? record.pid : null
  }
  if (info.startedAt === null) return null
  return info.startedAt <= record.writtenAt + START_TOLERANCE_MS ? record.pid : null
}

async function waitGone(pid: number, ms: number, deps: GatewayDeps): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += POLL_MS) {
    if (!deps.alive(pid)) return true
    await deps.sleep(POLL_MS)
  }
  return !deps.alive(pid)
}

/**
 * Ends the gateway a home records: SIGTERM, then SIGKILL once it did not leave in time, each time
 * after proving again that the process is the gateway of that home. Resolves to what was done.
 */
export async function endGateway(
  home: string,
  deps: GatewayDeps,
): Promise<'none' | 'stopped' | 'killed' | 'left'> {
  const pid = await ownedGatewayPid(home, deps)
  if (pid === null) return 'none'
  try {
    deps.signal(pid, 'SIGTERM')
  } catch {
    return 'left'
  }
  if (await waitGone(pid, TERM_GRACE_MS, deps)) return 'stopped'
  if ((await ownedGatewayPid(home, deps)) !== pid) return 'left'
  try {
    deps.signal(pid, 'SIGKILL')
  } catch {
    return 'left'
  }
  return (await waitGone(pid, KILL_GRACE_MS, deps)) ? 'killed' : 'left'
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
  const deps = gatewayDeps(options.deps)
  const { home } = options
  if (!(await hasControlFiles(home))) return
  // The command is Hermes' own, which starts the way a session does: it must not publish launchers
  // or install anything either.
  const env: Env = { ...options.env, HERMES_HOME: home, HERMES_DISABLE_LAZY_INSTALLS: '1' }
  await deps.run(
    options.command,
    [...options.args, 'gateway', 'stop', '--yes'],
    env,
    path.dirname(home),
    STOP_COMMAND_TIMEOUT_MS,
  )
  const outcome = await endGateway(home, deps)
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
  options: { deps?: Partial<GatewayDeps>; log?: StopGatewayOptions['log'] } = {},
): Promise<number> {
  const deps = gatewayDeps(options.deps)
  const root = await realOrResolved(runsFolder)
  let runs: string[]
  try {
    runs = await readdir(root)
  } catch {
    return 0
  }
  let stopped = 0
  await Promise.all(
    runs.map(async (name) => {
      const home = path.join(root, name, HERMES_HOME_FOLDER)
      const real = await realOrResolved(home)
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

function runCommand(
  command: string,
  args: readonly string[],
  env: Env,
  cwd: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const clean = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    )
    try {
      const child = execFile(
        command,
        [...args],
        { env: clean, cwd, timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true },
        () => resolve(),
      )
      child.stdin?.end()
    } catch {
      resolve()
    }
  })
}

export function gatewayDeps(overrides: Partial<GatewayDeps> = {}): GatewayDeps {
  const platform = overrides.platform ?? (process.platform as Platform)
  return {
    platform,
    // Windows has no way here to prove what a process is, so it never gets a signal.
    inspect: platform === 'win32' ? () => Promise.resolve(null) : inspectPosix,
    alive: (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    },
    signal: (pid, signal) => process.kill(pid, signal),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    run: runCommand,
    ownPid: process.pid,
    ...overrides,
  }
}
