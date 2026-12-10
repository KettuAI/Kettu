import type { SessionSummary } from '@shared/agent-host'

export type ArchivableSession = Pick<SessionSummary, 'status' | 'parentId' | 'origin'> & {
  archivedAt?: number | null
  workPending?: boolean
  stillRunning?: SessionSummary['stillRunning']
  /** True when a Bot work session's linked BotRequest is still active (running/waiting_user). */
  activeBotRequest?: boolean
}

/**
 * Whether a Bot work session is currently running, starting, awaiting permission, holding active
 * sub-work/background work, or linked to an active BotRequest.
 */
export function isBotWorkSessionActive(
  summary: Pick<SessionSummary, 'status' | 'origin'> & {
    workPending?: boolean
    stillRunning?: SessionSummary['stillRunning']
    activeBotRequest?: boolean
  },
): boolean {
  if (summary.origin !== 'bot_work') return false
  if (
    summary.status === 'starting' ||
    summary.status === 'running' ||
    summary.status === 'awaiting_permission'
  ) {
    return true
  }
  if (summary.workPending === true || summary.stillRunning != null) return true
  if (summary.activeBotRequest === true) return true
  return false
}

/**
 * Whether a session can be archived from user-facing menus.
 * Ordinary sessions and ordinary sub-sessions can be archived individually or in bulk, while
 * subagent, bot_main, task, running/active or nested bot_work, and already-archived sessions stay out.
 */
export function canArchiveSession(summary: ArchivableSession): boolean {
  if (summary.archivedAt != null) return false
  if (summary.origin === 'subagent' || summary.origin === 'bot_main' || summary.origin === 'task') {
    return false
  }
  if (summary.origin === 'bot_work') {
    return !isBotWorkSessionActive(summary) && summary.parentId === null
  }
  return true
}

/**
 * Top-level targets in a multi-session action: drops any session whose ancestor is also in `ids`,
 * since acting on an ancestor already covers its descendants on the host.
 */
export function rootSessionIds(
  ids: readonly string[],
  byId: Readonly<Record<string, Pick<SessionSummary, 'parentId'>>>,
): string[] {
  const picked = new Set(ids)
  return [...picked].filter((id) => {
    const seen = new Set<string>([id])
    let parentId = byId[id]?.parentId ?? null
    while (parentId && !seen.has(parentId)) {
      if (picked.has(parentId)) return false
      seen.add(parentId)
      parentId = byId[parentId]?.parentId ?? null
    }
    return true
  })
}

/**
 * Groups `ids` into waves from deepest descendants to shallowest ancestors when a selection
 * contains both an ancestor and its descendant, so archiving alone marks selected children
 * archived before their parent computes unselected sub-sessions to leave behind.
 */
export function archiveWavesForAlone(
  ids: readonly string[],
  byId: Readonly<Record<string, Pick<SessionSummary, 'parentId'>>>,
): string[][] {
  const unique = [...new Set(ids)]
  if (unique.length <= 1) return unique.length === 0 ? [] : [unique]
  const picked = new Set(unique)
  const waves = new Map<number, string[]>()
  let maxDepth = 0
  for (const id of unique) {
    let depth = 0
    const seen = new Set<string>([id])
    let parentId = byId[id]?.parentId ?? null
    while (parentId && !seen.has(parentId)) {
      if (picked.has(parentId)) depth += 1
      seen.add(parentId)
      parentId = byId[parentId]?.parentId ?? null
    }
    if (depth > maxDepth) maxDepth = depth
    const bucket = waves.get(depth)
    if (bucket) bucket.push(id)
    else waves.set(depth, [id])
  }
  const out: string[][] = []
  for (let depth = maxDepth; depth >= 0; depth -= 1) {
    const wave = waves.get(depth)
    if (wave && wave.length > 0) out.push(wave)
  }
  return out
}
