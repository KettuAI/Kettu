// Process trees: everything an agent started, found in one listing of the system's processes
// and stopped together. An agent's own process group is not enough on macOS and Linux: Claude
// Code runs each command in a group of its own, and a command whose CLI is killed outlives it.
// Main imports this file too, for the agents of a host that died.

import { execFile } from 'node:child_process'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { t } from './i18n'

export interface ProcessRow {
  pid: number
  ppid: number
  /** The process group; on Windows, which has none, the pid. */
  pgid: number
  /** Milliseconds since the epoch; from `ps`, to within a second. */
  startedAt: number
  /** 完整命令行文本（仅在带命令行列表查询时填充，用于定位单个后台任务子进程）。 */
  command?: string
}

/** A process named by its start time as well, so a reused pid is never taken for it. */
export interface ProcessId {
  pid: number
  startedAt: number
}

export interface TreeRoot extends ProcessId {
  /**
   * When it was last known to run. Once it has exited, only what started by then can be its:
   * a process that took its pid later may have started a group or children of its own. Without
   * it, an exited root's group and children are not followed.
   */
  seenAt?: number
  /**
   * POSIX process group this entry belonged to when noted. Used with `excludeDetached` so a
   * recorded descendant that later detached into its own group or session is not reaped.
   */
  pgid?: number
}

export interface TreeOptions {
  /**
   * On POSIX, exempt descendants that explicitly detached into another process group or session
   * (e.g. via `setsid` / `{ detached: true }` or `setpgid`), along with their subtrees.
   * Ignored on Windows, where `pgid` is synthetic (`pgid === pid`).
   */
  excludeDetached?: boolean
}

/** How far two readings of one process's start time may differ: `ps` reports whole seconds. */
export const START_SLACK_MS = 2_000

export function isProcess(row: ProcessRow, id: ProcessId): boolean {
  return row.pid === id.pid && Math.abs(row.startedAt - id.startedAt) <= START_SLACK_MS
}

/** `ps -A -o pid=,ppid=,pgid=,etime=`, where etime is `[[dd-]hh:]mm:ss`. */
export function parsePs(text: string, now: number): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(line)
    if (!match) continue
    const [, pid, ppid, pgid, days, hours, minutes, seconds] = match
    const elapsed =
      ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startedAt: now - elapsed * 1000,
    })
  }
  return rows
}

/** 解析 `ps -Aww -o pid=,ppid=,pgid=,etime=,args=` 的完整命令行输出。 */
export function parsePsWithCommand(text: string, now: number): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*?)\s*$/.exec(
      line,
    )
    if (!match) continue
    const [, pid, ppid, pgid, days, hours, minutes, seconds, command] = match
    const elapsed =
      ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startedAt: now - elapsed * 1000,
      command: command ?? '',
    })
  }
  return rows
}

// Windows file times count 100 ns intervals from 1601.
const FILETIME_EPOCH_MS = 11_644_473_600_000

/** The PowerShell listing below: pid, parent pid and creation time as a file time. */
export function parseCim(text: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const fileTime = Number(match[3])
    rows.push({
      pid,
      ppid: Number(match[2]),
      pgid: pid,
      startedAt: fileTime > 0 ? Math.round(fileTime / 10_000) - FILETIME_EPOCH_MS : 0,
    })
  }
  return rows
}

/** 解析带 CommandLine 的 Windows CIM 制表符输出：`pid\tppid\tfileTime\tcommandLine`。 */
export function parseCimWithCommand(text: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const pid = Number(parts[0]?.trim())
    const ppid = Number(parts[1]?.trim())
    const fileTime = Number(parts[2]?.trim())
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(fileTime)) continue
    const command = parts.slice(3).join('\t').trim()
    rows.push({
      pid,
      ppid,
      pgid: pid,
      startedAt: fileTime > 0 ? Math.round(fileTime / 10_000) - FILETIME_EPOCH_MS : 0,
      command,
    })
  }
  return rows
}

// Windows has no `ps`; the processes' parents and creation times come from CIM.
const CIM_SCRIPT =
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ' +
  "ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, " +
  '$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }) }'

// 带完整命令行的 Windows CIM 查询脚本（将命令行中的换行与制表符归一化为空格）。
const CIM_COMMAND_SCRIPT =
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine | ' +
  'ForEach-Object { ' +
  "$cmd = if ($_.CommandLine) { ($_.CommandLine -replace '[\\r\\n\\t]+', ' ') } else { '' }; " +
  '$ft = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; ' +
  '"{0}`t{1}`t{2}`t{3}" -f $_.ProcessId, $_.ParentProcessId, $ft, $cmd }'

export interface ToolOptions {
  /** A quit waits for it, which main cuts short: it gets the quit's shorter limit. */
  quitting?: boolean
}

/** What a quit aborts a tool's run with, so that the run's stop gets the quit's limits too. */
export const QUIT_REASON = new Error('Kettu is quitting')

export interface ProcessControl {
  platform: Platform
  list(options?: ToolOptions): Promise<ProcessRow[]>
  /** 查询包含完整命令行文本的系统进程快照，用于定向匹配单个后台命令子进程。 */
  listWithCommand?(options?: ToolOptions): Promise<ProcessRow[]>
  /** `process.kill`: a negative target addresses a process group; throws `ESRCH` once it is gone. */
  kill(target: number, signal: NodeJS.Signals | 0): void
  /**
   * `taskkill /T /F` for each pid; one that is already gone is not an error, but a run that
   * timed out is, since what it was ending may still run.
   */
  taskkill(pids: number[], options?: ToolOptions): Promise<void>
  delay(ms: number): Promise<void>
}

/** How long one run of each tool may take before it is killed and its call fails. */
export interface ToolLimits {
  /** A listing: `ps`, or the CIM query through PowerShell on Windows. */
  listMs: number
  taskkillMs: number
  quitListMs: number
  quitTaskkillMs: number
}

/**
 * Long enough for a slow machine, except while quitting, which main cuts short 6 s after
 * `host:shutdown`; the longest quit adds up to 5.25 s. A CIM query took 22 to 34 s on a loaded
 * windows-11-arm runner, and 77 s for its first, so a Windows listing outside a quit, which runs
 * in the background, gets 90 s.
 */
export function toolLimits(platform: Platform): ToolLimits {
  return {
    listMs: platform === 'win32' ? 90_000 : 10_000,
    taskkillMs: 10_000,
    // A CIM query takes 250 to 450 ms on windows-latest, `ps` 10 to 50 ms.
    quitListMs: platform === 'win32' ? 1_500 : 1_000,
    // `taskkill /T /F` on a Windows process tree routinely exceeds 500 ms; quitStopMs (3.5 s) and
    // KILL_WAIT_MS (0.5 s) still bound the overall quit window within main's 6 s shutdown budget.
    quitTaskkillMs: platform === 'win32' ? 1_500 : 500,
  }
}

/** Full path to Windows `taskkill.exe` under `SystemRoot`, falling back to PATH lookup. */
function windowsTaskkill(): string {
  const root = process.env.SystemRoot
  return root ? path.win32.join(root, 'System32', 'taskkill.exe') : 'taskkill'
}

/** Runs a tool to its end. Past `timeoutMs` it is killed, and the run fails with `ETIMEDOUT`. */
export function runTool(
  file: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        ...(env ? { env } : {}),
      },
      (error, stdout) => {
        if (!error) resolve(stdout)
        // `killed` is set only when execFile itself killed it, which here is the timeout.
        else if (error.killed) reject(toolTimedOut(file, timeoutMs))
        else reject(error)
      },
    )
  })
}

function toolTimedOut(file: string, timeoutMs: number): NodeJS.ErrnoException {
  const name = path.win32.basename(file)
  return Object.assign(new Error(t('process.toolTimedOut', { name, ms: timeoutMs })), {
    code: 'ETIMEDOUT',
  })
}

export interface ProcessControlOptions {
  limits?: ToolLimits
  /** Runs the tools; `runTool` by default. */
  run?: typeof runTool
}

/** How long a listing waits for others to share its run with; a quit's does not wait. */
const LIST_BATCH_MS = 50

interface Listings {
  /** 尚未发出的批次 Promise（50ms 合批窗口）。 */
  next: Map<number, Promise<ProcessRow[]>>
  /** 已在途执行中的单飞 Promise，避免 Windows PowerShell WMI 耗时数十秒时反复叠加拉起新进程。 */
  inFlight: Map<number, Promise<ProcessRow[]>>
  /** When a listing with that limit last timed out. */
  timedOutAt: Map<number, number>
}

