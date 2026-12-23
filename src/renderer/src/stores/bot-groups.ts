// The sidebar's Bot groups of this computer and of every host, each kept where its Bots live. The
// last ones heard of are remembered, so the Bots come up in their groups at launch and stay in them
// while their host is offline.

import { create } from 'zustand'
import {
  botGroupNamed,
  botGroupPartOn,
  parseBotGroups,
  type BotGroup,
  type BotGroupRow,
  type BotGroupsState,
} from '@shared/bot-groups'
import { normalizeReorderedGroups } from '@shared/project-groups'
import { errorCode, hostAt, rawBotId } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'

const KEY = 'kettu.botGroups'

interface BotGroupsStore {
  /** By host id, '' being this computer; a host that cannot group Bots has none. */
  byHost: Record<string, BotGroupsState>
}

function remembered(): Record<string, BotGroupsState> {
  const saved = readJson<unknown>(KEY, null)
  if (typeof saved !== 'object' || saved === null) return {}
  return Object.fromEntries(
    Object.entries(saved).map(([hostId, state]) => [hostId, parseBotGroups(state)]),
  )
}

export const useBotGroupsStore = create<BotGroupsStore>(() => ({ byHost: remembered() }))

useBotGroupsStore.subscribe(({ byHost }) => {
  const grouped = Object.entries(byHost).filter(([, state]) => state.groups.length > 0)
  writeJson(KEY, Object.fromEntries(grouped))
})

export function botGroupsOf(hostId: string | null): BotGroupsState | undefined {
  return useBotGroupsStore.getState().byHost[hostId ?? '']
}

export function receiveBotGroups(hostId: string | null, state: BotGroupsState | undefined): void {
  useBotGroupsStore.setState(({ byHost }) => {
    const next = { ...byHost }
    if (state) next[hostId ?? ''] = state
    else delete next[hostId ?? '']
    return { byHost: next }
  })
}

/** Reads a host's groups. One from before Bot groups has no such call, and offers none. */
export async function loadBotGroups(hostId: string | null): Promise<void> {
  try {
    receiveBotGroups(hostId, parseBotGroups(await hostAt(hostId, 'bots.groups', undefined)))
  } catch (error) {
    if (errorCode(error) === 'unknown_method') receiveBotGroups(hostId, undefined)
  }
}

/** Shows a change at once, and the host's own state again when the host refuses it. */
export async function changeBotGroups<T>(
  hostId: string | null,
  next: (state: BotGroupsState) => BotGroupsState,
  request: () => Promise<T>,
): Promise<T> {
  const state = botGroupsOf(hostId)
  if (state) receiveBotGroups(hostId, next(state))
  try {
    return await request()
  } catch (error) {
    if (state) receiveBotGroups(hostId, state)
    void loadBotGroups(hostId)
    throw error
  }
}

export async function createBotGroup(
  hostId: string | null,
  name: string,
  botIds: readonly string[] = [],
): Promise<BotGroup> {
  const group = await hostAt(hostId, 'bots.createGroup', { name, botIds: [...botIds] })
  const state = botGroupsOf(hostId)
  // The host tells of the new group itself; this only covers the answer coming first.
  if (state && !state.groups.some((item) => item.id === group.id)) {
    receiveBotGroups(hostId, {
      groups: [...state.groups, group],
      members: {
        ...state.members,
        ...Object.fromEntries(botIds.map((botId) => [rawBotId(botId), group.id])),
      },
    })
  }
  return group
}

export function reorderBotGroups(hostId: string | null, ids: string[]): Promise<BotGroup[]> {
  return changeBotGroups(
    hostId,
    (state) => ({ ...state, groups: normalizeReorderedGroups(state.groups, ids) }),
    () => hostAt(hostId, 'bots.reorderGroups', { ids }),
  )
}

function assign(hostId: string | null, botId: string, groupId: string | null): Promise<void> {
  return changeBotGroups(
    hostId,
    (state) => {
      const members = { ...state.members }
      if (groupId === null) delete members[rawBotId(botId)]
      else members[rawBotId(botId)] = groupId
      return { ...state, members }
    },
    () => hostAt(hostId, 'bots.setGroup', { botId, groupId }),
  )
}

/** Puts a Bot into its own computer's group of that name, made there when there is none yet. */
export async function putBotInGroupNamed(
  hostId: string | null,
  botId: string,
  name: string,
): Promise<void> {
  const group = botGroupNamed(botGroupsOf(hostId), name)
  if (group) await assign(hostId, botId, group.id)
  else await createBotGroup(hostId, name, [botId])
}

/** Moves a Bot into the group a row stands for, or out of its group with null. */
export async function moveBotToGroup(
  hostId: string | null,
  botId: string,
  row: BotGroupRow | null,
): Promise<void> {
  if (!row) return assign(hostId, botId, null)
  const part = botGroupPartOn(row, hostId)
  if (part) return assign(hostId, botId, part.groupId)
  return putBotInGroupNamed(hostId, botId, row.name)
}
