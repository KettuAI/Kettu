// 非 Windows 平台（Linux / macOS）内置终端进程快照与后台子进程检测：
// 弥补仅检查前台进程组（tcgetpgrp）无法发现 `cmd &` / `nohup cmd &` 等后台子进程的盲区。

import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import type { BusyTerminal } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import { commandTitle } from './command-title'

const PS_TIMEOUT_MS = 1500
const DIGITS_RE = /^\d+$/

/** 单个 Unix 进程的最小进程表快照。 */
export interface UnixProcess {
  pid: number
  ppid: number
  pgrp: number
  /** 终端前台进程组 ID；不可用或无控制终端时为 null。 */
  tpgid: number | null
  /** 进程状态（如 Linux `/proc/<pid>/stat` 单字符或 `ps` 的 stat 列）。 */
  state: string
  /** 短进程名（如 `/proc/<pid>/stat` 括号内字段）。 */
  comm: string
  /** 完整命令行参数，空数组表示未能读取。 */
  argv: string[]
}

/** 参与忙碌检测的单个存活终端摘要。 */
export interface LiveUnixTerminal {
  id: string
  projectPath: string
  title: string
  busy: boolean
  shellPid: number
}

/** 供 Linux `/proc` 扫描注入的文件系统接口（便于纯单元测试）。 */
export interface LinuxProcFs {
  readdir(path: string): Promise<string[]>
  readFile(path: string, encoding: 'utf8'): Promise<string>
}

const DEFAULT_PROC_FS: LinuxProcFs = {
  readdir: (dir) => readdir(dir),
  readFile: (file, encoding) => readFile(file, encoding),
}

/** 判断进程状态是否属于僵尸或已退出态（这类进程不会构成真实活跃任务）。 */
export function isDeadUnixState(state: string): boolean {
  const first = state.trim().charAt(0).toUpperCase()
  return first === 'Z' || first === 'X'
}

/**
 * 解析 Linux `/proc/<pid>/stat` 文本。
 * 格式：`pid (comm) state ppid pgrp session tty_nr tpgid ...`，注意 `comm` 内可能包含空格与括号。
 */
export function parseLinuxProcStat(
  text: string,
  expectedPid?: number,
): Omit<UnixProcess, 'argv'> | null {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open <= 0 || close <= open) return null
  const pid = Number(text.slice(0, open).trim())
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (expectedPid !== undefined && pid !== expectedPid) return null
  const comm = text.slice(open + 1, close)
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/)
  if (fields.length < 6) return null
  const state = fields[0]!
  const ppid = Number(fields[1])
  const pgrp = Number(fields[2])
  const rawTpgid = Number(fields[5])
  if (!Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(pgrp) || pgrp < 0) return null
  const tpgid = Number.isInteger(rawTpgid) && rawTpgid > 0 ? rawTpgid : null
  return { pid, ppid, pgrp, tpgid, state, comm }
}

/** 解析 Linux `/proc/<pid>/cmdline`（NUL 分隔），无参数时回退到短进程名。 */
export function parseLinuxProcCmdline(raw: string, fallbackComm = ''): string[] {
  const argv = raw.split('\0').filter((part) => part.length > 0)
  if (argv.length > 0) return argv
  return fallbackComm ? [fallbackComm] : []
}

/** 读取 Linux `/proc` 全部可读进程快照；任意单进程瞬态消失均静默跳过。 */
export async function listLinuxProcesses(
  fs: LinuxProcFs = DEFAULT_PROC_FS,
  procRoot = '/proc',
): Promise<UnixProcess[] | null> {
  let entries: string[]
  try {
    entries = await fs.readdir(procRoot)
  } catch {
    return null
  }
  const pids = entries.filter((name) => DIGITS_RE.test(name)).map(Number)
  const rows = await Promise.all(
    pids.map(async (pid): Promise<UnixProcess | null> => {
      try {
        const statText = await fs.readFile(`${procRoot}/${pid}/stat`, 'utf8')
        const parsed = parseLinuxProcStat(statText, pid)
        if (!parsed || isDeadUnixState(parsed.state)) return null
        const cmdlineText = await fs.readFile(`${procRoot}/${pid}/cmdline`, 'utf8').catch(() => '')
        return {
          ...parsed,
          argv: parseLinuxProcCmdline(cmdlineText, parsed.comm),
        }
      } catch {
        return null
      }
    }),
  )
  return rows.filter((row): row is UnixProcess => row !== null)
}

/** 解析 macOS `ps -Aww -o pid=,ppid=,pgid=,tpgid=,stat=,args=` 输出。 */
export function parseDarwinProcesses(output: string): UnixProcess[] {
  const rows: UnixProcess[] = []
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*?)\s*$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const pgrp = Number(match[3])
    const rawTpgid = Number(match[4])
    const state = match[5]!
    const args = match[6]!.trim()
    if (!Number.isInteger(pid) || pid <= 0 || isDeadUnixState(state)) continue
    const argv = args.length > 0 ? args.split(/\s+/) : []
    const comm = (argv[0]?.split('/').pop() ?? '').replace(/^-/, '')
    rows.push({
      pid,
      ppid,
      pgrp,
      tpgid: Number.isInteger(rawTpgid) && rawTpgid > 0 ? rawTpgid : null,
      state,
      comm,
      argv,
    })
  }
  return rows
}

/** 在 macOS 上通过单次 `ps` 读取全量进程快照；失败或超时返回 null。 */
export function listDarwinProcesses(): Promise<UnixProcess[] | null> {
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-Aww', '-o', 'pid=,ppid=,pgid=,tpgid=,stat=,args='],
      {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PATH: `${process.env.PATH ?? ''}:/bin:/usr/bin` },
      },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        resolve(parseDarwinProcesses(String(stdout)))
      },
    )
  })
}