/** The real tool's listings, shared by every control of the process: one `ps` serves them all. */
const toolListings: Listings = { next: new Map(), inFlight: new Map(), timedOutAt: new Map() }
const toolCommandListings: Listings = {
  next: new Map(),
  inFlight: new Map(),
  timedOutAt: new Map(),
}

/**
 * 合并 50ms 窗口内与当前在途执行中的进程列表查询：
 * 若已有同限时的查询在跑，直接复用其在途 Promise，杜绝 Windows 下 PowerShell WMI 并发雪崩。
 */
function sharedListing(
  listings: Listings,
  limitMs: number,
  batchMs: number,
  read: () => Promise<ProcessRow[]>,
): Promise<ProcessRow[]> {
  const timedOutAt = listings.timedOutAt.get(limitMs)
  if (timedOutAt !== undefined && Date.now() - timedOutAt < limitMs) {
    return Promise.reject(
      Object.assign(new Error(`The process listing timed out less than ${limitMs} ms ago`), {
        code: 'ETIMEDOUT',
      }),
    )
  }
  const running = listings.inFlight.get(limitMs)
  if (running) return running
  let listing = listings.next.get(limitMs)
  if (!listing) {
    listing = new Promise<void>((resolve) => setTimeout(resolve, batchMs)).then(() => {
      listings.next.delete(limitMs)
      const active = listings.inFlight.get(limitMs)
      if (active) return active
      const run = read()
        .catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
            listings.timedOutAt.set(limitMs, Date.now())
          }
          throw error
        })
        .finally(() => {
          if (listings.inFlight.get(limitMs) === run) listings.inFlight.delete(limitMs)
        })
      listings.inFlight.set(limitMs, run)
      return run
    })
    listings.next.set(limitMs, listing)
  }
  return listing
}

export function processControl(
  platform: Platform,
  { limits = toolLimits(platform), run = runTool }: ProcessControlOptions = {},
): ProcessControl {
  const listings =
    run === runTool ? toolListings : { next: new Map(), inFlight: new Map(), timedOutAt: new Map() }
  const commandListings =
    run === runTool
      ? toolCommandListings
      : { next: new Map(), inFlight: new Map(), timedOutAt: new Map() }
  return {
    platform,
    list({ quitting = false } = {}) {
      const limitMs = quitting ? limits.quitListMs : limits.listMs
      const batchMs = quitting ? 0 : LIST_BATCH_MS
      return sharedListing(listings, limitMs, batchMs, () => listWith(platform, run, limitMs))
    },
    listWithCommand({ quitting = false } = {}) {
      const limitMs = quitting ? limits.quitListMs : limits.listMs
      const batchMs = quitting ? 0 : LIST_BATCH_MS
      return sharedListing(commandListings, limitMs, batchMs, () =>
        listWithCommandWith(platform, run, limitMs),
      )
    },
    kill: (target, signal) => process.kill(target, signal),
    async taskkill(pids, { quitting = false } = {}) {
      const limitMs = quitting ? limits.quitTaskkillMs : limits.taskkillMs
      const file = platform === 'win32' ? windowsTaskkill() : 'taskkill'
      // taskkill takes many /PID arguments; a long list is split to stay well under the command line limit.
      for (let i = 0; i < pids.length; i += 64) {
        const args = ['/T', '/F', ...pids.slice(i, i + 64).flatMap((pid) => ['/PID', String(pid)])]
        // It exits with an error for a pid that is already gone.
        await run(file, args, limitMs).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ETIMEDOUT') throw error
        })
      }
    },
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}

/** One listing: `ps`, or on Windows the CIM query through PowerShell. */
async function listWith(
  platform: Platform,
  run: typeof runTool,
  limitMs: number,
): Promise<ProcessRow[]> {
  if (platform !== 'win32') {
    const text = await run('ps', ['-A', '-o', 'pid=,ppid=,pgid=,etime='], limitMs, {
      ...process.env,
      LC_ALL: 'C',
    })
    return parsePs(text, Date.now())
  }
  const root = process.env.SystemRoot
  const powershell = root
    ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const encoded = Buffer.from(CIM_SCRIPT, 'utf16le').toString('base64')
  const text = await run(
    powershell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    limitMs,
  )
  return parseCim(text)
}

/** 查询带完整命令行的进程快照：macOS/Linux 使用 `ps -Aww`，Windows 使用 CIM。 */
async function listWithCommandWith(
  platform: Platform,
  run: typeof runTool,
  limitMs: number,
): Promise<ProcessRow[]> {
  if (platform !== 'win32') {
    const text = await run('ps', ['-Aww', '-o', 'pid=,ppid=,pgid=,etime=,args='], limitMs, {
      ...process.env,
      LC_ALL: 'C',
    })
    return parsePsWithCommand(text, Date.now())
  }
  const root = process.env.SystemRoot
  const powershell = root
    ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const encoded = Buffer.from(CIM_COMMAND_SCRIPT, 'utf16le').toString('base64')
  const text = await run(
    powershell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    limitMs,
  )
  return parseCimWithCommand(text)
}

// On POSIX, every process group belongs to exactly one session, so leaving the root's session
// (`setsid` / `{ detached: true }`) or process group (`setpgid`) always changes `pgid`. Checking
// `pgid !== rootPgid` therefore catches both independent process groups and independent sessions
// uniformly across macOS (where `ps` has no numeric `sid` column) and Linux.
function isDetachedFromGroup(row: ProcessRow, rootPgid: number): boolean {
  return row.pgid > 0 && rootPgid > 0 && row.pgid !== rootPgid
}

/**
 * The processes in the tree of `root`, the root included while it runs. On macOS and Linux that
 * is its process group, whose members keep it after the root exits, and everything descended
 * from the group (omitting descendants in another process group or session when `excludeDetached`
 * is set). On Windows, which reparents nothing, it is everything descended from the root, whose
 * children keep its pid as their parent after it exits. Start times tell a reused pid apart: a
 * child never starts before its parent, and after the root exits only what started while it ran
 * (`seenAt`) is followed.
 */
export function treeOf(
  rows: ProcessRow[],
  root: TreeRoot,
  platform: Platform,
  options?: TreeOptions,
): ProcessRow[] {
  const excludeDetached = options?.excludeDetached === true && platform !== 'win32'
  const children = new Map<number, ProcessRow[]>()
  for (const row of rows) {
    const list = children.get(row.ppid)
    if (list) list.push(row)
    else children.set(row.ppid, [row])
  }
  const holder = rows.find((row) => row.pid === root.pid)
  const rootRuns = holder !== undefined && isProcess(holder, root)
  // A recorded non-root member carries the group it belonged to when noted; if it has since
  // detached into a different process group or session, exempt it and its entire subtree.
  if (
    excludeDetached &&
    rootRuns &&
    root.pgid !== undefined &&
    isDetachedFromGroup(holder, root.pgid)
  ) {
    return []
  }
  const rootPgid =
    platform !== 'win32' ? (rootRuns ? holder.pgid : (root.pgid ?? root.pid)) : root.pid
  const earliest = root.startedAt - START_SLACK_MS
  const latest = rootRuns ? Infinity : (root.seenAt ?? -Infinity) + START_SLACK_MS
  const ran = (row: ProcessRow): boolean => row.startedAt >= earliest && row.startedAt <= latest
  const members = new Map<number, ProcessRow>()
  const queue: ProcessRow[] = []
  const add = (row: ProcessRow): void => {
    if (row.pid <= 1 || row.pid === process.pid || members.has(row.pid)) return
    members.set(row.pid, row)
    queue.push(row)
  }
  if (rootRuns) add(holder)
  // Once another process holds the root's pid, the group id may be that process's.
  // When `excludeDetached` is enabled and `root` did not lead its own group (e.g. a recorded
  // non-root member), skip scanning `pgid === root.pid` so processes spawned after it detached
  // are never swept up.
  if (
    platform !== 'win32' &&
    (rootRuns || holder === undefined) &&
    (!excludeDetached || rootPgid === root.pid)
  ) {
    for (const row of rows) if (row.pgid === root.pid && ran(row)) add(row)
  }
  if (platform === 'win32' && !rootRuns) {
    for (const child of children.get(root.pid) ?? []) {
      if (ran(child) && !(holder && child.startedAt >= holder.startedAt)) add(child)
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i]!
    for (const child of children.get(parent.pid) ?? []) {
      if (child.startedAt < parent.startedAt - START_SLACK_MS) continue
      if (excludeDetached && isDetachedFromGroup(child, rootPgid)) continue
      add(child)
    }
  }
  return [...members.values()]
}

