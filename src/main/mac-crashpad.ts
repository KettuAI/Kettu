// Cleans up orphaned macOS `chrome_crashpad_handler` processes left behind after Squirrel.Mac
// auto-updates. Free of Electron so it can be tested purely against synthetic process lists.

import { execFile } from 'node:child_process'
import { realpath as fsRealpath } from 'node:fs/promises'
import { posix as pathPosix } from 'node:path'
import { promisify } from 'node:util'
import { compareReleaseVersions, parseReleaseVersion } from '@shared/updates'
import type { Logger } from './log'

const execFileAsync = promisify(execFile)

const PS_TIMEOUT_MS = 2_000
const PS_MAX_BUFFER = 8 * 1024 * 1024
const PS_ENV = { LC_ALL: 'C', TZ: 'UTC' } as const
const CRASHPAD_BINARY = 'chrome_crashpad_handler'
const CRASHPAD_MONITOR_FLAG = '--monitor-self-annotation=ptype=crashpad-handler'

const LSTART_PATTERN =
  '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}\\s+\\d{4}'
const PS_ROW_RE = new RegExp(
  `^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\S+)\\s+(${LSTART_PATTERN})\\s+(.*)$`,
)
const LSTART_EXACT_RE = new RegExp(`^${LSTART_PATTERN}$`)
const VERSION_FLAG_RE = /(?:^| )--annotation=_version=([^\s]+)(?= --|$)/g

export interface MacProcessRow {
  pid: number
  ppid: number
  uid: number
  state: string
  lstart: string
  args: string
  /** Kernel-recorded executable path from `ps -ww -o comm= -p <pid>`, checked before killing. */
  comm?: string
}

export interface MacCrashpadCleanupOptions {
  isPackaged?: boolean
  platform?: NodeJS.Platform
  execPath?: string
  crashDumpsDir?: string
  productName?: string
  currentVersion?: string
  currentPid?: number
  uid?: number
  log: Pick<Logger, 'info' | 'warn'>
  listProcesses?: () => Promise<readonly MacProcessRow[]>
  inspectProcess?: (pid: number) => Promise<MacProcessRow | null>
  realpath?: (path: string) => Promise<string>
  kill?: (pid: number) => void
}

/** Parses `LC_ALL=C TZ=UTC /bin/ps -ww -axo pid=,ppid=,uid=,state=,lstart=,args=` output. */
export function parseDarwinPsOutput(raw: string): MacProcessRow[] {
  const rows: MacProcessRow[] = []
  for (const line of raw.split('\n')) {
    const match = PS_ROW_RE.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const uid = Number(match[3])
    const state = match[4]!
    const lstart = match[5]!
    const args = match[6]!.trim()
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) continue
    if (!Number.isSafeInteger(uid) || uid < 0 || !args) continue
    rows.push({ pid, ppid, uid, state, lstart, args })
  }
  return rows
}

function parseDarwinStartMs(lstart: string): number | null {
  if (!LSTART_EXACT_RE.test(lstart)) return null
  const ms = Date.parse(`${lstart} UTC`)
  return Number.isFinite(ms) ? ms : null
}

function normalizePath(path: string): string {
  const resolved = pathPosix.resolve(path)
  return resolved.length > 1 && resolved.endsWith('/') ? resolved.slice(0, -1) : resolved
}

async function expandPaths(
  paths: readonly string[],
  realpathFn: (path: string) => Promise<string>,
): Promise<string[]> {
  const out = new Set<string>()
  for (const candidate of paths) {
    if (!candidate.startsWith('/')) continue
    const normalized = normalizePath(candidate)
    if (normalized === '/') continue
    out.add(normalized)
    try {
      const real = normalizePath(await realpathFn(normalized))
      if (real !== '/') out.add(real)
    } catch {
      // Missing or replaced path on disk; keep the normalized path only.
    }
  }
  return [...out].sort((a, b) => b.length - a.length)
}

function isZombie(state: string): boolean {
  return state.startsWith('Z')
}

function hasExactFlag(flags: string, token: string): boolean {
  let start = 0
  while (start <= flags.length) {
    const index = flags.indexOf(token, start)
    if (index < 0) return false
    const beforeOk = index === 0 || flags[index - 1] === ' '
    const end = index + token.length
    const afterOk = end === flags.length || flags.startsWith(' --', end)
    if (beforeOk && afterOk) return true
    start = index + 1
  }
  return false
}

