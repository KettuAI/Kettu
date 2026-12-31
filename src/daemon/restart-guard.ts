// `kettu restart` 与 `kettu update` 的重启前安全检测与交互确认护栏：
// 检测到活跃会话、活跃内置终端或位于 Linux `kettu.service` cgroup 内的后台进程
// （如 `nohup` / `setsid`）时，清晰展示受影响摘要并要求确认（支持 `--force` / `-y` 非交互覆盖）。

import path from 'node:path'
import type { BusySession, BusyTerminal } from '@shared/host-control'
import { ControlError, NotRunning, type DaemonBusyWorkReport, type DaemonStatus } from './control'
import { detectServiceCgroupProcesses } from './cgroup-processes'

const MAX_SHOWN_ITEMS = 10

export type RestartGuardAction = 'restart' | 'update'

export interface RestartGuardTerminal {
  write(text: string): void
  error(message: string): void
  interactive: boolean
  ask(question: string): Promise<string | null>
}

export interface RestartGuardDeps {
  action: RestartGuardAction
  force: boolean
  running: DaemonStatus | null
  platform: NodeJS.Platform
  callerPid: number
  fetchBusyWork: (excludePids: number[]) => Promise<DaemonBusyWorkReport>
  fallbackCgroupScan?: (
    running: DaemonStatus,
    excludePids: number[],
  ) => Promise<DaemonBusyWorkReport>
  terminal: RestartGuardTerminal
}

function projectLabel(projectPath: string): string {
  const trimmed = projectPath.trim()
  if (!trimmed) return ''
  return path.basename(trimmed) || trimmed
}

function formatTerminalItem(terminal: BusyTerminal): string {
  const tags: string[] = []
  if (typeof terminal.pid === 'number' && terminal.pid > 0) tags.push(`PID ${terminal.pid}`)
  const project = projectLabel(terminal.projectPath)
  if (project) tags.push(project)
  if (terminal.background) tags.push('background')
  return tags.length > 0 ? `${terminal.title} (${tags.join(', ')})` : terminal.title
}

function formatSessionItem(session: BusySession): string {
  const title = session.title?.trim() || session.sessionId
  if (session.turnStartedAt !== null) return `${title} (running turn)`
  return `${title} (background work)`
}

function formatBoundedList(items: readonly string[], heading: string): string[] {
  if (items.length === 0) return []
  const lines = [`${heading}:`]
  const shown = items.slice(0, MAX_SHOWN_ITEMS)
  for (const item of shown) lines.push(`  - ${item}`)
  if (items.length > MAX_SHOWN_ITEMS) {
    lines.push(`  ... and ${items.length - MAX_SHOWN_ITEMS} more`)
  }
  return lines
}

function hasIncompleteBusyProbe(report: DaemonBusyWorkReport): boolean {
  return report.sessionsCovered === false || report.terminalsCovered === false
}

/** 生成面向终端用户的重启影响摘要与明确警示文本。 */
export function formatRestartWarning(
  action: RestartGuardAction,
  report: DaemonBusyWorkReport,
): string {
  const foregroundTerminals = report.terminals.filter((terminal) => !terminal.background)
  const backgroundTerminals = report.terminals.filter((terminal) => terminal.background)
  const verb = action === 'update' ? 'Updating and restarting' : 'Restarting'
  const incomplete = hasIncompleteBusyProbe(report)
  const hasKnownWork =
    report.sessions.length > 0 || report.terminals.length > 0 || report.harnessInstalling === true
  const lines: string[] = hasKnownWork
    ? [
        `${verb} the Kettu daemon will stop the following active work:`,
        ...(report.harnessInstalling ? ['An agent harness is being installed or updated.'] : []),
        ...formatBoundedList(
          report.sessions.map(formatSessionItem),
          `Active sessions (${report.sessions.length})`,
        ),
        ...formatBoundedList(
          foregroundTerminals.map(formatTerminalItem),
          `Active built-in terminals (${foregroundTerminals.length})`,
        ),
        ...formatBoundedList(
          backgroundTerminals.map(formatTerminalItem),
          `Background terminal / cgroup processes (${backgroundTerminals.length})`,
        ),
      ]
    : [
        `${verb} the Kettu daemon may stop running work: could not verify active sessions or terminals (busy probe timed out or was unavailable).`,
      ]

  if (hasKnownWork && incomplete) {
    lines.push(
      'Note: Could not verify all running sessions or terminals (busy probe timed out or was unavailable); other running work may also be stopped.',
    )
  }

  if (report.systemdCgroupKill) {
    lines.push(
      'Note: On Linux, kettu.service uses KillMode=mixed. Restarting immediately terminates all ' +
        'processes remaining in the kettu.service cgroup with SIGKILL (including nohup and setsid background jobs).',
    )
  }

  return `${lines.join('\n')}\n`
}