/**
 * The processes started under `pid`, by parent links alone, for a child that shares its parent's
 * process group. A process that started before its listed parent took a reused pid, so it is not
 * followed.
 */
export function descendantsOf(rows: ProcessRow[], pid: number): ProcessRow[] {
  const root = rows.find((row) => row.pid === pid)
  if (!root) return []
  const found = new Set<ProcessRow>()
  const queue = [root]
  for (let parent = queue.shift(); parent; parent = queue.shift()) {
    for (const row of rows) {
      if (row.ppid !== parent.pid || row === root || found.has(row)) continue
      if (row.startedAt < parent.startedAt - START_SLACK_MS) continue
      found.add(row)
      queue.push(row)
    }
  }
  return [...found]
}

/**
 * Where to send a signal on macOS and Linux: each group a root or a member leads, which reaches
 * processes started after the listing too, and a member of a group outside the trees alone.
 * Negative targets are groups.
 */
export function signalTargets(members: ProcessRow[], leaders: ReadonlySet<number>): number[] {
  const targets = new Set<number>()
  for (const row of members) {
    targets.add(row.pgid > 1 && leaders.has(row.pgid) ? -row.pgid : row.pid)
  }
  return [...targets]
}

export interface StopFailure {
  target: number
  error: string
}

export interface Terminated {
  /** Everything in the trees, once each. */
  members: ProcessRow[]
  /** The roots and the members: the groups they lead are the trees'. */
  leaders: ReadonlySet<number>
  failures: StopFailure[]
}

function signalAll(
  control: ProcessControl,
  targets: number[],
  signal: NodeJS.Signals,
  failures: StopFailure[],
): void {
  for (const target of targets) {
    try {
      control.kill(target, signal)
    } catch (error) {
      // ESRCH: already gone, which is the outcome wanted.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        failures.push({ target, error: (error as Error).message })
      }
    }
  }
}

/**
 * Asks the trees of `roots` to stop: `SIGTERM` on macOS and Linux, and on Windows, which has no
 * signals, `taskkill /T /F`, which ends them at once.
 */
export async function terminateTrees(
  control: ProcessControl,
  roots: TreeRoot[],
  tools?: ToolOptions,
  options?: TreeOptions,
): Promise<Terminated> {
  const rows = await control.list(tools)
  const excludeDetached = options?.excludeDetached === true && control.platform !== 'win32'
  const members = new Map<number, ProcessRow>()
  const leaders = new Set<number>()
  for (const root of roots) {
    for (const row of treeOf(rows, root, control.platform, options)) members.set(row.pid, row)
    if (!excludeDetached || root.pgid === undefined || root.pgid === root.pid) {
      leaders.add(root.pid)
    }
  }
  for (const pid of members.keys()) leaders.add(pid)
  const terminated: Terminated = { members: [...members.values()], leaders, failures: [] }
  if (members.size === 0) return terminated
  if (control.platform === 'win32') await control.taskkill([...members.keys()], tools)
  else
    signalAll(control, signalTargets(terminated.members, leaders), 'SIGTERM', terminated.failures)
  return terminated
}

function alive(control: ProcessControl, pid: number): boolean {
  try {
    control.kill(pid, 0)
    return true
  } catch {
    // ESRCH: gone. EPERM: the pid now belongs to a process of someone else, so not to the tree.
    return false
  }
}

/** `SIGKILL` to the members of terminated trees that are still there; Windows has none left. */
export function killSurvivors(control: ProcessControl, terminated: Terminated): StopFailure[] {
  const failures: StopFailure[] = []
  if (control.platform === 'win32') return failures
  const survivors = terminated.members.filter((row) => alive(control, row.pid))
  signalAll(control, signalTargets(survivors, terminated.leaders), 'SIGKILL', failures)
  return failures
}

/** Stops the trees of `roots`: `SIGTERM`, then `SIGKILL` to what is left after `graceMs`. */
export async function stopTrees(
  control: ProcessControl,
  roots: TreeRoot[],
  graceMs: number,
  options?: TreeOptions,
): Promise<Terminated> {
  const terminated = await terminateTrees(control, roots, undefined, options)
  if (control.platform === 'win32' || terminated.members.length === 0) return terminated
  await control.delay(graceMs)
  terminated.failures.push(...killSurvivors(control, terminated))
  return terminated
}

const COMMAND_START_EARLIER_SLACK_MS = 15_000
const COMMAND_DISAMBIGUATE_WINDOW_MS = 5_000
const STOP_COMMAND_POLL_MS = 100
const MAX_SHELL_UNWRAP_DEPTH = 3

const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/
const REDIRECT_ONLY_TOKEN = /^(?:\d*>&\d+|\d*<&-|\d*>&-)$/
const REDIRECT_WITH_TARGET_OP = /^(?:\d*>>?|\d*<<?|&>>?)$/
const REDIRECT_ATTACHED_TOKEN = /^(?:\d*>>?|\d*<|&>>?)\S+$/
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:\\/
const WINDOWS_EXEC_EXT = /\.(?:exe|cmd|bat|com)$/i
const SCRIPT_EXT = /\.(?:cjs|mjs|js|ts|py|sh|rb|pl|php|cmd|bat|ps1)$/i
const PYTHON_EXEC_NAME = /^python(?:(\d+)(?:\.\d+)*)?w?$/
const VERSIONED_RUNTIME_FAMILIES: readonly { family: string; pattern: RegExp }[] = [
  { family: 'ruby', pattern: /^ruby(?:\d+(?:\.\d+)*)?$/ },
  { family: 'perl', pattern: /^perl(?:\d+(?:\.\d+)*)?$/ },
  { family: 'php', pattern: /^php(?:\d+(?:\.\d+)*)?$/ },
]
/** 通过壳包装脚本直接 `exec` 展开为 `java ... <MainClass> "$@"` 的 JVM 构建工具映射表。 */
const JVM_LAUNCHER_CLASSES: Readonly<Record<string, readonly string[]>> = {
  mvn: [
    'org.codehaus.plexus.classworlds.launcher.Launcher',
    'org.apache.maven.wrapper.MavenWrapperMain',
  ],
  mvnw: [
    'org.codehaus.plexus.classworlds.launcher.Launcher',
    'org.apache.maven.wrapper.MavenWrapperMain',
  ],
  mvndebug: [
    'org.codehaus.plexus.classworlds.launcher.Launcher',
    'org.apache.maven.wrapper.MavenWrapperMain',
  ],
  gradle: ['org.gradle.launcher.GradleMain', 'org.gradle.wrapper.GradleWrapperMain'],
  gradlew: ['org.gradle.launcher.GradleMain', 'org.gradle.wrapper.GradleWrapperMain'],
}
const POSIX_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish'])
const KNOWN_SCRIPT_RUNTIMES = new Set([
  'node',
  'nodejs',
  'python',
  'bun',
  'deno',
  'ruby',
  'perl',
  'php',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
])
const PREP_STEP_COMMANDS = new Set([
  'cd',
  'pushd',
  'export',
  'set',
  'unset',
  'umask',
  'source',
  '.',
  'true',
  ':',
])

interface ShellToken {
  text: string
  quoted: boolean
}

interface ParsedInvocation {
  /** 原始或规范化后的可执行文件 token（保留路径用于精确比对与含空格路径判定）。 */
  bin: string
  /** 去除引号与壳重定向后的参数数组。 */
  args: string[]
  /** 扁平化后的参数文本（与 `ps` 空格拼接后的参数段保持一致语义）。 */
  flatArgs: string
  /** 剥离前缀与重定向后的主体命令行（用于含空格裸路径兜底匹配）。 */
  normalizedLine: string
  /** 剥离掉外层壳与前导准备语句后记录的显式 `cd` 目录（用于跨候选冲突排斥）。 */
  cdTarget: string | null
  /** 剥离前导环境赋值 / `env` / `export` 收集到的显式环境变量（用于跨候选冲突排斥）。 */
  envVars: ReadonlyMap<string, string>
}

