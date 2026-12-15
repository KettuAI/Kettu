// Linux systemd 服务 cgroup 残留/后台进程检测：
// 在保持 `kettu.service` 使用 `KillMode=mixed` 的前提下，检出已脱离内置终端前台
// （如 `nohup` / `setsid` / 双 fork，甚至关闭终端标签页后被 `systemd --user` 收养）
// 但仍位于 `kettu.service` cgroup 内、重启时会被 systemd 立即 SIGKILL 的后台进程。

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { BusyTerminal } from '@shared/host-control'
import { commandTitle } from '../terminal-host/command-title'
import {
  isDeadUnixState,
  parseLinuxProcCmdline,
  parseLinuxProcStat,
  type UnixProcess,
} from '../terminal-host/unix-busy'
import { SYSTEMD_UNIT } from './service'

const DIGITS_RE = /^\d+$/
const MAX_CGROUP_DEPTH = 8

/** 供单测注入的最小文件系统接口。 */
export interface CgroupFs {
  readFile(filePath: string, encoding: 'utf8'): Promise<string>
  readdir(dirPath: string): Promise<string[]>
  /** 可选带文件类型的目录枚举，用于递归读取子 cgroup 的 `cgroup.procs`。 */
  readdirTypes?(dirPath: string): Promise<{ name: string; isDirectory: boolean }[]>
}

const DEFAULT_CGROUP_FS: CgroupFs = {
  readFile: (file, encoding) => readFile(file, encoding),
  readdir: (dir) => readdir(dir),
  readdirTypes: async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
  },
}

/** `/proc/<pid>/cgroup` 中解析出的 systemd 所属 cgroup 信息。 */
export interface ParsedServiceCgroup {
  /** cgroup 版本（v2 统一层级或 v1 `name=systemd`）。 */
  version: 'v2' | 'v1'
  /** 进程自身的完整 cgroup 路径（以 `/` 开头，无尾斜杠）。 */
  processPath: string
  /** 目标服务单元（如 `kettu.service`）的根 cgroup 路径。 */
  servicePath: string
}

/** `detectServiceCgroupProcesses` 的入参。 */
export interface DetectServiceCgroupProcessesOptions {
  platform: NodeJS.Platform
  /** 运行中守护进程主进程 PID。 */
  daemonPid: number
  /** 守护进程是否以 systemd 服务模式运行；非服务模式跳过 cgroup 全量扫描。 */
  service: boolean
  /** `terminal-host` 的 PID（未启动或未知时传 null）。 */
  terminalHostPid: number | null
  /**
   * `terminal-host.busy()` 是否已经成功覆盖了存活终端及其进程树。
   * 为 true 时跳过 `terminal-host` 整棵子树，避免重复统计；为 false（如旧版 daemon 回退）时仅跳过空 shell 本体。
   */
  terminalHostCovered?: boolean
  /** 已经由 `terminal-host.busy()` 汇报出的进程 PID 集合，避免重复列出。 */
  alreadyReportedPids?: ReadonlySet<number>
  /** 调用方 CLI 自身 PID 列表（例如在内置终端里运行 `kettu restart`），防止自我误报。 */
  excludePids?: readonly number[]
  /** systemd 服务单元名，默认为 `kettu.service`。 */
  unitName?: string
  /** 可注入文件系统与根路径，仅用于单元测试。 */
  fs?: CgroupFs
  procRoot?: string
  cgroupRoot?: string
}

/** 检测结果：`inServiceCgroup` 指示当前守护进程是否处于目标 systemd 服务 cgroup 中。 */
export interface ServiceCgroupDetectionResult {
  inServiceCgroup: boolean
  processes: BusyTerminal[]
}

function normalizeCgroupPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '/') return '/'
  const withoutTrailing = trimmed.replace(/\/+$/, '')
  return withoutTrailing.startsWith('/') ? withoutTrailing : `/${withoutTrailing}`
}

/**
 * 从 `/proc/<pid>/cgroup` 内容中解析目标 systemd 服务单元（默认 `kettu.service`）的 cgroup 路径。
 * 严格要求路径段精确包含该单元名，避免在 Docker 容器（`0::/`）或前台登录 session scope 下误扫无关进程。
 */
