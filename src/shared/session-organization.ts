// How a session is organized in the sidebar's status arrangement: settled or active. The host owns
// the state; clients project it and ask the host to change it.

import type { SessionPinScope } from './pin-types'
import { SESSION_ORGANIZATION_FEATURE } from './remote/protocol'

/** A session's place in the sidebar that the user chooses: pinned, settled, or neither. */
export interface SessionOrganizationContract {
  'sessions.pin': {
    params: { sessionId: string; pinned: boolean; scope?: SessionPinScope }
    result: void
  }
  /** Settles a top-level session of the user's, or makes it active again. */
  'sessions.settle': {
    /** `expectedRevision`: the revision the caller saw; refused as stale once it moved on. */
    params: { sessionId: string; settled: boolean; expectedRevision?: number }
    result: SessionOrganizationReceipt
  }
  /** Puts back what `operationId` changed, while nothing has changed the session since. */
  'sessions.undoOrganization': {
    params: { sessionId: string; operationId: string; expectedRevision: number }
    result: SessionOrganizationReceipt
  }
}

export const SESSION_ORGANIZATION_METHODS = [
  'sessions.pin',
  'sessions.settle',
  'sessions.undoOrganization',
] as const satisfies readonly (keyof SessionOrganizationContract)[]

/** What a session's summary says of its organization. */
export interface SessionOrganizationSummary {
  /** When the user settled it, which folds it away in the sidebar by status; absent on older hosts. */
  settledAt?: number | null
  /** Counts the changes of its settled and pinned state, which an undo names. */
  organizationRevision?: number
}

/** What the host says after a session's organization changed, or was asked to and stayed. */
export interface SessionOrganizationReceipt {
  sessionId: string
  /** The session's organization revision after the call; an undo must name it. */
  revision: number
  settledAt: number | null
  pinnedAt: number | null
  /** Names the change for `sessions.undoOrganization`; null when nothing changed. */
  operationId: string | null
}

/** Why the host turns a settle down, as `HostError.data.reason`. */
export type SettleRefusal = 'not-eligible' | 'archived' | 'waiting' | 'running'

/** The organization fields a session record keeps; every one is absent while it is active. */
export interface SessionOrganizationFields {
  settledAt?: number
  organizationRevision?: number
}

// As the stored session list reads its times, so a pin or archive at 0 counts here too.
const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * The organization fields of a stored session record, dropped where they cannot hold: on a
 * sub-session, a session the user did not start, an archived or a pinned one.
 */
export function parseSessionOrganization(item: {
  settledAt?: unknown
  organizationRevision?: unknown
  origin: string
  parentId: unknown
  archivedAt?: unknown
  pinnedAt?: unknown
  side?: unknown
}): SessionOrganizationFields {
  const revision = item.organizationRevision
  const kept: SessionOrganizationFields =
    Number.isSafeInteger(revision) && (revision as number) > 0
      ? { organizationRevision: revision as number }
      : {}
  const settleable =
    item.origin === 'user' &&
    (item.parentId === null || item.parentId === undefined) &&
    !isTime(item.archivedAt) &&
    !isTime(item.pinnedAt) &&
    item.side == null
  if (settleable && isTime(item.settledAt)) kept.settledAt = item.settledAt
  return kept
}

/** The summary fields a session can be settled on; the host checks the rest. */
export type SettleCandidate = {
  parentId: string | null
  origin: string
  archivedAt: number | null
  side?: unknown
}

/** Whether a session is of the kind that can be settled: the user's own, top-level, open. */
export function supportsSettle(summary: SettleCandidate): boolean {
  return (
    summary.parentId === null &&
    summary.origin === 'user' &&
    summary.archivedAt == null &&
    summary.side == null
  )
}

/** Whether a summary says its session is settled; older hosts never do. */
export function isSettled(summary: { settledAt?: number | null }): boolean {
  return summary.settledAt != null
}

export interface OrganizationCapabilityInput {
  isWeb: boolean
  hostId: string | null
  webOnline?: boolean
  webFeatures?: readonly string[] | null
  remoteHosts?:
    readonly { id: string; online: boolean; features?: readonly string[] | null }[] | null
}

/**
 * Whether `hostId` settles sessions: the desktop's own host always does, a host reached over the
 * network only while online and when its welcome names `SESSION_ORGANIZATION_FEATURE`.
 */
export function hostAdvertisesSessionOrganization(input: OrganizationCapabilityInput): boolean {
  if (input.hostId === null) {
    if (!input.isWeb) return true
    return (
      input.webOnline === true && input.webFeatures?.includes(SESSION_ORGANIZATION_FEATURE) === true
    )
  }
  const match = input.remoteHosts?.find((host) => host.id === input.hostId)
  return match?.online === true && match.features?.includes(SESSION_ORGANIZATION_FEATURE) === true
}