interface CommandView {
  /** 原始压缩空白后的完整命令文本。 */
  rawFull: string
  /** 剥离外层 shell `-c` / `/c` 包装后的内层完整文本（用于 Tier 1 精确壳匹配）。 */
  unwrappedFull: string
  /** 剥离前导准备步骤、壳包装与环境前缀后的主体命令（用于 Tier 2 结构化匹配）。 */
  primary: ParsedInvocation | null
  /** 剥离 `uv run` / `npx` / `pnpm exec` 等常见启动器后的内层命令（用于 Tier 3 降级匹配）。 */
  unwrappedRunner: ParsedInvocation | null
  /** 提取到的显式 `cd` 目录。 */
  cdTarget: string | null
  /** 提取到的显式环境变量赋值。 */
  envVars: ReadonlyMap<string, string>
}

/** 归一化命令行空白，便于跨平台比对命令文本。 */
function normalizeCommandLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 若整段文本恰好被一对完整的单引号或双引号包裹，则剥除最外层引号。 */
function stripOuterQuotePair(text: string, windowsStyle: boolean): string {
  const trimmed = text.trim()
  if (trimmed.length < 2) return trimmed
  const quote = trimmed[0]
  if (quote !== "'" && quote !== '"') return trimmed
  if (trimmed[trimmed.length - 1] !== quote) return trimmed
  for (let i = 1; i < trimmed.length - 1; i++) {
    const ch = trimmed[i]!
    if (quote === '"' && ch === '\\' && i + 1 < trimmed.length - 1) {
      const next = trimmed[i + 1]!
      if (next === '"' || (!windowsStyle && next === '\\')) {
        i++
        continue
      }
    }
    if (ch === quote) return trimmed
  }
  return trimmed.slice(1, -1)
}

/**
 * 将命令行拆分为保留引号标记的 token 列表，兼容 POSIX 与 Windows 路径（不破坏反斜杠）。
 */
function tokenizeCommand(text: string, windowsStyle: boolean): ShellToken[] {
  const tokens: ShellToken[] = []
  let current = ''
  let hasToken = false
  let quoted = false
  let quote: "'" | '"' | null = null

  const flush = (): void => {
    if (!hasToken) return
    tokens.push({ text: current, quoted })
    current = ''
    hasToken = false
    quoted = false
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        const next = text[i + 1]!
        if (next === '"' || (!windowsStyle && (next === '\\' || next === '$' || next === '`'))) {
          current += next
          i++
        } else {
          current += ch
        }
      } else {
        current += ch
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      quoted = true
      continue
    }

    if (/\s/.test(ch)) {
      flush()
      continue
    }

    if (ch === '\\' && !windowsStyle && !WINDOWS_DRIVE_PATH.test(current) && i + 1 < text.length) {
      current += text[i + 1]!
      hasToken = true
      i++
      continue
    }

    current += ch
    hasToken = true
  }

  flush()
  return tokens
}

/** 归一化可执行文件名称：取路径最后一段、去登录壳前导 `-`、去 Windows 扩展名并转小写。 */
function normalizeExecutableName(raw: string): string {
  const normalizedSep = raw.replace(/\\/g, '/')
  const trimmedTrailing = normalizedSep.replace(/\/+$/, '')
  const slash = trimmedTrailing.lastIndexOf('/')
  let base = slash >= 0 ? trimmedTrailing.slice(slash + 1) : trimmedTrailing
  if (base.startsWith('-') && base.length > 1) base = base.slice(1)
  return base.toLowerCase().replace(WINDOWS_EXEC_EXT, '')
}

/** 提取脚本名称（去目录、转小写、去常见脚本扩展名），用于 `node .../pnpm.cjs` 等展开比对。 */
function normalizeScriptBaseName(raw: string): string {
  const normalizedSep = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  const slash = normalizedSep.lastIndexOf('/')
  const base = (slash >= 0 ? normalizedSep.slice(slash + 1) : normalizedSep).toLowerCase()
  return base.replace(SCRIPT_EXT, '')
}

/** 规范化相对/绝对路径用于后缀一致性校验（统一分隔符、去除前导 `./` 与尾部 `/`）。 */
function normalizePathSegments(raw: string): string[] {
  return raw
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.')
    .map((seg) => seg.toLowerCase())
}

/** 规范化 `cd` 目标路径，用于比对不同候选进程是否显式切换到了互相冲突的目录。 */
function normalizeCdTarget(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return cleaned || '/'
}

/** 识别常见解释器家族（及 Python 主版本号），避免不同解释器或冲突主版本跨族误匹配。 */
function executableIdentity(normName: string): { family: string; major: string | null } {
  const pyMatch = PYTHON_EXEC_NAME.exec(normName)
  if (pyMatch) return { family: 'python', major: pyMatch[1] ?? null }
  if (normName === 'node' || normName === 'nodejs') return { family: 'node', major: null }
  if (normName === 'powershell' || normName === 'pwsh') return { family: 'pwsh', major: null }
  if (normName === 'sh' || normName === 'dash' || normName === 'ash') {
    return { family: 'posix-sh', major: null }
  }
  for (const entry of VERSIONED_RUNTIME_FAMILIES) {
    if (entry.pattern.test(normName)) return { family: entry.family, major: null }
  }
  return { family: normName, major: null }
}

/** 判断两个可执行文件 token 是否指向同一程序或等价解释器展开（如 `python3` ↔ `.../Python`）。 */
function executableMatches(expectedBin: string, actualBin: string, allowAlias = true): boolean {
  const exp = normalizeExecutableName(expectedBin)
  const act = normalizeExecutableName(actualBin)
  if (!exp || !act) return false
  if (exp === act) return true
  if (!allowAlias) return false
  const expId = executableIdentity(exp)
  const actId = executableIdentity(act)
  if (expId.family !== actId.family) return false
  // 若两边均显式指定主版本号且冲突（如 python2 vs python3），拒绝匹配。
  if (expId.major !== null && actId.major !== null && expId.major !== actId.major) return false
  return true
}

/** 判断两个脚本路径是否一致（用于 `./scripts/serve.py` vs `/repo/scripts/serve.py` 或 `pnpm` vs `.../pnpm.cjs`）。 */
function scriptMatchesCommand(expectedCmd: string, actualScript: string): boolean {
  const expBase = normalizeScriptBaseName(expectedCmd)
  const actBase = normalizeScriptBaseName(actualScript)
  if (!expBase || !actBase || expBase !== actBase) return false
  const expSegs = normalizePathSegments(expectedCmd)
  if (expSegs.length <= 1) return true
  // 若原命令显式带了目录段（如 `./scripts/serve.py`），要求展开路径末尾目录段完全一致，防止不同目录同名脚本误杀。
  const actSegs = normalizePathSegments(actualScript)
  if (actSegs.length < expSegs.length) return false
  const offset = actSegs.length - expSegs.length
  for (let i = 0; i < expSegs.length - 1; i++) {
    if (actSegs[offset + i] !== expSegs[i]) return false
  }
  return true
}

/** 判断可执行文件是否为常见脚本运行时解释器（可作为 shebang / CLI 展开的首位运行器）。 */
function isKnownScriptRuntime(rawBin: string): boolean {
  const norm = normalizeExecutableName(rawBin)
  if (!norm) return false
  if (KNOWN_SCRIPT_RUNTIMES.has(norm)) return true
  const id = executableIdentity(norm)
  return KNOWN_SCRIPT_RUNTIMES.has(id.family)
}

/**
 * 识别并剥离一层 shell 包装（`/bin/zsh -c ...`、`sh -lc ...`、`cmd.exe /d /s /c ...`、`pwsh -Command ...`），
 * 返回剥离后的内层命令文本；若不是 shell 包装则返回 `null`。
 */