function extractUniqueVersion(flags: string): string | null {
  const matches = [...flags.matchAll(VERSION_FLAG_RE)]
  if (matches.length !== 1) return null
  return matches[0]![1] ?? null
}

interface MatchedHandler {
  pid: number
  lstart: string
  version: string
}

interface MatchContext {
  currentPid: number
  currentUid: number
  currentVersion: string
  currentStartMs: number
  productName: string
  handlerPaths: readonly string[]
  handlerPathSet: ReadonlySet<string>
  databasePaths: readonly string[]
}

function matchCandidate(
  row: MacProcessRow,
  ctx: MatchContext,
  requireComm: boolean,
): MatchedHandler | null {
  if (row.uid !== ctx.currentUid) return null
  if (row.pid === ctx.currentPid || row.ppid === ctx.currentPid) return null
  if (isZombie(row.state)) return null

  const startMs = parseDarwinStartMs(row.lstart)
  if (startMs === null || !(startMs < ctx.currentStartMs)) return null

  if (requireComm) {
    if (!row.comm || !row.comm.startsWith('/')) return null
    if (!ctx.handlerPathSet.has(normalizePath(row.comm))) return null
  } else if (row.comm !== undefined) {
    if (!row.comm.startsWith('/') || !ctx.handlerPathSet.has(normalizePath(row.comm))) return null
  }

  const matchedExe = ctx.handlerPaths.find((exe) => row.args.startsWith(`${exe} --`))
  if (!matchedExe) return null

  const flags = row.args.slice(matchedExe.length + 1)
  if (!hasExactFlag(flags, CRASHPAD_MONITOR_FLAG)) return null
  if (!hasExactFlag(flags, `--annotation=_productName=${ctx.productName}`)) return null
  if (!ctx.databasePaths.some((dir) => hasExactFlag(flags, `--database=${dir}`))) return null

  const version = extractUniqueVersion(flags)
  if (!version || !parseReleaseVersion(version)) return null
  if (!(compareReleaseVersions(version, ctx.currentVersion) < 0)) return null

  return { pid: row.pid, lstart: row.lstart, version }
}

function hasOtherMainProcess(
  rows: readonly MacProcessRow[],
  currentPid: number,
  currentUid: number,
  mainPaths: readonly string[],
): boolean {
  for (const row of rows) {
    if (row.uid !== currentUid || row.pid === currentPid || isZombie(row.state)) continue
    if (mainPaths.some((exe) => row.args === exe || row.args.startsWith(`${exe} `))) {
      return true
    }
  }
  return false
}

async function defaultListProcesses(): Promise<MacProcessRow[]> {
  const { stdout } = await execFileAsync(
    '/bin/ps',
    ['-ww', '-axo', 'pid=,ppid=,uid=,state=,lstart=,args='],
    { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, encoding: 'utf8', env: PS_ENV },
  )
  return parseDarwinPsOutput(stdout)
}

async function defaultInspectProcess(pid: number): Promise<MacProcessRow | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const [{ stdout: rowOut }, { stdout: commOut }] = await Promise.all([
    execFileAsync(
      '/bin/ps',
      ['-ww', '-o', 'pid=,ppid=,uid=,state=,lstart=,args=', '-p', String(pid)],
      {
        timeout: PS_TIMEOUT_MS,
        encoding: 'utf8',
        env: PS_ENV,
      },
    ),
    execFileAsync('/bin/ps', ['-ww', '-o', 'comm=', '-p', String(pid)], {
      timeout: PS_TIMEOUT_MS,
      encoding: 'utf8',
      env: PS_ENV,
    }),
  ])
  const parsed = parseDarwinPsOutput(rowOut)
  if (parsed.length !== 1 || parsed[0]!.pid !== pid) return null
  const comm = commOut.trim()
  if (!comm) return null
  return { ...parsed[0]!, comm }
}

function isEsrch(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH'
}

/**
 * Stops `chrome_crashpad_handler` processes proven to belong to an earlier version of this
 * packaged macOS Kettu bundle and data folder. Ambiguous processes are always left untouched, and
 * every candidate's full identity (including start time and kernel executable path) is re-checked
 * right before sending SIGTERM. Logs never include user paths or command lines.
 */
