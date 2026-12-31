// What runs on another computer, read before an update restarts it or an uninstall stops it.

import { isBusySession, isBusyTerminal } from '@shared/ssh-auto-update'
import type { RunningWork } from '@shared/ipc'
import type { HostStatus } from '@shared/remote/hosts'
import { errorCode, hostAt, terminalsAt } from '@renderer/lib/host'

/** Failed checks of running work in a row after which it counts as unknown. */
export const WORK_CHECK_ATTEMPTS = 3
const WORK_CHECK_RETRY_MS = 1_000

export type HostRunningWork =
  | {
      ok: true
      sessions: { title: string | null }[]
      terminals: RunningWork['terminals']
      harnessInstalling?: boolean
      systemdCgroupKill: boolean
    }
  | { ok: false }

/** Reads once what runs on `host`; a failed read leaves it unknown, never idle. */
export async function readRunningWork(host: HostStatus): Promise<HostRunningWork> {
  if (host.connection.state !== 'online') return { ok: false }
  try {
    const work = (await window.kettu.hosts.request(
      host.id,
      'updates.runningWork',
      undefined,
    )) as RunningWork | null
    if (!Array.isArray(work?.sessions) || !Array.isArray(work.terminals)) return { ok: false }
    return {
      ok: true,
      sessions: work.sessions,
      terminals: work.terminals,
      harnessInstalling: work.harnessInstalling,
      systemdCgroupKill: work.systemdCgroupKill === true,
    }
  } catch (error) {
    // The lists below do not know background terminals, so only a host too old for the request
    // is asked for them.
    if (errorCode(error) !== 'unknown_method') return { ok: false }
  }
  try {
    const [sessions, terminals] = await Promise.all([
      hostAt(host.id, 'sessions.list', {}),
      host.connection.terminal === true ? terminalsAt(host.id, 'terminals.list', {}) : [],
    ])
    return {
      ok: true,
      sessions: sessions.filter(isBusySession),
      terminals: terminals.filter(isBusyTerminal),
      systemdCgroupKill: false,
    }
  } catch {
    return { ok: false }
  }
}

/** Reads what runs on a host, trying a failed read again briefly. */
export async function checkRunningWork<T extends { ok: boolean }>(
  read: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const work = await read()
    if (work.ok || attempt >= WORK_CHECK_ATTEMPTS) return work
    await new Promise((resolve) => setTimeout(resolve, WORK_CHECK_RETRY_MS))
  }
}