export function parseServiceCgroup(
  content: string,
  unitName = SYSTEMD_UNIT,
): ParsedServiceCgroup | null {
  let v2Path: string | null = null
  let v1SystemdPath: string | null = null
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const firstColon = line.indexOf(':')
    if (firstColon <= 0) continue
    const secondColon = line.indexOf(':', firstColon + 1)
    if (secondColon <= firstColon) continue
    const hierarchyId = line.slice(0, firstColon)
    const controllers = line.slice(firstColon + 1, secondColon)
    const cgPath = normalizeCgroupPath(line.slice(secondColon + 1))
    if (hierarchyId === '0' && controllers === '') {
      v2Path = cgPath
    } else if (controllers.split(',').includes('name=systemd')) {
      v1SystemdPath = cgPath
    }
  }

  const pick = (version: 'v2' | 'v1', processPath: string | null): ParsedServiceCgroup | null => {
    if (!processPath || processPath === '/') return null
    const segments = processPath.split('/').filter(Boolean)
    const unitIndex = segments.indexOf(unitName)
    if (unitIndex === -1) return null
    const servicePath = `/${segments.slice(0, unitIndex + 1).join('/')}`
    return { version, processPath, servicePath }
  }

  return pick('v2', v2Path) ?? pick('v1', v1SystemdPath)
}

function belongsToServiceCgroup(
  cgroupContent: string,
  target: ParsedServiceCgroup,
  unitName: string,
): boolean {
  const parsed = parseServiceCgroup(cgroupContent, unitName)
  if (!parsed || parsed.version !== target.version) return false
  return (
    parsed.processPath === target.servicePath ||
    parsed.processPath.startsWith(`${target.servicePath}/`)
  )
}

/** 递归读取指定 cgroup 目录及其子目录下的全部 `cgroup.procs` PID。 */
async function readCgroupProcsTree(
  fs: CgroupFs,
  dirPath: string,
  depth = 0,
): Promise<number[] | null> {
  const pids = new Set<number>()
  let readAny = false
  try {
    const text = await fs.readFile(path.posix.join(dirPath, 'cgroup.procs'), 'utf8')
    readAny = true
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!DIGITS_RE.test(trimmed)) continue
      const pid = Number(trimmed)
      if (Number.isInteger(pid) && pid > 0) pids.add(pid)
    }
  } catch {
    // 若根目录不可读则交由调用方走 `/proc` 回退路径。
    if (depth === 0) return null
  }

  if (depth < MAX_CGROUP_DEPTH && fs.readdirTypes) {
    try {
      const entries = await fs.readdirTypes(dirPath)
      for (const entry of entries) {
        if (!entry.isDirectory || entry.name.startsWith('.')) continue
        const childPids = await readCgroupProcsTree(
          fs,
          path.posix.join(dirPath, entry.name),
          depth + 1,
        )
        if (childPids) {
          for (const pid of childPids) pids.add(pid)
        }
      }
    } catch {
      // 忽略瞬态子目录变化。
    }
  }

  return readAny ? [...pids] : null
}

/** 当 `/sys/fs/cgroup` 不可读时，扫描 `/proc/<pid>/cgroup` 回退定位同服务 cgroup 的全部 PID。 */
async function scanProcForServiceCgroupPids(
  fs: CgroupFs,
  procRoot: string,
  target: ParsedServiceCgroup,
  unitName: string,
): Promise<number[]> {
  let entries: string[]
  try {
    entries = await fs.readdir(procRoot)
  } catch {
    return []
  }
  const pids = entries.filter((name) => DIGITS_RE.test(name)).map(Number)
  const matched = await Promise.all(
    pids.map(async (pid): Promise<number | null> => {
      try {
        const content = await fs.readFile(`${procRoot}/${pid}/cgroup`, 'utf8')
        return belongsToServiceCgroup(content, target, unitName) ? pid : null
      } catch {
        return null
      }
    }),
  )
  return matched.filter((pid): pid is number => pid !== null)
}

function isTerminalHostCommand(proc: UnixProcess): boolean {
  return proc.argv.some((arg) => /(?:^|[\\/])terminal-host(?:\.cjs)?$/.test(arg))
}

function isKettuCliCommand(proc: UnixProcess): boolean {
  const joined = proc.argv.join(' ')
  return /(?:^|[\\/])(?:bin\/kettu|daemon\/main\.cjs)(?:\s|$)/.test(joined)
}