function unwrapShellWrapper(text: string, windowsStyle: boolean): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const tokens = tokenizeCommand(trimmed, windowsStyle)
  if (tokens.length < 3) return null

  const binNorm = normalizeExecutableName(tokens[0]!.text)

  // 1. POSIX shell: sh/bash/zsh/dash/ash/ksh/fish -c / -lc / -ic ... <script>
  if (POSIX_SHELL_NAMES.has(binNorm)) {
    let idx = 1
    while (idx < tokens.length) {
      const tok = tokens[idx]!.text
      if (tok === '--') return null
      if (tok === '-o' || tok === '+o') {
        idx += 2
        continue
      }
      if (/^-[A-Za-z]+$/.test(tok)) {
        if (tok.includes('c')) {
          const rest = sliceAfterTokenIndex(trimmed, idx, windowsStyle)
          return rest ? stripOuterQuotePair(rest, windowsStyle) : null
        }
        idx++
        continue
      }
      if (tok.startsWith('--')) {
        idx++
        continue
      }
      return null
    }
    return null
  }

  // 2. Windows cmd.exe: cmd /d /s /c <command>
  if (binNorm === 'cmd') {
    let idx = 1
    while (idx < tokens.length) {
      const lower = tokens[idx]!.text.toLowerCase()
      if (lower === '/c' || lower === '/k') {
        const rest = sliceAfterTokenIndex(trimmed, idx, true)
        return rest ? stripOuterQuotePair(rest, true) : null
      }
      if (lower.startsWith('/')) {
        idx++
        continue
      }
      return null
    }
    return null
  }

  // 3. PowerShell / pwsh: powershell -NoProfile -Command <script>
  if (binNorm === 'powershell' || binNorm === 'pwsh') {
    let idx = 1
    while (idx < tokens.length) {
      const lower = tokens[idx]!.text.toLowerCase()
      if (lower === '-command' || lower === '-c') {
        const rest = sliceAfterTokenIndex(trimmed, idx, true)
        return rest ? stripOuterQuotePair(rest, true) : null
      }
      if (lower === '-executionpolicy' || lower === '-ep') {
        idx += 2
        continue
      }
      if (lower.startsWith('-')) {
        idx++
        continue
      }
      return null
    }
    return null
  }

  return null
}

/** 从原始命令字符串中截取第 `tokenIndex` 个 token 之后的完整剩余文本（保留内部结构与引号）。 */
function sliceAfterTokenIndex(text: string, tokenIndex: number, windowsStyle: boolean): string {
  let count = -1
  let inToken = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        const next = text[i + 1]!
        if (next === '"' || (!windowsStyle && (next === '\\' || next === '$' || next === '`'))) {
          i++
        }
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      if (!inToken) {
        inToken = true
        count++
      }
      quote = ch
      continue
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        inToken = false
        if (count === tokenIndex) return text.slice(i).trim()
      }
      continue
    }

    if (!inToken) {
      inToken = true
      count++
    }
    if (ch === '\\' && !windowsStyle && i + 1 < text.length) {
      i++
    }
  }
  return ''
}

/**
 * 将 shell 脚本在引号外的顶层分隔符（`&&`、`;`、`\n`）处拆分成步骤列表；
 * 若遇到管道 `|` 或逻辑或 `||` 则停止拆分后续并原样保留，避免破坏管道/复合表达式语义。
 */
function splitShellSteps(script: string, windowsStyle: boolean): string[] {
  const steps: string[] = []
  let start = 0
  let quote: "'" | '"' | null = null
  let parenDepth = 0

  const pushSegment = (end: number): void => {
    const segment = script.slice(start, end).trim()
    if (segment && !segment.startsWith('#')) steps.push(segment)
  }

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < script.length) {
        const next = script[i + 1]!
        if (next === '"' || (!windowsStyle && (next === '\\' || next === '$' || next === '`'))) {
          i++
        }
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '\\' && !windowsStyle && i + 1 < script.length) {
      i++
      continue
    }
    if (ch === '(') {
      parenDepth++
      continue
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--
      continue
    }
    if (parenDepth > 0) continue

    // 遇到顶层管道或 `||` 时，将该剩余段保持整体，不再拆碎。
    if (ch === '|')
      return [...steps, script.slice(start).trim()].filter((s) => s && !s.startsWith('#'))

    if (ch === '\n' || ch === '\r' || ch === ';') {
      pushSegment(i)
      start = i + 1
      continue
    }
    if (ch === '&' && script[i + 1] === '&') {
      pushSegment(i)
      i++
      start = i + 1
      continue
    }
  }

  pushSegment(script.length)
  return steps
}

/** 从一条命令 token 列表中剥离前导环境变量赋值、`env`、`exec`、`nohup`、`command`、`time` 等包装前缀。 */
function stripCommandPrefixes(
  tokens: readonly ShellToken[],
  envVars: Map<string, string>,
): ShellToken[] {
  let idx = 0
  while (idx < tokens.length) {
    const current = tokens[idx]!
    if (!current.quoted) {
      const assign = ENV_ASSIGNMENT.exec(current.text)
      if (assign) {
        envVars.set(assign[1]!, assign[2]!)
        idx++
        continue
      }
    }

    const norm = normalizeExecutableName(current.text)
    if (norm === 'env') {
      idx++
      while (idx < tokens.length) {
        const tok = tokens[idx]!
        if (tok.text === '--') {
          idx++
          break
        }
        if (!tok.quoted) {
          const assign = ENV_ASSIGNMENT.exec(tok.text)
          if (assign) {
            envVars.set(assign[1]!, assign[2]!)
            idx++
            continue
          }
        }
        if (tok.text === '-u' || tok.text === '-C' || tok.text === '-P') {
          idx += 2
          continue
        }
        if (tok.text.startsWith('-')) {
          idx++
          continue
        }
        break
      }
      continue
    }

    if (norm === 'exec') {
      idx++
      while (idx < tokens.length) {
        const tok = tokens[idx]!.text
        if (tok === '--') {
          idx++
          break
        }
        if (tok === '-a') {
          idx += 2
          continue
        }
        if (tok === '-c' || tok === '-l') {
          idx++
          continue
        }
        break
      }
      continue
    }

    if (norm === 'nohup') {
      idx++
      continue
    }

    if (norm === 'command') {
      idx++
      while (idx < tokens.length) {
        const tok = tokens[idx]!.text
        if (tok === '--') {
          idx++
          break
        }
        if (tok === '-p' || tok === '-v' || tok === '-V') {
          idx++
          continue
        }
        break
      }
      continue
    }

    if (norm === 'time') {
      idx++
      while (idx < tokens.length && (tokens[idx]!.text === '-p' || tokens[idx]!.text === '--')) {
        const stop = tokens[idx]!.text === '--'
        idx++
        if (stop) break
      }
      continue
    }

    break
  }

  return tokens.slice(idx)
}

/** 剥离未加引号的 shell 重定向片段与末尾独立 `&`，保留所有引号内字面参数。 */
function stripUnquotedRedirections(tokens: readonly ShellToken[]): ShellToken[] {
  const out: ShellToken[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (!tok.quoted) {
      if (tok.text === '&' && i === tokens.length - 1) continue
      if (REDIRECT_ONLY_TOKEN.test(tok.text)) continue
      if (REDIRECT_WITH_TARGET_OP.test(tok.text)) {
        if (i + 1 < tokens.length) i++
        continue
      }
      if (REDIRECT_ATTACHED_TOKEN.test(tok.text)) continue
    }
    out.push(tok)
  }
  return out
}

/** 判断一条调用是否为透明的版本管理器包装器（如 `volta run` / `asdf exec` / `fnm exec` / `mise exec`）。 */
function isTransparentVersionManagerWrapper(invocation: ParsedInvocation): boolean {
  const binNorm = normalizeExecutableName(invocation.bin)
  const first = invocation.args[0]
  if (binNorm === 'volta' && first === 'run') return true
  if ((binNorm === 'asdf' || binNorm === 'fnm') && first === 'exec') return true
  if (binNorm === 'mise' && (first === 'exec' || first === 'x')) return true
  return false
}

