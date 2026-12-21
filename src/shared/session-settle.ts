// Pure contracts and helpers for manual session settling (`settledAt`).

import type { SessionSummary } from './agent-host'
import { SESSION_SETTLE_FEATURE } from './remote/protocol'

export interface HostSessionSettleCapabilityInput {
  isWeb: boolean
  hostId: string | null
  webOnline?: boolean
  webFeatures?: readonly string[] | null
  remoteHosts?:
    | readonly {
        id: string
        online: boolean
        features?: readonly string[] | null
      }[]
    | null
}

/**
 * Whether `hostId` advertises `SESSION_SETTLE_FEATURE` (the local desktop host always does;
 * paired remote hosts and web-connected hosts require the welcome feature flag so older hosts
 * hide the settle action cleanly).
 */
export function hostAdvertisesSessionSettle(input: HostSessionSettleCapabilityInput): boolean {
  if (input.hostId === null) {
    if (!input.isWeb) return true
    return input.webOnline === true && input.webFeatures?.includes(SESSION_SETTLE_FEATURE) === true
  }
  const match = input.remoteHosts?.find((host) => host.id === input.hostId)
  return match?.online === true && match.features?.includes(SESSION_SETTLE_FEATURE) === true
}

/** Whether a session summary is currently settled. */
export function isSessionSettled(summary: Pick<SessionSummary, 'settledAt'>): boolean {
  return summary.settledAt != null
}

export type SettleApprovalSummary = Pick<
  SessionSummary,
  'status' | 'attention' | 'permissionCount' | 'archivedAt'
>

/** Whether a single session summary is waiting for user approval. */
export function isSessionWaitingForApproval(summary: SettleApprovalSummary): boolean {
  if (summary.archivedAt != null) return false
  return (
    summary.status === 'awaiting_permission' ||
    summary.attention === 'permission' ||
    summary.permissionCount > 0
  )
}

/** Whether `sessionId` or any non-archived descendant in `byId` is waiting for user approval. */
export function isSessionTreeWaitingForApproval(
  byId: Readonly<Record<string, SettleApprovalSummary & Pick<SessionSummary, 'id' | 'parentId'>>>,
  sessionId: string,
): boolean {
  const root = byId[sessionId]
  if (!root || root.archivedAt != null) return false
  if (isSessionWaitingForApproval(root)) return true

  const childrenByParent = new Map<string, string[]>()
  for (const summary of Object.values(byId)) {
    if (summary.archivedAt != null || !summary.parentId) continue
    let list = childrenByParent.get(summary.parentId)
    if (!list) childrenByParent.set(summary.parentId, (list = []))
    list.push(summary.id)
  }

  const seen = new Set<string>([sessionId])
  const stack = [...(childrenByParent.get(sessionId) ?? [])]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const entry = byId[id]
    if (!entry || entry.archivedAt != null) continue
    if (isSessionWaitingForApproval(entry)) return true
    for (const childId of childrenByParent.get(id) ?? []) {
      if (!seen.has(childId)) stack.push(childId)
    }
  }
  return false
}

export type SettleEligibleSummary = Pick<SessionSummary, 'parentId' | 'origin'> & {
  archivedAt?: number | null
  settledAt?: number | null
}

/**
 * Whether a session belongs to the settleable top-level project/No-project session class.
 * Sub-sessions, subagents, routine runs, workflow task steps, and Bot sessions stay excluded.
 */
export function supportsSessionSettle(summary: SettleEligibleSummary): boolean {
  if (summary.archivedAt != null) return false
  return summary.parentId === null && summary.origin === 'user'
}

/**
 * Whether a session can be settled right now (eligible and not waiting for approval).
 * Unsettling an already-settled session is always allowed once `supportsSessionSettle` holds.
 */
export function canSettleSession(summary: SettleEligibleSummary & SettleApprovalSummary): boolean {
  if (!supportsSessionSettle(summary)) return false
  if (isSessionSettled(summary)) return true
  return !isSessionWaitingForApproval(summary)
}

export type SettledPartitionRow<
  TSummary extends Pick<SessionSummary, 'id' | 'settledAt' | 'updatedAt'> = Pick<
    SessionSummary,
    'id' | 'settledAt' | 'updatedAt'
  >,
> =
  | { kind: 'session'; id: string; node: { summary: TSummary } }
  | { kind: 'task' | 'bot-work' | 'routine'; id: string }

/**
 * Splits a project or No-project group's rows into active rows (subject to sorting, active-first,
 * and the 5-row truncation limit) and settled rows (folded into the trailing `Settled N` row,
 * ordered most recently settled first).
 */
export function partitionSettledRows<TRow extends SettledPartitionRow>(
  rows: readonly TRow[],
): {
  activeRows: TRow[]
  settledRows: Extract<TRow, { kind: 'session' }>[]
} {
  const activeRows: TRow[] = []
  const settledRows: Extract<TRow, { kind: 'session' }>[] = []
  for (const row of rows) {
    if (row.kind === 'session' && row.node.summary.settledAt != null) {
      settledRows.push(row as Extract<TRow, { kind: 'session' }>)
    } else {
      activeRows.push(row)
    }
  }
  if (settledRows.length > 1) {
    settledRows.sort(
      (a, b) =>
        (b.node.summary.settledAt ?? 0) - (a.node.summary.settledAt ?? 0) ||
        b.node.summary.updatedAt - a.node.summary.updatedAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  }
  return { activeRows, settledRows }
}

/** Validates a persisted per-project settled-expanded map, keeping only `true` entries. */
export function readExpandedSettled(value: unknown): Record<string, true> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, true> = {}
  for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
    if (key.length > 0 && flag === true) out[key] = true
  }
  return out
}

/** Formats the trailing metadata caption for a session or conversation hit in Global Search. */
export function formatSearchSessionTrailing(params: {
  age: string
  archived: boolean
  settled: boolean
  archivedTag: string
  settledTag: string
}): string {
  if (params.archived) return `${params.archivedTag} \u00b7 ${params.age}`
  if (params.settled) return `${params.settledTag} \u00b7 ${params.age}`
  return params.age
}