/** What the restart would stop, or null when no daemon runs. */
async function readBusyWorkReport(deps: RestartGuardDeps): Promise<DaemonBusyWorkReport | null> {
  const { running } = deps
  if (!running || running.stopping) return null
  const excludePids = [deps.callerPid]
  try {
    return await deps.fetchBusyWork(excludePids)
  } catch (error) {
    if (error instanceof NotRunning) return null
    // 兼容旧版 daemon（尚未实现 `busy.get`）：Linux 服务模式下直接回退到本地只读 cgroup 扫描。
    const unsupported = error instanceof ControlError && error.code === 'unknown_method'
    if (unsupported && deps.platform === 'linux' && running.service) {
      if (deps.fallbackCgroupScan) {
        return deps.fallbackCgroupScan(running, excludePids)
      }
      const detected = await detectServiceCgroupProcesses({
        platform: deps.platform,
        daemonPid: running.pid,
        service: running.service,
        terminalHostPid: running.hosts.terminal.pid,
        terminalHostCovered: false,
        excludePids,
      })
      return {
        sessions: [],
        terminals: detected.processes,
        systemdCgroupKill: detected.inServiceCgroup,
      }
    }
    // Nothing is known of its work, which is not the same as none.
    return {
      sessions: [],
      terminals: [],
      systemdCgroupKill: false,
      sessionsCovered: false,
      terminalsCovered: false,
    }
  }
}

/**
 * 在执行 `kettu restart` 或 `kettu update` 重启服务前执行安全检查与确认。
 * 返回 `true` 表示允许继续重启；返回 `false` 表示已取消或非交互模式拒绝（调用方应以非零码退出）。
 */
export async function confirmDaemonRestart(deps: RestartGuardDeps): Promise<boolean> {
  if (deps.force) return true
  const report = await readBusyWorkReport(deps)
  if (!report) return true
  const incomplete = hasIncompleteBusyProbe(report)
  const hasKnownWork =
    report.sessions.length > 0 || report.terminals.length > 0 || report.harnessInstalling === true
  if (!hasKnownWork && !incomplete) return true

  deps.terminal.write(formatRestartWarning(deps.action, report))

  if (!deps.terminal.interactive) {
    const noun = deps.action === 'update' ? 'Updating and restarting' : 'Restarting'
    const reason =
      !hasKnownWork && incomplete
        ? 'when busy status could not be verified without a terminal prompt'
        : 'when active work is running without a terminal prompt'
    deps.terminal.error(`${noun} the daemon requires --force or -y ${reason}`)
    return false
  }

  const target = !hasKnownWork && incomplete ? 'any running processes' : 'these processes'
  const prompt =
    deps.action === 'update'
      ? `Update and restart the daemon and terminate ${target}? [y/N] `
      : `Restart the daemon and terminate ${target}? [y/N] `
  const answer = await deps.terminal.ask(prompt)
  if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
    deps.terminal.write(deps.action === 'update' ? 'Update cancelled.\n' : 'Restart cancelled.\n')
    return false
  }
  return true
}