/** 剥离常见一次性启动器与版本管理器包装（`volta run`、`asdf/fnm/mise exec`、`uv run`、`npx`、`pnpm exec`、`yarn exec`、`poetry run`、`pipenv run`、`bundle exec`）。 */
function unwrapRunnerInvocation(invocation: ParsedInvocation): ParsedInvocation | null {
  const binNorm = normalizeExecutableName(invocation.bin)
  const args = invocation.args
  let innerStart = -1

  if (binNorm === 'npx') {
    let i = 0
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '--') {
        i++
        break
      }
      if (arg === '-p' || arg === '--package' || arg === '-c' || arg === '--call') {
        i += 2
        continue
      }
      if (arg.startsWith('-')) {
        i++
        continue
      }
      break
    }
    innerStart = i
  } else if (binNorm === 'volta' && args[0] === 'run') {
    let i = 1
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '--') {
        i++
        break
      }
      if (
        arg === '--node' ||
        arg === '--npm' ||
        arg === '--pnpm' ||
        arg === '--yarn' ||
        arg === '--env'
      ) {
        i += 2
        continue
      }
      if (arg.startsWith('-')) {
        i++
        continue
      }
      break
    }
    innerStart = i
  } else if (binNorm === 'fnm' && args[0] === 'exec') {
    let i = 1
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '--') {
        i++
        break
      }
      if (arg === '--using') {
        i += 2
        continue
      }
      if (arg.startsWith('-')) {
        i++
        continue
      }
      break
    }
    innerStart = i
  } else if (binNorm === 'mise' && (args[0] === 'exec' || args[0] === 'x')) {
    const sep = args.indexOf('--', 1)
    if (sep >= 1) innerStart = sep + 1
  } else if (binNorm === 'asdf' && args[0] === 'exec') {
    let i = 1
    if (args[i] === '--') i++
    innerStart = i
  } else if (
    (binNorm === 'uv' || binNorm === 'poetry' || binNorm === 'pipenv') &&
    args[0] === 'run'
  ) {
    let i = 1
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '--') {
        i++
        break
      }
      if (
        binNorm === 'uv' &&
        (arg === '--python' ||
          arg === '-p' ||
          arg === '--with' ||
          arg === '--directory' ||
          arg === '--project' ||
          arg === '--env-file')
      ) {
        i += 2
        continue
      }
      if (arg.startsWith('-')) {
        i++
        continue
      }
      break
    }
    innerStart = i
  } else if (
    (binNorm === 'pnpm' || binNorm === 'yarn' || binNorm === 'bundle') &&
    args[0] === 'exec'
  ) {
    let i = 1
    if (args[i] === '--') i++
    innerStart = i
  }

  if (innerStart < 0 || innerStart >= args.length) return null
  const innerBin = args[innerStart]!
  const innerArgs = args.slice(innerStart + 1)
  const flatArgs = normalizeCommandLine(innerArgs.join(' '))
  return {
    bin: innerBin,
    args: innerArgs,
    flatArgs,
    normalizedLine: flatArgs ? `${innerBin} ${flatArgs}` : innerBin,
    cdTarget: invocation.cdTarget,
    envVars: invocation.envVars,
  }
}

/** 提取 `cd` / `pushd` 命令的目标目录，自动跳过 `-L`、`-P`、`--` 等选项开关。 */
function extractCdArgument(stepTokens: readonly ShellToken[]): string | null {
  for (let i = 1; i < stepTokens.length; i++) {
    const tok = stepTokens[i]!.text
    if (tok === '--') return stepTokens[i + 1]?.text ?? null
    if (tok === '-L' || tok === '-P' || tok === '-e' || tok === '-@') continue
    return tok
  }
  return null
}

/**
 * 解析命令行视图：
 * - 对任务原始输入（`isShellScript = true`）支持按顶层 `&&`/`;`/`\n` 剥离前导准备步骤（`cd`/`export`/`source` 等）与重定向；
 * - 对系统进程表命令行（`isShellScript = false`）仅在检测到外层 shell `-c`/`/c` 包装时解包脚本，
 *   避免误切 `Python -c import time; time.sleep(60)` 等非 shell 进程参数里的分号或重定向符号。
 */
function parseCommandView(
  raw: string,
  platform: Platform,
  isShellScript: boolean,
  depth = 0,
): CommandView {
  const windowsStyle = platform === 'win32' || WINDOWS_DRIVE_PATH.test(raw.trim())
  const rawFull = normalizeCommandLine(raw)
  const envVars = new Map<string, string>()
  let cdTarget: string | null = null

  let current = raw.trim()
  let scriptMode = isShellScript

  for (let i = depth; i < MAX_SHELL_UNWRAP_DEPTH; i++) {
    const unwrapped = unwrapShellWrapper(current, windowsStyle)
    if (unwrapped === null) break
    current = unwrapped
    scriptMode = true
  }
  const unwrappedFull = normalizeCommandLine(current)

  let bodySegment = current
  if (scriptMode) {
    const steps = splitShellSteps(current, windowsStyle)
    let firstBody = 0
    while (firstBody < steps.length) {
      const stepTokens = tokenizeCommand(steps[firstBody]!, windowsStyle)
      if (stepTokens.length === 0) {
        firstBody++
        continue
      }
      const firstNorm = normalizeExecutableName(stepTokens[0]!.text)
      if (!PREP_STEP_COMMANDS.has(firstNorm)) break
      if (firstNorm === 'cd' || firstNorm === 'pushd') {
        const dir = extractCdArgument(stepTokens)
        if (dir) cdTarget = normalizeCdTarget(dir)
      } else if (firstNorm === 'export') {
        for (let k = 1; k < stepTokens.length; k++) {
          const assign = ENV_ASSIGNMENT.exec(stepTokens[k]!.text)
          if (assign) envVars.set(assign[1]!, assign[2]!)
        }
      }
      firstBody++
    }
    const remaining = steps.slice(firstBody)
    if (remaining.length === 0) {
      return { rawFull, unwrappedFull, primary: null, unwrappedRunner: null, cdTarget, envVars }
    }
    // 若剩多步（如 `npm run build && python3 -m http.server 8765`），常驻后台服务通常为最后一步。
    bodySegment = remaining[remaining.length - 1]!
  }

  let bodyTokens = tokenizeCommand(bodySegment, windowsStyle)
  bodyTokens = stripCommandPrefixes(bodyTokens, envVars)

  // 剥离 `env`/`exec`/`nohup` 等前缀后，主体命令可能本身是 shell 包装（如 `env FOO=1 sh -c ...`），继续解包。
  if (depth < MAX_SHELL_UNWRAP_DEPTH && bodyTokens.length >= 3) {
    const nestedLine = bodyTokens.map((t) => t.text).join(' ')
    const nestedUnwrapped = unwrapShellWrapper(nestedLine, windowsStyle)
    if (nestedUnwrapped !== null) {
      const innerView = parseCommandView(nestedUnwrapped, platform, true, depth + 1)
      if (innerView.cdTarget && !cdTarget) cdTarget = innerView.cdTarget
      for (const [k, v] of innerView.envVars) {
        if (!envVars.has(k)) envVars.set(k, v)
      }
      return {
        rawFull,
        unwrappedFull,
        primary: innerView.primary ? { ...innerView.primary, cdTarget, envVars } : null,
        unwrappedRunner: innerView.unwrappedRunner
          ? { ...innerView.unwrappedRunner, cdTarget, envVars }
          : null,
        cdTarget,
        envVars,
      }
    }
  }

  if (scriptMode) {
    bodyTokens = stripUnquotedRedirections(bodyTokens)
  }
  if (bodyTokens.length === 0) {
    return { rawFull, unwrappedFull, primary: null, unwrappedRunner: null, cdTarget, envVars }
  }

  const bin = bodyTokens[0]!.text
  const args = bodyTokens.slice(1).map((t) => t.text)
  const flatArgs = normalizeCommandLine(args.join(' '))
  const primary: ParsedInvocation = {
    bin,
    args,
    flatArgs,
    normalizedLine: normalizeCommandLine(bodyTokens.map((t) => t.text).join(' ')),
    cdTarget,
    envVars,
  }
  const unwrappedRunner = unwrapRunnerInvocation(primary)
  return { rawFull, unwrappedFull, primary, unwrappedRunner, cdTarget, envVars }
}

/** 校验任务与候选进程之间不存在显式 `cd` 目录或同名环境变量赋值冲突，严防跨目录/跨端口误杀。 */
function hasContextConflict(target: CommandView, candidate: CommandView): boolean {
  if (
    target.cdTarget !== null &&
    candidate.cdTarget !== null &&
    target.cdTarget !== candidate.cdTarget
  ) {
    return true
  }
  for (const [key, value] of target.envVars) {
    const other = candidate.envVars.get(key)
    if (other !== undefined && other !== value) return true
  }
  return false
}

/**
 * 判断候选原始命令行是否以含空格的绝对可执行路径开头并后接完全一致的参数段。
 * 例如 `C:\Program Files\Python312\python.exe -m http.server 8765` 或
 * `/Library/Application Support/Node/node server.js`（`ps` 输出不给路径加引号）。
 * 几何约束：`lastSep > lastSpace` 确保合并段确为单条路径而非「可执行文件 + 普通参数」。
 */
