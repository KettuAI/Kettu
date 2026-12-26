// What the index keeps of a side chat beyond what any session has.

import {
  SIDE_PASSAGES,
  type SideAccess,
  type SidePassage,
  type SideSession,
} from '@shared/side-sessions'

export interface SideRecord extends SideSession {
  /** The last entry of the main thread its agent has read, whose later ones the next message brings. */
  seen?: string
  /** The turn of that entry was still running then. */
  open?: true
  /** What its agent was last told it may do. */
  told?: SideAccess
}

const isAccess = (value: unknown): value is SideAccess => value === 'read' || value === 'follow'

const isPlace = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0

function passageOf(value: unknown): SidePassage[] {
  if (typeof value !== 'object' || value === null) return []
  const { entryId, start, end } = value as Record<string, unknown>
  return typeof entryId === 'string' && isPlace(start) && isPlace(end) && start < end
    ? [{ entryId, start, end }]
    : []
}

/** The side chat's part of a stored record; none when it is missing or names no session. */
export function sideRecordOf(value: unknown): { side?: SideRecord } {
  if (typeof value !== 'object' || value === null) return {}
  const side = value as Record<string, unknown>
  if (typeof side.of !== 'string' || side.of === '') return {}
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
      ...(passages.length > 0 ? { passages } : {}),
    },
  }
}
