// Shared active-work query for SSH and WSL host updates/uninstalls.

import { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { BusyTerminal } from '@shared/host-control'
import type { RunningWork } from '@shared/ipc'
import type { HostStatus } from '@shared/remote/hosts'
import { hostAt, terminalsAt } from '@renderer/lib/host'

/** What restarting or uninstalling Kettu on a host would stop. */
export interface HostWork {
  turns: string[]
  terminals: string[]
  backgroundProcesses: string[]
  systemdCgroupKill: boolean
}

function projectNameOf(projectPath: string): string | null {
  const name = projectPath.split(/[\\/]/).filter(Boolean).at(-1)
  return name ?? (projectPath === '/' ? '/' : null)
}

function formatBusyTerminalLabel(
  t: TFunction<['settings', 'common']>,
  terminal: BusyTerminal,
): string {
  const project = projectNameOf(terminal.projectPath)
  if (terminal.background) {
    if (terminal.pid && project) {
      return t('hosts.page.ssh.backgroundProcessProject', {
        command: terminal.title,
        pid: terminal.pid,
        project,
      })
    }
    if (terminal.pid) {
      return t('hosts.page.ssh.backgroundProcessPid', {
        command: terminal.title,
        pid: terminal.pid,
      })
    }
    return t('hosts.page.ssh.backgroundProcess', { command: terminal.title })
  }
  return project
    ? t('hosts.page.ssh.terminal', { command: terminal.title, project })
    : t('hosts.page.ssh.terminalGlobal', { command: terminal.title })
}

/**
 * Queries `updates.runningWork` on a remote host for active turns, foreground terminals, and
 * background processes, falling back to `sessions.list` + `terminals.list` on older hosts.
 */
export async function readHostWork(
  t: TFunction<['settings', 'common']>,
  id: string,
): Promise<HostWork> {
  try {
    const running = (await window.kettu.hosts.request(
      id,
      'updates.runningWork',
      undefined,
    )) as RunningWork
    if (running && Array.isArray(running.sessions) && Array.isArray(running.terminals)) {
      const foreground = running.terminals.filter((terminal) => !terminal.background)
      const background = running.terminals.filter((terminal) => terminal.background)
      return {
        turns: running.sessions.map((session) => session.title ?? t('common:untitledSession')),
        terminals: foreground.map((terminal) => formatBusyTerminalLabel(t, terminal)),
        backgroundProcesses: background.map((terminal) => formatBusyTerminalLabel(t, terminal)),
        systemdCgroupKill: running.systemdCgroupKill === true,
      }
    }
  } catch {
    // Older remote host without updates.runningWork; fall back to sessions + terminals list.
  }
  const [sessions, terminals] = await Promise.all([
    hostAt(id, 'sessions.list', {}).catch(() => []),
    terminalsAt(id, 'terminals.list', {}).catch(() => []),
  ])
  return {
    turns: sessions
      .filter(
        (session) =>
          session.origin !== 'subagent' &&
          session.archivedAt === null &&
          (session.status === 'running' || session.status === 'awaiting_permission'),
      )
      .map((session) => session.title ?? t('common:untitledSession')),
    terminals: terminals
      .filter((terminal) => terminal.busy && terminal.exitCode === null)
      .map((terminal) =>
        t('hosts.page.ssh.terminal', {
          command: terminal.title,
          project: terminal.projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? '/',
        }),
      ),
    backgroundProcesses: [],
    systemdCgroupKill: false,
  }
}

/** What runs on `host`, read while `asking` holds and the host is online; null while loading. */
export function useHostWork(host: HostStatus, asking: boolean): HostWork | null {
  const { t } = useTranslation(['settings', 'common'])
  const online = host.connection.state === 'online'
  const [work, setWork] = useState<{ id: string; work: HostWork } | null>(null)
  useEffect(() => {
    if (!asking || !online) return
    let live = true
    void readHostWork(t, host.id).then((read) => {
      if (live) setWork({ id: host.id, work: read })
    })
    return () => {
      live = false
    }
  }, [asking, online, host.id, t])
  if (!online)
    return { turns: [], terminals: [], backgroundProcesses: [], systemdCgroupKill: false }
  return asking && work?.id === host.id ? work.work : null
}