function matchesSpacedExecutablePath(
  target: ParsedInvocation,
  candidateLine: string,
  allowAlias: boolean,
): boolean {
  const normalized = normalizeCommandLine(candidateLine)
  if (!normalized) return false
  let candidateBin: string
  if (target.flatArgs === '') {
    candidateBin = normalized
  } else {
    const suffix = ` ${target.flatArgs}`
    if (!normalized.endsWith(suffix)) return false
    candidateBin = normalized.slice(0, normalized.length - suffix.length)
  }
  if (!candidateBin.includes(' ')) return false
  const looksAbsolute = candidateBin.startsWith('/') || WINDOWS_DRIVE_PATH.test(candidateBin)
  if (!looksAbsolute) return false
  const lastSpace = candidateBin.lastIndexOf(' ')
  const lastSep = Math.max(candidateBin.lastIndexOf('/'), candidateBin.lastIndexOf('\\'))
  if (lastSep <= lastSpace) return false
  // 排除中间混入命令行选项（如 `/bin/foo -x /bar/python`）的伪路径拼接。
  if (/\s-/.test(candidateBin)) return false
  return executableMatches(target.bin, candidateBin, allowAlias)
}

/** 判断候选进程是否由 JVM（`java`/`javaw`，兼容含空格绝对路径）启动。 */
function isJavaInvocation(candidate: ParsedInvocation, classIdx: number): boolean {
  const norm = normalizeExecutableName(candidate.bin)
  if (norm === 'java' || norm === 'javaw') return true
  // 兼容未加引号且含空格的绝对路径（如 `C:\Program Files\Java\jdk-17\bin\java.exe -classpath ...`）。
  const looksAbsolute = candidate.bin.startsWith('/') || WINDOWS_DRIVE_PATH.test(candidate.bin)
  if (!looksAbsolute) return false
  const prefixTokens = [candidate.bin]
  for (let i = 0; i < classIdx; i++) {
    const tok = candidate.args[i]!
    if (tok.startsWith('-')) break
    prefixTokens.push(tok)
    const merged = prefixTokens.join(' ')
    const mergedNorm = normalizeExecutableName(merged)
    if (mergedNorm === 'java' || mergedNorm === 'javaw') return true
  }
  return false
}

/**
 * 匹配 `mvn`/`mvnw`/`gradle`/`gradlew` 等壳脚本 `exec` 展开后的 JVM 启动器进程：
 * 要求进程为 `java`/`javaw`、参数中出现对应官方主类（如 `org.codehaus.plexus.classworlds.launcher.Launcher`），
 * 且主类之后透传的参数序列与原始命令参数完全一致。
 */
function matchesJvmLauncher(target: ParsedInvocation, candidate: ParsedInvocation): boolean {
  const targetNorm = normalizeExecutableName(target.bin)
  const launcherClasses = JVM_LAUNCHER_CLASSES[targetNorm]
  if (!launcherClasses) return false
  const classIdx = candidate.args.findIndex((arg) => launcherClasses.includes(arg))
  if (classIdx < 0) return false
  if (!isJavaInvocation(candidate, classIdx)) return false
  const forwardedArgs = normalizeCommandLine(candidate.args.slice(classIdx + 1).join(' '))
  return forwardedArgs === target.flatArgs
}

/** 判断一条解析后的目标命令是否精确匹配候选进程（支持解释器路径展开、别名、JVM 启动器与 Runtime+Script 展开）。 */
function invocationMatches(
  target: ParsedInvocation,
  candidate: ParsedInvocation,
  allowAlias: boolean,
): boolean {
  // 1. 直接可执行文件匹配（含完整路径展开、大小写归一化、.exe 剥离、解释器家族别名）+ 完整参数一致。
  if (
    target.flatArgs === candidate.flatArgs &&
    executableMatches(target.bin, candidate.bin, allowAlias)
  ) {
    return true
  }

  // 2. Runtime + Script 展开（如 `pnpm dev --port 5173` ↔ `node /path/to/pnpm.cjs dev --port 5173`，
  //    或 `uvicorn app:app --port 8000` ↔ `.../Python /venv/bin/uvicorn app:app --port 8000`）。
  if (
    candidate.args.length >= 1 &&
    isKnownScriptRuntime(candidate.bin) &&
    scriptMatchesCommand(target.bin, candidate.args[0]!)
  ) {
    const candidateScriptArgs = normalizeCommandLine(candidate.args.slice(1).join(' '))
    if (candidateScriptArgs === target.flatArgs) return true
  }

  // 3. JVM 构建工具壳脚本 `exec` 展开（如 `mvn spring-boot:run` ↔ `java ... org.codehaus.plexus.classworlds.launcher.Launcher spring-boot:run`）。
  if (matchesJvmLauncher(target, candidate)) {
    return true
  }

  // 4. `ps` / CIM 无引号输出中含空格的绝对可执行路径兜底。
  if (matchesSpacedExecutablePath(target, candidate.normalizedLine, allowAlias)) {
    return true
  }

  return false
}

/** 去除候选集合中已被同一集合内祖先覆盖的后代进程，只保留顶层命令根。 */
function pruneMatchedDescendants(
  candidates: readonly ProcessRow[],
  byPid: ReadonlyMap<number, ProcessRow>,
): ProcessRow[] {
  const matchedPids = new Set(candidates.map((row) => row.pid))
  return candidates.filter((row) => {
    let cursor = row.ppid
    const seen = new Set<number>([row.pid])
    while (cursor > 1 && !seen.has(cursor)) {
      if (matchedPids.has(cursor)) return false
      seen.add(cursor)
      const parent = byPid.get(cursor)
      if (!parent) break
      cursor = parent.ppid
    }
    return true
  })
}

/**
 * 在指定智能体进程树内定向查找与某条后台命令对应的顶层子进程。
 * 分级策略（高优先级非空即截断，严防跨目录/跨参数兄弟进程误杀）：
 * - Tier 1：完整命令行（或剥离外层 shell `-c`/`/c` 后）与原命令全文完全一致；
 * - Tier 2：剥离前导 `cd`/`export`/`env`/`exec`/`nohup`/重定向后，按可执行文件路径展开、
 *   解释器别名（如 `python3` ↔ `.../Python`）与 Runtime+Script 展开比对完整参数序列；
 * - Tier 3：仅当前两层均无匹配时，剥离 `uv run` / `npx` / `pnpm exec` 等启动器前缀后匹配内层进程。
 * 严格排除智能体根进程自身与当前宿主进程，避免任何误杀风险。
 */
export function findCommandRoots(
  rows: ProcessRow[],
  root: TreeRoot,
  platform: Platform,
  command: string,
  startedAt: number,
): ProcessRow[] {
  const target = parseCommandView(command, platform, true)
  if (!target.rawFull) return []
  const tree = treeOf(rows, root, platform)
  const byPid = new Map(tree.map((row) => [row.pid, row]))
  const eligible = tree.filter((row) => {
    if (row.pid === root.pid || row.pid === process.pid) return false
    if (!row.command || !row.command.trim()) return false
    // 排除明显早于该后台任务启动前就已存在的长驻子进程（如语言服务器等）。
    if (
      startedAt > 0 &&
      row.startedAt > 0 &&
      row.startedAt < startedAt - COMMAND_START_EARLIER_SLACK_MS
    ) {
      return false
    }
    return true
  })
  if (eligible.length === 0) return []

  const parsedCandidates = eligible.map((row) => ({
    row,
    view: parseCommandView(row.command!, platform, false),
  }))

  // Tier 1：完整命令文本精确匹配（自身全文或剥离外层 shell 包装后的内层全文完全相等）。
  const tier1 = parsedCandidates
    .filter(
      ({ view }) =>
        view.rawFull === target.rawFull ||
        view.unwrappedFull === target.rawFull ||
        (target.unwrappedFull !== target.rawFull && view.unwrappedFull === target.unwrappedFull),
    )
    .map(({ row }) => row)

  let matched = tier1

  // Tier 2：结构化主体命令匹配（解释器路径展开 / 别名 / Runtime+Script / JVM 启动器 / 透明版本管理器包装 / 壳与前导环境剥离）。
  if (matched.length === 0 && target.primary) {
    matched = parsedCandidates
      .filter(({ view }) => {
        if (!view.primary || hasContextConflict(target, view)) return false
        if (invocationMatches(target.primary!, view.primary, true)) return true
        // 透明版本管理器 shim 包装（如直接执行 `npm run dev` 时由 Volta 启动为 `volta run npm run dev`）：
        // 在 Tier 2 即可直接命中顶层包装进程，便于连同其整个子树一并终止。
        if (
          view.unwrappedRunner &&
          isTransparentVersionManagerWrapper(view.primary) &&
          invocationMatches(target.primary!, view.unwrappedRunner, true)
        ) {
          return true
        }
        return false
      })
      .map(({ row }) => row)
  }

  // Tier 3：启动器包装降级匹配（如 `uv run` / `npx` / `volta run` 已 exec 替换或两边带不同包装参数）。
  if (matched.length === 0 && target.unwrappedRunner) {
    // 若内层命令没有任何参数，则禁用宽泛解释器别名，只允许精确可执行名匹配以防误杀。
    const allowAlias = target.unwrappedRunner.flatArgs !== ''
    matched = parsedCandidates
      .filter(({ view }) => {
        if (!view.primary || hasContextConflict(target, view)) return false
        if (invocationMatches(target.unwrappedRunner!, view.primary, allowAlias)) return true
        if (
          view.unwrappedRunner &&
          invocationMatches(target.unwrappedRunner!, view.unwrappedRunner, allowAlias)
        ) {
          return true
        }
        return false
      })
      .map(({ row }) => row)
  }

  const topLevel = pruneMatchedDescendants(matched, byPid)
  if (topLevel.length <= 1 || startedAt <= 0) return topLevel

  // 若存在多个同名候选，优先检查是否仅有唯一一个在任务启动时间窗附近创建。
  const nearStart = topLevel.filter(
    (row) =>
      row.startedAt > 0 && Math.abs(row.startedAt - startedAt) <= COMMAND_DISAMBIGUATE_WINDOW_MS,
  )
  return nearStart.length === 1 ? nearStart : topLevel
}

