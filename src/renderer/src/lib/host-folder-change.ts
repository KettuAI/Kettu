// What a host says about a change of a project's folder, as the window uses it.

import { hostOfPath, onHost } from './host-paths'

/** Names both folders of a change the way the window names those of that host. */
export function qualifyFolderChange(hostId: string, value: unknown): void {
  const { current, last } = (value ?? {}) as { current?: unknown; last?: unknown }
  for (const change of [current, last]) {
    const record = change as { path?: unknown; to?: unknown } | null | undefined
    if (!record) continue
    if (typeof record.path === 'string' && hostOfPath(record.path) === null) {
      record.path = onHost(hostId, record.path)
    }
    if (typeof record.to === 'string' && hostOfPath(record.to) === null) {
      record.to = onHost(hostId, record.to)
    }
  }
}

/** What this computer's host said on why it stays down; null when it could not say. */
export function hostDownReason(error: unknown): string | null {
  const data = (error as { data?: { reason?: unknown } } | null)?.data
  return typeof data?.reason === 'string' ? data.reason : null
}