function isDaemonUpdateInstallerCommand(proc: UnixProcess): boolean {
  return proc.argv.some((arg) => arg.includes('kettu-daemon-update-'))
}

/**
 * Matches adb's stateless background daemon (`adb [-L <spec>|-P <port>|...] fork-server server ...`).
 * Device discovery can spawn it implicitly inside `kettu.service`'s cgroup, where it reparents away
 * from `device-host`. Foreground or user-driven commands such as `adb logcat`, `adb shell`, or
 * `adb nodaemon server` do not match and remain protected by the restart guard.
 */
export function isAdbForkServerCommand(proc: Pick<UnixProcess, 'argv'>): boolean {
  const [program, ...args] = proc.argv
  if (!program || !/(?:^|[\\/])adb$/.test(program)) return false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === 'fork-server') return args[i + 1] === 'server'
    if (
      arg === '-L' ||
      arg === '-P' ||
      arg === '-H' ||
      arg === '-s' ||
      arg === '-t' ||
      arg === '--one-device'
    ) {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    return false
  }
  return false
}

/**
 * 检出位于 Linux `kettu.service` cgroup 内、将在 `KillMode=mixed` 重启时被终止的非 Kettu 内部进程。
 * 非 Linux、非服务模式、或无法识别到目标服务 cgroup（如 Docker 容器 `0::/`）时安全返回空列表。
 */