/**
 * 保守兜底绑定：当 `findCommandRoots` 因包装脚本 `exec` 改写 argv 而未命中时，
 * 仅在智能体根进程 `root.pid` 下恰好存在唯一一个位于 `[startedAt - START_SLACK_MS, startedAt + COMMAND_DISAMBIGUATE_WINDOW_MS]`
 * 时间窗内且尚未绑定给其他任务的直接子进程（`ppid === root.pid`）时返回该进程；
 * 存在 0 个或多个候选时一律返回 `null`，绝不误绑定或误杀无关进程。
 */
export function findUniqueDirectChild(
  rows: ProcessRow[],
  root: TreeRoot,
  platform: Platform,
  startedAt: number,
  excludedProcesses: readonly ProcessId[] = [],
): ProcessRow | null {
  if (startedAt <= 0) return null
  const tree = treeOf(rows, root, platform)
  const earliest = startedAt - START_SLACK_MS
  const latest = startedAt + COMMAND_DISAMBIGUATE_WINDOW_MS
  const candidates = tree.filter((row) => {
    if (row.pid === root.pid || row.pid === process.pid) return false
    if (row.ppid !== root.pid) return false
    if (row.startedAt <= 0 || row.startedAt < earliest || row.startedAt > latest) return false
    if (excludedProcesses.some((proc) => isProcess(row, proc))) return false
    return true
  })
  return candidates.length === 1 ? candidates[0]! : null
}

/**
 * 为单个后台命令子树计算安全信号目标：
 * 仅当某个进程组由子树内进程领衔且进程表中不存在任何子树外成员共享该进程组时，才允许按 `-pgid` 广播；
 * 否则一律只对精确正数 `pid` 发信号，严防与智能体主进程共享进程组时误杀整个智能体。
 */
export function safeSubtreeSignalTargets(
  subtree: readonly ProcessRow[],
  allRows: readonly ProcessRow[],
): number[] {
  const subtreePids = new Set(subtree.map((row) => row.pid))
  const safeGroups = new Set<number>()
  for (const row of subtree) {
    if (row.pgid <= 1 || row.pgid !== row.pid) continue
    const hasOutsider = allRows.some(
      (other) => other.pgid === row.pgid && !subtreePids.has(other.pid),
    )
    if (!hasOutsider) safeGroups.add(row.pgid)
  }
  const targets = new Set<number>()
  for (const row of subtree) {
    targets.add(safeGroups.has(row.pgid) ? -row.pgid : row.pid)
  }
  return [...targets]
}

export interface StopCommandOptions {
  /** 任务启动后已绑定并核验过的 OS 进程身份，优先精确匹配，并在缺席时确认进程已提前退出。 */
  boundProcess?: ProcessId | null
  /** macOS/Linux 上 SIGTERM 后的优雅等待上限（毫秒，默认 1000ms）。 */
  graceMs?: number
}

export type StopCommandResult =
  | { status: 'stopped'; pids: number[]; failures: StopFailure[] }
  | { status: 'exited'; pid: number }
  | { status: 'failed'; pids: number[]; failures: StopFailure[] }
  | { status: 'missing' }
  | { status: 'ambiguous'; pids: number[] }

/**
 * 在指定智能体进程树内安全定位并终止单条后台命令及其派生子进程。
 * 若提供了经核验的 `boundProcess`，优先按 `(pid, startedAt)` 精准匹配并在其已消失且无新实例时返回 `exited`；
 * macOS/Linux 先发送 SIGTERM 并短暂轮询退出，超时后仅对幸存目标补发 SIGKILL；Windows 使用 taskkill /T /F。
 */
export async function stopCommandInTree(
  control: ProcessControl,
  root: TreeRoot,
  command: string,
  startedAt: number,
  graceMsOrOptions: number | StopCommandOptions = 1_000,
): Promise<StopCommandResult> {
  if (!control.listWithCommand) return { status: 'missing' }
  const graceMs =
    typeof graceMsOrOptions === 'number' ? graceMsOrOptions : (graceMsOrOptions.graceMs ?? 1_000)
  const boundProcess =
    typeof graceMsOrOptions === 'number' ? null : (graceMsOrOptions.boundProcess ?? null)

  const rows = await control.listWithCommand()
  let targetRoot: ProcessRow

  if (boundProcess) {
    const verified = rows.find(
      (row) =>
        row.pid > 1 &&
        row.pid !== root.pid &&
        row.pid !== process.pid &&
        isProcess(row, boundProcess),
    )
    if (verified) {
      targetRoot = verified
    } else {
      // 曾绑定的进程已不存在（或 PID 已被更晚的新进程复用）；兜底检查树内是否拉起了同名新实例。
      const fallbackRoots = findCommandRoots(rows, root, control.platform, command, startedAt)
      if (fallbackRoots.length === 0) return { status: 'exited', pid: boundProcess.pid }
      if (fallbackRoots.length > 1) {
        return { status: 'ambiguous', pids: fallbackRoots.map((row) => row.pid) }
      }
      targetRoot = fallbackRoots[0]!
    }
  } else {
    const roots = findCommandRoots(rows, root, control.platform, command, startedAt)
    if (roots.length === 0) return { status: 'missing' }
    if (roots.length > 1) return { status: 'ambiguous', pids: roots.map((row) => row.pid) }
    targetRoot = roots[0]!
  }

  const subtree = [targetRoot, ...descendantsOf(rows, targetRoot.pid)].filter(
    (row) => row.pid > 1 && row.pid !== root.pid && row.pid !== process.pid,
  )
  const pids = subtree.map((row) => row.pid)
  if (pids.length === 0) return { status: 'missing' }

  if (control.platform === 'win32') {
    await control.taskkill(pids)
    return { status: 'stopped', pids, failures: [] }
  }

  const failures: StopFailure[] = []
  signalAll(control, safeSubtreeSignalTargets(subtree, rows), 'SIGTERM', failures)

  // 短步长轮询，进程优雅退出时立即返回，避免无谓阻塞用户交互。
  let remaining = Math.max(0, graceMs)
  while (remaining > 0) {
    const survivors = subtree.filter((row) => alive(control, row.pid))
    if (survivors.length === 0) return { status: 'stopped', pids, failures }
    const wait = Math.min(STOP_COMMAND_POLL_MS, remaining)
    await control.delay(wait)
    remaining -= wait
  }

  const survivors = subtree.filter((row) => alive(control, row.pid))
  if (survivors.length > 0) {
    signalAll(control, safeSubtreeSignalTargets(survivors, rows), 'SIGKILL', failures)
  }
  const remainingAfterKill = subtree.filter((row) => alive(control, row.pid))
  if (failures.length > 0 && remainingAfterKill.length > 0) {
    return { status: 'failed', pids, failures }
  }
  return { status: 'stopped', pids, failures }
}
