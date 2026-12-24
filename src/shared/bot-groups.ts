// Sidebar Bot groups: they work as project groups do, and are kept on the computer their Bots live
// on, beside the Bots' definitions rather than in them, so nothing an agent or a plugin reads of a
// Bot changes with its group. A list of several computers' Bots shows the groups of one name as one.

import {
  isValidProjectGroupId,
  normalizeProjectGroupNameKey,
  parseProjectGroups,
  type ProjectGroup,
} from './project-groups'

/** The first version of Kettu whose Bots can be grouped. */
export const BOT_GROUPS_SINCE = '0.1.99'

export type BotGroup = ProjectGroup

/** A Bot's pin entry kept on its home host; omitted `pinScope` means pinned on its computer. */
export interface BotPin {
  pinnedAt: number
  pinScope?: 'sidebar'
}

/** A computer's Bot groups, and which of its Bots are in one or pinned, by the ids it gives them. */
export interface BotGroupsState {
  groups: BotGroup[]
  members: Record<string, string>
  /** Bots pinned on this host, kept beside their definitions; omitted when none are pinned. */
  pins?: Record<string, BotPin>
}

/** Reads kept groups leniently: a Bot whose group is gone is left out, so it shows ungrouped. */
export function parseBotGroups(raw: unknown): BotGroupsState {
  const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const groups = parseProjectGroups(record.groups)
  const ids = new Set(groups.map((group) => group.id))
  const members: Record<string, string> = {}
  if (typeof record.members === 'object' && record.members !== null) {
    for (const [botId, groupId] of Object.entries(record.members)) {
      if (botId === '' || !isValidProjectGroupId(groupId) || !ids.has(groupId)) continue
      members[botId] = groupId
    }
  }
  const pins: Record<string, BotPin> = {}
  if (typeof record.pins === 'object' && record.pins !== null && !Array.isArray(record.pins)) {
    for (const [botId, value] of Object.entries(record.pins as Record<string, unknown>)) {
      if (botId === '' || typeof value !== 'object' || value === null || Array.isArray(value)) {
        continue
      }
      const entry = value as { pinnedAt?: unknown; pinScope?: unknown }
      if (
        typeof entry.pinnedAt !== 'number' ||
        !Number.isFinite(entry.pinnedAt) ||
        entry.pinnedAt < 0
      ) {
        continue
      }
      pins[botId] =
        entry.pinScope === 'sidebar'
          ? { pinnedAt: entry.pinnedAt, pinScope: 'sidebar' }
          : { pinnedAt: entry.pinnedAt }
    }
  }
  return Object.keys(pins).length > 0 ? { groups, members, pins } : { groups, members }
}

/** One computer's group behind a row of the sidebar. */
export interface BotGroupPart {
  hostId: string | null
  groupId: string
}

/** A group as the sidebar lists it: one computer's, or those of one name on several. */
export interface BotGroupRow extends BotGroup {
  parts: BotGroupPart[]
}

export interface HostBotGroups {
  hostId: string | null
  /** Undefined for a computer that has not told of any, or cannot group Bots. */
  state: BotGroupsState | undefined
}

/** The key of one computer's group on this device: its folded state and its place in a list. */
export function botGroupKey({ hostId, groupId }: BotGroupPart): string {
  return `bot-group:${hostId ?? ''}:${groupId}`
}

/**
 * The groups to list for the computers shown. With `merge`, the groups of one name are one row,
 * placed where the user dragged it on this device (`order`, by the keys of its groups), and the
 * rest after them as their computers order them.
 */
export function botGroupRows(
  hosts: readonly HostBotGroups[],
  { merge = false, order = [] }: { merge?: boolean; order?: readonly string[] } = {},
): BotGroupRow[] {
  const rows: BotGroupRow[] = []
  const byName = new Map<string, BotGroupRow>()
  for (const { hostId, state } of hosts) {
    for (const group of [...(state?.groups ?? [])].sort((a, b) => a.order - b.order)) {
      const part = { hostId, groupId: group.id }
      const name = normalizeProjectGroupNameKey(group.name)
      const same = merge ? byName.get(name) : undefined
      if (same) {
        same.parts.push(part)
        if (group.pinnedAt !== undefined) {
          same.pinnedAt =
            same.pinnedAt === undefined ? group.pinnedAt : Math.min(same.pinnedAt, group.pinnedAt)
        }
        continue
      }
      const row: BotGroupRow = {
        id: botGroupKey(part),
        name: group.name,
        order: 0,
        ...(group.pinnedAt !== undefined ? { pinnedAt: group.pinnedAt } : {}),
        parts: [part],
      }
      rows.push(row)
      byName.set(name, row)
    }
  }
  if (merge && order.length > 0) {
    const places = new Map(order.map((key, index) => [key, index]))
    const placeOf = (row: BotGroupRow): number =>
      Math.min(...row.parts.map((part) => places.get(botGroupKey(part)) ?? Infinity))
    const placed = new Map(rows.map((row) => [row, placeOf(row)]))
    rows.sort((a, b) => {
      const left = placed.get(a)!
      const right = placed.get(b)!
      return left === right ? 0 : left - right
    })
  }
  rows.forEach((row, index) => (row.order = index))
  return rows
}

/** The row each group is listed in, by the group's key. */
export function botGroupRowIds(rows: readonly BotGroupRow[]): Map<string, string> {
  return new Map(rows.flatMap((row) => row.parts.map((part) => [botGroupKey(part), row.id])))
}

/** The computer's own group of a row, or null when it has none of that name. */
export function botGroupPartOn(
  row: Pick<BotGroupRow, 'parts'>,
  hostId: string | null,
): BotGroupPart | null {
  return row.parts.find((part) => part.hostId === hostId) ?? null
}

/** The computer's group called `name`, told as the merged list tells names apart. */
export function botGroupNamed(
  state: BotGroupsState | undefined,
  name: string,
): BotGroup | undefined {
  const key = normalizeProjectGroupNameKey(name)
  return state?.groups.find((group) => normalizeProjectGroupNameKey(group.name) === key)
}

export interface BotGroupPartsResult<T> {
  done: { part: BotGroupPart; value: T }[]
  failed: { part: BotGroupPart; error: unknown }[]
}

/**
 * Makes one change to every group behind a row. Each computer answers for itself, so one that
 * fails is told apart from those that changed instead of hiding behind them.
 */
export async function changeBotGroupParts<T>(
  parts: readonly BotGroupPart[],
  change: (part: BotGroupPart) => Promise<T>,
): Promise<BotGroupPartsResult<T>> {
  const settled = await Promise.allSettled(parts.map(async (part) => change(part)))
  const result: BotGroupPartsResult<T> = { done: [], failed: [] }
  settled.forEach((outcome, index) => {
    const part = parts[index]!
    if (outcome.status === 'fulfilled') result.done.push({ part, value: outcome.value })
    else result.failed.push({ part, error: outcome.reason })
  })
  return result
}
