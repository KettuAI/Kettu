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

/**
 * The processes in the tree of `root`, the root included while it runs. On macOS and Linux that
 * is its process group, whose members keep it after the root exits, and everything descended
 * from the group. On Windows, which reparents nothing, it is everything descended from the root,
 * whose children keep its pid as their parent after it exits. Start times tell a reused pid
 * apart: a child never starts before its parent, and after the root exits only what started
 * while it ran (`seenAt`) is followed.
 */
export function treeOf(rows: ProcessRow[], root: TreeRoot, platform: Platform): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>()
  for (const row of rows) {
    const list = children.get(row.ppid)
    if (list) list.push(row)
    else children.set(row.ppid, [row])
  }
  const holder = rows.find((row) => row.pid === root.pid)
  const rootRuns = holder !== undefined && isProcess(holder, root)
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
  if (platform !== 'win32' && (rootRuns || holder === undefined)) {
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
      if (child.startedAt >= parent.startedAt - START_SLACK_MS) add(child)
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
): Promise<Terminated> {
  const rows = await control.list(tools)
  const members = new Map<number, ProcessRow>()
  for (const root of roots) {
    for (const row of treeOf(rows, root, control.platform)) members.set(row.pid, row)
  }
  const leaders = new Set([...roots.map((root) => root.pid), ...members.keys()])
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
): Promise<Terminated> {
  const terminated = await terminateTrees(control, roots)
  if (control.platform === 'win32' || terminated.members.length === 0) return terminated
  await control.delay(graceMs)
  terminated.failures.push(...killSurvivors(control, terminated))
  return terminated
}

const MIN_FALLBACK_NEEDLE_LENGTH = 6
const COMMAND_START_EARLIER_SLACK_MS = 15_000
const COMMAND_DISAMBIGUATE_WINDOW_MS = 5_000
const STOP_COMMAND_POLL_MS = 100

/** 归一化命令行空白，便于跨 shell 包装层进行子串匹配。 */
function normalizeCommandLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 提取去除前导 `cd ... &&` 后的主体命令，或首条有效命令行作为降级匹配锚点。 */
function fallbackNeedles(command: string): string[] {
  const needles: string[] = []
  const strippedCd = normalizeCommandLine(command.replace(/^\s*cd\s+[^;&\n]+?&&\s*/i, ''))
  if (strippedCd.length >= MIN_FALLBACK_NEEDLE_LENGTH) needles.push(strippedCd)
  const firstLine = command
    .split(/\r?\n/)
    .map((line) => normalizeCommandLine(line))
    .find((line) => line.length >= MIN_FALLBACK_NEEDLE_LENGTH && !line.startsWith('#'))
  if (firstLine && !needles.includes(firstLine)) needles.push(firstLine)
  return needles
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
 * 严格排除智能体根进程自身与当前宿主进程，避免任何误杀风险。
 */
export function findCommandRoots(
  rows: ProcessRow[],
  root: TreeRoot,
  platform: Platform,
  command: string,
  startedAt: number,
): ProcessRow[] {
  const full = normalizeCommandLine(command)
  if (!full) return []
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

  const exactMatches = eligible.filter((row) => normalizeCommandLine(row.command!).includes(full))
  let matched = exactMatches
  if (matched.length === 0) {
    const needles = fallbackNeedles(command)
    if (needles.length > 0) {
      matched = eligible.filter((row) => {
        const normalized = normalizeCommandLine(row.command!)
        return needles.some((needle) => normalized.includes(needle))
      })
    }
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

export type StopCommandResult =
  | { status: 'stopped'; pids: number[]; failures: StopFailure[] }
  | { status: 'missing' }
  | { status: 'ambiguous'; pids: number[] }

/**
 * 在指定智能体进程树内安全定位并终止单条后台命令及其派生子进程。
 * macOS/Linux 先发送 SIGTERM 并短暂轮询退出，超时后仅对幸存目标补发 SIGKILL；Windows 使用 taskkill /T /F。
 */
export async function stopCommandInTree(
  control: ProcessControl,
  root: TreeRoot,
  command: string,
  startedAt: number,
  graceMs = 1_000,
): Promise<StopCommandResult> {
  if (!control.listWithCommand) return { status: 'missing' }
  const rows = await control.listWithCommand()
  const roots = findCommandRoots(rows, root, control.platform, command, startedAt)
  if (roots.length === 0) return { status: 'missing' }
  if (roots.length > 1) return { status: 'ambiguous', pids: roots.map((row) => row.pid) }

  const targetRoot = roots[0]!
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
  return { status: 'stopped', pids, failures }
}