export async function cleanStaleCrashpadHandlers(
  options: MacCrashpadCleanupOptions,
): Promise<number[]> {
  const {
    isPackaged = false,
    platform = process.platform,
    execPath = process.execPath,
    crashDumpsDir = '',
    productName = 'Kettu',
    currentVersion = '',
    currentPid = process.pid,
    uid = process.getuid?.() ?? 0,
    log,
    listProcesses = defaultListProcesses,
    inspectProcess = defaultInspectProcess,
    realpath = (path: string) => fsRealpath(path),
    kill = (pid: number) => process.kill(pid, 'SIGTERM'),
  } = options

  if (platform !== 'darwin' || !isPackaged || uid <= 0) return []
  if (!Number.isSafeInteger(currentPid) || currentPid <= 0) return []
  if (!productName || !crashDumpsDir.startsWith('/') || !execPath.startsWith('/')) return []
  const parsedCurrent = parseReleaseVersion(currentVersion)
  if (!parsedCurrent || compareReleaseVersions(currentVersion, '0.0.0') <= 0) return []

  const normalizedExec = normalizePath(execPath)
  const macosDir = pathPosix.dirname(normalizedExec)
  const contentsDir = pathPosix.dirname(macosDir)
  const bundleDir = pathPosix.dirname(contentsDir)
  if (
    pathPosix.basename(macosDir) !== 'MacOS' ||
    pathPosix.basename(contentsDir) !== 'Contents' ||
    !bundleDir.endsWith('.app')
  ) {
    return []
  }

  const frameworkDir = pathPosix.join(contentsDir, 'Frameworks', 'Electron Framework.framework')
  const [mainPaths, handlerPaths, databasePaths] = await Promise.all([
    expandPaths([normalizedExec], realpath),
    expandPaths(
      [
        pathPosix.join(frameworkDir, 'Helpers', CRASHPAD_BINARY),
        pathPosix.join(frameworkDir, 'Versions', 'Current', 'Helpers', CRASHPAD_BINARY),
        pathPosix.join(frameworkDir, 'Versions', 'A', 'Helpers', CRASHPAD_BINARY),
      ],
      realpath,
    ),
    expandPaths([crashDumpsDir], realpath),
  ])
  if (mainPaths.length === 0 || handlerPaths.length === 0 || databasePaths.length === 0) return []

  const rows = await listProcesses()
  const selfRow = rows.find((row) => row.pid === currentPid) ?? (await inspectProcess(currentPid))
  if (!selfRow || selfRow.uid !== uid) return []
  const currentStartMs = parseDarwinStartMs(selfRow.lstart)
  if (currentStartMs === null) return []

  // Another Kettu main process from the same bundle is still running; do not touch its handlers.
  if (hasOtherMainProcess(rows, currentPid, uid, mainPaths)) return []

  const ctx: MatchContext = {
    currentPid,
    currentUid: uid,
    currentVersion,
    currentStartMs,
    productName,
    handlerPaths,
    handlerPathSet: new Set(handlerPaths),
    databasePaths,
  }

  const candidates = rows
    .map((row) => matchCandidate(row, ctx, false))
    .filter((entry): entry is MatchedHandler => entry !== null)
  if (candidates.length === 0) return []

  const stopped: number[] = []
  const versions = new Set<string>()
  for (const candidate of candidates) {
    // Re-check identity right before signalling so a recycled PID is never touched.
    const latest = await inspectProcess(candidate.pid).catch(() => null)
    if (!latest || latest.lstart !== candidate.lstart) continue
    const verified = matchCandidate(latest, ctx, true)
    if (!verified || verified.version !== candidate.version) continue
    try {
      kill(candidate.pid)
      stopped.push(candidate.pid)
      versions.add(candidate.version)
    } catch (error) {
      if (!isEsrch(error)) {
        log.warn('Could not stop a stale crashpad handler from an earlier Kettu version')
      }
    }
  }

  if (stopped.length > 0) {
    log.info(
      `Stopped ${stopped.length} stale crashpad handler(s) from earlier Kettu version(s): ${[...versions].join(', ')}`,
    )
  }
  return stopped
}