/** 按平台读取当前 Unix 进程表；不支持或失败时返回 null 以回退原前台检测。 */
export async function listUnixProcesses(platform: Platform): Promise<UnixProcess[] | null> {
  if (platform === 'linux') return listLinuxProcesses()
  if (platform === 'darwin') return listDarwinProcesses()
  return null
}

/** 将单个进程命令行格式化为紧凑可读标题。 */
function formatProcessTitle(proc: UnixProcess, fallback: string): string {
  return commandTitle(proc.argv) || proc.comm || fallback || `pid ${proc.pid}`
}

/**
 * 综合存活内置终端的前台状态与 Unix 进程表，收集：
 * 1. 前台正在执行命令的活跃终端；
 * 2. 仍挂在终端 shell 进程树下、但已退到后台运行的子进程（如 `cmd &`、`nohup cmd &`）。
 *
 * 通过 `excludePids` 自动剔除调用方自身（例如在内置终端里运行 `kettu restart` 时的 CLI 进程），
 * 避免 CLI 把自己误报为阻塞重启的任务。
 */
export function collectUnixBusyTerminals(
  terminals: readonly LiveUnixTerminal[],
  processes: readonly UnixProcess[] | null,
  excludePids?: readonly number[],
): BusyTerminal[] {
  if (terminals.length === 0) return []
  if (processes === null) {
    return terminals
      .filter((terminal) => terminal.busy)
      .map(({ id, projectPath, title }) => ({ id, projectPath, title }))
  }

  const byPid = new Map<number, UnixProcess>()
  const childrenByPpid = new Map<number, UnixProcess[]>()
  for (const proc of processes) {
    if (isDeadUnixState(proc.state)) continue
    byPid.set(proc.pid, proc)
    const list = childrenByPpid.get(proc.ppid)
    if (list) list.push(proc)
    else childrenByPpid.set(proc.ppid, [proc])
  }

  const excludedPids = new Set<number>()
  const callerPgrps = new Set<number>()
  const addSubtree = (rootPid: number): void => {
    const queue = [rootPid]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (excludedPids.has(current)) continue
      excludedPids.add(current)
      for (const child of childrenByPpid.get(current) ?? []) {
        if (!excludedPids.has(child.pid)) queue.push(child.pid)
      }
    }
  }

  if (excludePids) {
    for (const pid of excludePids) {
      if (!Number.isInteger(pid) || pid <= 0) continue
      addSubtree(pid)
      const proc = byPid.get(pid)
      if (proc && proc.pgrp > 0) callerPgrps.add(proc.pgrp)
    }
  }

  // 若调用方位于同一进程组内（例如 `sh -c "kettu restart"`），其同组直系祖先亦属调用方自身。
  if (excludePids) {
    for (const pid of excludePids) {
      const leaf = byPid.get(pid)
      if (!leaf || leaf.pgrp <= 0) continue
      let cursor = byPid.get(leaf.ppid)
      const visited = new Set<number>([leaf.pid])
      while (cursor && !visited.has(cursor.pid) && cursor.pgrp === leaf.pgrp) {
        visited.add(cursor.pid)
        excludedPids.add(cursor.pid)
        cursor = byPid.get(cursor.ppid)
      }
    }
  }

  const results: BusyTerminal[] = []

  for (const terminal of terminals) {
    const shell = byPid.get(terminal.shellPid)
    const shellTpgid =
      shell && shell.tpgid !== null && shell.tpgid > 0 && shell.tpgid !== shell.pgrp
        ? shell.tpgid
        : null

    // 收集该终端 shell 的所有非排除后代进程。
    const descendants: UnixProcess[] = []
    const seen = new Set<number>([terminal.shellPid])
    const queue = [...(childrenByPpid.get(terminal.shellPid) ?? [])]
    while (queue.length > 0) {
      const proc = queue.shift()!
      if (seen.has(proc.pid)) continue
      seen.add(proc.pid)
      if (!excludedPids.has(proc.pid)) descendants.push(proc)
      for (const child of childrenByPpid.get(proc.pid) ?? []) {
        if (!seen.has(child.pid)) queue.push(child)
      }
    }

    const foregroundIsCallerOnly =
      shellTpgid !== null &&
      callerPgrps.has(shellTpgid) &&
      !descendants.some((proc) => proc.pgrp === shellTpgid)

    const reportForeground = terminal.busy && !foregroundIsCallerOnly
    if (reportForeground) {
      results.push({
        id: terminal.id,
        projectPath: terminal.projectPath,
        title: terminal.title,
      })
    }

    // 排除已被前台终端条目代表的进程组，保留仍在后台运行的子进程（如 `sleep 60 &` / `nohup ... &`）。
    const backgroundSet = new Set<number>()
    const backgroundList: UnixProcess[] = []
    for (const proc of descendants) {
      if (reportForeground && shellTpgid !== null && proc.pgrp === shellTpgid) continue
      backgroundSet.add(proc.pid)
      backgroundList.push(proc)
    }

    // 只按顶层根进程汇总，避免单个后台脚本/子进程树刷屏重复展示。
    const roots = backgroundList
      .filter((proc) => !backgroundSet.has(proc.ppid))
      .sort((a, b) => a.pid - b.pid)

    for (const root of roots) {
      results.push({
        id: `${terminal.id}:bg:${root.pid}`,
        projectPath: terminal.projectPath,
        title: formatProcessTitle(root, terminal.title),
        pid: root.pid,
        background: true,
      })
    }
  }

  return results
}
