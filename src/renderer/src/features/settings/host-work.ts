// Names what uninstalling Kettu on an SSH or WSL host would stop.

import { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { BusyTerminal } from '@shared/host-control'
import {
  checkRunningWork,
  readRunningWork,
  type HostRunningWork,
} from '@renderer/stores/host-running-work'
import { useHostsStore } from '@renderer/stores/hosts'

/** What uninstalling Kettu on a host would stop. */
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

/** Names what runs on a host, or null when that could not be checked, even after trying again. */
export async function readHostWork(
  t: TFunction<['settings', 'common']>,
  id: string,
): Promise<HostWork | null> {
  const work = await checkRunningWork(async (): Promise<HostRunningWork> => {
    // Looked up for each try, since the connection may be back by then.
    const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === id)
    return host ? readRunningWork(host) : { ok: false }
  })
  if (!work.ok) return null
  const label = (terminal: BusyTerminal): string => formatBusyTerminalLabel(t, terminal)
  return {
    turns: work.sessions.map((session) => session.title ?? t('common:untitledSession')),
    terminals: work.terminals.filter((terminal) => !terminal.background).map(label),
    backgroundProcesses: work.terminals.filter((terminal) => terminal.background).map(label),
    systemdCgroupKill: work.systemdCgroupKill,
  }
}

export type HostWorkCheck =
  | { state: 'checking' }
  | { state: 'failed'; retry: () => void }
  | { state: 'known'; work: HostWork }

/** What runs on the host, checked once each time `asking` starts to hold and on a retry. */
export function useHostWork(hostId: string, asking: boolean): HostWorkCheck {
  const { t } = useTranslation(['settings', 'common'])
  const [attempt, setAttempt] = useState(0)
  const [read, setRead] = useState<{ work: HostWork | null } | null>(null)
  useEffect(() => {
    if (!asking) return
    let live = true
    void readHostWork(t, hostId).then((work) => {
      if (live) setRead({ work })
    })
    return () => {
      live = false
      setRead(null)
    }
  }, [asking, attempt, hostId, t])
  if (!read) return { state: 'checking' }
  if (!read.work) return { state: 'failed', retry: () => setAttempt((n) => n + 1) }
  return { state: 'known', work: read.work }
}