export async function detectServiceCgroupProcesses(
  options: DetectServiceCgroupProcessesOptions,
): Promise<ServiceCgroupDetectionResult> {
  if (
    options.platform !== 'linux' ||
    !options.service ||
    !Number.isInteger(options.daemonPid) ||
    options.daemonPid <= 0
  ) {
    return { inServiceCgroup: false, processes: [] }
  }

  const fs = options.fs ?? DEFAULT_CGROUP_FS
  const procRoot = options.procRoot ?? '/proc'
  const cgroupRoot = options.cgroupRoot ?? '/sys/fs/cgroup'
  const unitName = options.unitName ?? SYSTEMD_UNIT

  let daemonCgroupText: string
  try {
    daemonCgroupText = await fs.readFile(`${procRoot}/${options.daemonPid}/cgroup`, 'utf8')
  } catch {
    return { inServiceCgroup: false, processes: [] }
  }

  const parsedCgroup = parseServiceCgroup(daemonCgroupText, unitName)
  if (!parsedCgroup) {
    return { inServiceCgroup: false, processes: [] }
  }

  const cgroupDir =
    parsedCgroup.version === 'v2'
      ? path.posix.join(cgroupRoot, parsedCgroup.servicePath)
      : path.posix.join(cgroupRoot, 'systemd', parsedCgroup.servicePath)

  const pids =
    (await readCgroupProcsTree(fs, cgroupDir)) ??
    (await scanProcForServiceCgroupPids(fs, procRoot, parsedCgroup, unitName))

  if (pids.length === 0) {
    return { inServiceCgroup: true, processes: [] }
  }

  const snapshots = (
    await Promise.all(
      pids.map(async (pid): Promise<UnixProcess | null> => {
        try {
          const statText = await fs.readFile(`${procRoot}/${pid}/stat`, 'utf8')
          const stat = parseLinuxProcStat(statText, pid)
          if (!stat || isDeadUnixState(stat.state)) return null
          const cmdlineText = await fs
            .readFile(`${procRoot}/${pid}/cmdline`, 'utf8')
            .catch(() => '')
          return {
            ...stat,
            argv: parseLinuxProcCmdline(cmdlineText, stat.comm),
          }
        } catch {
          return null
        }
      }),
    )
  ).filter((row): row is UnixProcess => row !== null)

  const byPid = new Map<number, UnixProcess>()
  const childrenByPpid = new Map<number, UnixProcess[]>()
  for (const proc of snapshots) {
    byPid.set(proc.pid, proc)
    const children = childrenByPpid.get(proc.ppid)
    if (children) children.push(proc)
    else childrenByPpid.set(proc.ppid, [proc])
  }

  const excluded = new Set<number>()
  const excludeSubtree = (rootPid: number): void => {
    const queue = [rootPid]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (excluded.has(current)) continue
      excluded.add(current)
      for (const child of childrenByPpid.get(current) ?? []) {
        if (!excluded.has(child.pid)) queue.push(child.pid)
      }
    }
  }

  // 1. 排除守护进程主进程及其除 terminal-host 之外的所有内部宿主子树
  //    （agent-host / remote-host / device-host / plugin-host / native-plugins / 内部工具）。
  excluded.add(options.daemonPid)
  const detectedTerminalHostPid =
    options.terminalHostPid ??
    (childrenByPpid.get(options.daemonPid) ?? []).find(isTerminalHostCommand)?.pid ??
    null

  for (const child of childrenByPpid.get(options.daemonPid) ?? []) {
    if (detectedTerminalHostPid !== null && child.pid === detectedTerminalHostPid) {
      if (options.terminalHostCovered) {
        // terminal-host.busy() 已完整扫描存活终端的前台与子树后台进程，此处跳过以防重复汇报。
        excludeSubtree(child.pid)
      } else {
        // 回退模式下仅排除 terminal-host 本体及其直接拉起的空 shell 本体，保留 shell 后代。
        excluded.add(child.pid)
        for (const shell of childrenByPpid.get(child.pid) ?? []) {
          excluded.add(shell.pid)
        }
      }
    } else {
      excludeSubtree(child.pid)
    }
  }

  // 2. 排除已经由 terminal-host.busy() 汇报过的进程及其后代，避免重复计数。
  if (options.alreadyReportedPids) {
    for (const pid of options.alreadyReportedPids) {
      if (Number.isInteger(pid) && pid > 0) excludeSubtree(pid)
    }
  }

  // 3. 排除调用方 CLI 自身（例如用户在内置终端中执行 `kettu restart`）及其同进程组包装祖先。
  if (options.excludePids) {
    for (const pid of options.excludePids) {
      if (!Number.isInteger(pid) || pid <= 0) continue
      excludeSubtree(pid)
      const leaf = byPid.get(pid)
      if (!leaf) continue
      let cursor = byPid.get(leaf.ppid)
      const visited = new Set<number>([leaf.pid])
      while (cursor && !visited.has(cursor.pid)) {
        visited.add(cursor.pid)
        const sameGroup = leaf.pgrp > 0 && cursor.pgrp === leaf.pgrp
        if (!sameGroup && !isKettuCliCommand(cursor)) break
        excluded.add(cursor.pid)
        cursor = byPid.get(cursor.ppid)
      }
    }
  }

  // 4. Exclude daemon self-update helper scripts and adb's detached fork-server daemon.
  for (const proc of snapshots) {
    if (isDaemonUpdateInstallerCommand(proc) || isAdbForkServerCommand(proc)) {
      excludeSubtree(proc.pid)
    }
  }

  // 5. 提取剩余候选进程树的顶层根进程，按 PID 升序生成稳定摘要。
  const candidates = snapshots.filter((proc) => !excluded.has(proc.pid))
  const candidatePids = new Set(candidates.map((proc) => proc.pid))
  const roots = candidates
    .filter((proc) => !candidatePids.has(proc.ppid))
    .sort((a, b) => a.pid - b.pid)

  const processes: BusyTerminal[] = roots.map((proc) => ({
    id: `cgroup:${proc.pid}`,
    projectPath: '',
    title: commandTitle(proc.argv) || proc.comm || `pid ${proc.pid}`,
    pid: proc.pid,
    background: true,
  }))

  return { inServiceCgroup: true, processes }
}

/** 合并来自 terminal-host 与服务 cgroup 扫描的终端/后台进程条目，按 PID 与 ID 去重。 */
export function mergeBusyTerminals(
  terminalHostBusy: readonly BusyTerminal[],
  cgroupProcesses: readonly BusyTerminal[],
): BusyTerminal[] {
  const seenIds = new Set<string>()
  const seenPids = new Set<number>()
  const merged: BusyTerminal[] = []

  const append = (item: BusyTerminal): void => {
    if (seenIds.has(item.id)) return
    if (typeof item.pid === 'number' && item.pid > 0 && seenPids.has(item.pid)) return
    seenIds.add(item.id)
    if (typeof item.pid === 'number' && item.pid > 0) seenPids.add(item.pid)
    merged.push(item)
  }

  for (const item of terminalHostBusy) append(item)
  for (const item of cgroupProcesses) append(item)
  return merged
}
