// What the index keeps of a side chat beyond what any session has.

import {
  SIDE_PASSAGES,
  type SideAccess,
  type SidePassage,
  type SideSession,
} from '@shared/side-sessions'
import { isAgentId, type AgentId, type SessionProviderView } from '@shared/thread'

export interface SideReadSnapshot {
  /** The last entry of the main thread that agent had read. */
  seen?: string
  /** The turn of that entry was still running then. */
  open?: true
  /** What that agent was last told it may do. */
  told?: SideAccess
  /** When that agent last read the main conversation; null before its first question. */
  readAt: number | null
}

export interface SideRecord extends SideSession {
  /** The last entry of the main thread its agent has read, whose later ones the next message brings. */
  seen?: string
  /** The turn of that entry was still running then. */
  open?: true
  /** What its agent was last told it may do. */
  told?: SideAccess
  /** The user explicitly bound a non-main provider on a blank side chat. */
  providerChosen?: true
  /** The user wanted read-only, temporarily downgraded to `ask` on an agent that cannot hold it. */
  wantRead?: true
}

const isAccess = (value: unknown): value is SideAccess =>
  value === 'read' || value === 'ask' || value === 'follow'

const isPlace = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0

export function sideReadOf(value: unknown): { sideRead?: SideReadSnapshot } {
  if (typeof value !== 'object' || value === null) return {}
  const read = value as Record<string, unknown>
  if (read.readAt !== null && !isPlace(read.readAt)) return {}
  return {
    sideRead: {
      ...(typeof read.seen === 'string' ? { seen: read.seen } : {}),
      ...(read.open === true ? { open: true as const } : {}),
      ...(isAccess(read.told) ? { told: read.told } : {}),
      readAt: read.readAt,
    },
  }
}

/** An agent that had a session before another took it over, and its own session for it. */
export interface EarlierAgent {
  agentId: AgentId
  /** Its own session id; empty once it no longer resumes, as in a fork. */
  acpSessionId: string
  configDir?: string
  /**
   * Model API provider the native session ran under; `null` for the agent's official/native
   * provider, and omitted on legacy records written before this field existed.
   */
  provider?: SessionProviderView | null
  /** The takeover entry that ended its turns, so it has seen every entry before it. */
  endedAt: string
  /** In a side chat: how far this agent had read the main conversation before handing over. */
  sideRead?: SideReadSnapshot
}

/** The earlier agents a session lists; one that does not read is dropped, not the session. */
export function earlierOf(
  value: unknown,
  providerOf: (raw: unknown) => { provider?: SessionProviderView },
): { earlier?: EarlierAgent[] } {
  if (!Array.isArray(value)) return {}
  const earlier = value.flatMap((item): EarlierAgent[] => {
    if (typeof item !== 'object' || item === null) return []
    const o = item as Record<string, unknown>
    if (
      !isAgentId(o.agentId) ||
      typeof o.acpSessionId !== 'string' ||
      typeof o.endedAt !== 'string' ||
      o.endedAt === ''
    ) {
      return []
    }
    return [
      {
        agentId: o.agentId,
        acpSessionId: o.acpSessionId,
        ...(typeof o.configDir === 'string' && o.configDir !== ''
          ? { configDir: o.configDir }
          : {}),
        ...(o.provider === null ? { provider: null } : providerOf(o.provider)),
        ...sideReadOf(o.sideRead),
        endedAt: o.endedAt,
      },
    ]
  })
  return earlier.length > 0 ? { earlier } : {}
}

function passageOf(value: unknown): SidePassage[] {
  if (typeof value !== 'object' || value === null) return []
  const { entryId, start, end } = value as Record<string, unknown>
  return typeof entryId === 'string' && isPlace(start) && isPlace(end) && start < end
    ? [{ entryId, start, end }]
    : []
}

/** The side chat's part of a stored record; none when it is missing or names no session. */
export function sideRecordOf(
  value: unknown,
  kept?: unknown,
): { side?: SideRecord; sideKept?: true } {
  if (typeof value !== 'object' || value === null) {
    return kept === true ? { sideKept: true as const } : {}
  }
  const side = value as Record<string, unknown>
  if (typeof side.of !== 'string' || side.of === '') {
    return kept === true ? { sideKept: true as const } : {}
  }
  const passages = Array.isArray(side.passages)
    ? side.passages.flatMap(passageOf).slice(-SIDE_PASSAGES)
    : []
  return {
    side: {
      of: side.of,
      // Whatever this cannot read may change nothing.
      access: isAccess(side.access) ? side.access : 'read',
      readAt: isPlace(side.readAt) ? side.readAt : null,
      ...(typeof side.seen === 'string' ? { seen: side.seen } : {}),
      ...(side.open === true ? { open: true as const } : {}),
      ...(isAccess(side.told) ? { told: side.told } : {}),
      ...(side.providerChosen === true ? { providerChosen: true as const } : {}),
      ...(side.wantRead === true ? { wantRead: true as const } : {}),
      ...(passages.length > 0 ? { passages } : {}),
    },
  }
}
