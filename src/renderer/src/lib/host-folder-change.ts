// What a host says about a change of a project's folder, as the window uses it.

import type { HostMethod } from '@shared/agent-host'
import type { ProjectOpenCheck } from '@shared/project-move'
import { hostOfPath, onHost } from './host-paths'

/** Names the folders of a check or a change the way the window names those of that host. */
function qualifyFolder(hostId: string, value: unknown): void {
  const record = value as { path?: unknown; to?: unknown } | null | undefined
  if (!record) return
  if (typeof record.path === 'string' && hostOfPath(record.path) === null) {
    record.path = onHost(hostId, record.path)
  }
  if (typeof record.to === 'string' && hostOfPath(record.to) === null) {
    record.to = onHost(hostId, record.to)
  }
}

export function qualifyFolderChange(hostId: string, value: unknown): void {
  const { current, last } = (value ?? {}) as { current?: unknown; last?: unknown }
  for (const change of [current, last]) qualifyFolder(hostId, change)
}

/** The same for the answer of any request about a project's folder; others are left alone. */
export function qualifyFolderAnswer(hostId: string, method: HostMethod, result: unknown): void {
  if (method === 'projects.checkFolder') qualifyFolder(hostId, result)
  if (method === 'projects.checkOpen') {
    const { lost } = result as ProjectOpenCheck
    qualifyFolder(hostId, lost)
    qualifyFolder(hostId, lost?.check)
  }
  if (method === 'projects.changeFolder' || method === 'projects.folderChange') {
    qualifyFolderChange(hostId, result)
  }
}

/** What this computer's host said on why it stays down; null when it could not say. */
export function hostDownReason(error: unknown): string | null {
  const data = (error as { data?: { reason?: unknown } } | null)?.data
  return typeof data?.reason === 'string' ? data.reason : null
}
