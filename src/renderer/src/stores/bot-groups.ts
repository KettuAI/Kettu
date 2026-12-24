// The sidebar's Bot groups of this computer and of every host, each kept where its Bots live. The
// last ones heard of are remembered, so the Bots come up in their groups at launch and stay in them
// while their host is offline.

import { create } from 'zustand'
import type { HostPinScope } from '@shared/agent-host'
import {
  botGroupNamed,
  botGroupPartOn,
  parseBotGroups,
  type BotGroup,
  type BotGroupRow,
  type BotGroupsState,
  type BotPin,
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

type Change = (state: BotGroupsState) => BotGroupsState

/** A change shown before its host answered; `told` once the host told of its groups meanwhile. */
interface PendingChange {
  apply: Change
  told: boolean
}

/** What each host last told, by host id: all that is remembered, and what the changes show over. */
const hostStates = new Map(Object.entries(remembered()))
/** The changes each host has not answered yet, in the order they were made. */
const pending = new Map<string, PendingChange[]>()
/** The read each host is in, with what changed there meanwhile. */
const loads = new Map<string, { changes: Change[] }>()

export const useBotGroupsStore = create<BotGroupsStore>(() => ({
  byHost: Object.fromEntries(hostStates),
}))

export function botGroupsOf(hostId: string | null): BotGroupsState | undefined {
  return useBotGroupsStore.getState().byHost[hostId ?? '']
}

/** Returns the pin record of `botId` on `hostId`, if pinned. */
export function botPinOf(
  byHost: Readonly<Record<string, BotGroupsState>>,
  hostId: string | null,
  botId: string,
): BotPin | undefined {
  return byHost[hostId ?? '']?.pins?.[rawBotId(botId)]
}

function show(key: string): void {
  const state = hostStates.get(key)
  const changes = pending.get(key) ?? []
  useBotGroupsStore.setState(({ byHost }) => {
    const next = { ...byHost }
    if (state) next[key] = changes.reduce((shown, { apply }) => apply(shown), state)
    else delete next[key]
    return { byHost: next }
  })
}

function tell(key: string, state: BotGroupsState | undefined): void {
  if (state) hostStates.set(key, state)
  else hostStates.delete(key)
  writeJson(
    KEY,
    Object.fromEntries(
      [...hostStates].filter(
        ([, { groups, pins }]) => groups.length > 0 || (pins && Object.keys(pins).length > 0),
      ),
    ),
  )
  show(key)
}

/** Takes a host's groups as it tells of them; undefined forgets the host's. */
export function receiveBotGroups(hostId: string | null, state: BotGroupsState | undefined): void {
  const key = hostId ?? ''
  if (state) loads.get(key)?.changes.push(() => state)
  else loads.delete(key)
  for (const change of pending.get(key) ?? []) change.told = true
  tell(key, state)
}

/** Takes a change the host made, for when its answer comes before its event. */
function receiveChange(key: string, apply: Change): void {
  loads.get(key)?.changes.push(apply)
  const state = hostStates.get(key)
  if (state) tell(key, apply(state))
}

/** Reads a host's groups. One from before Bot groups has no such call, and offers none. */
export async function loadBotGroups(hostId: string | null): Promise<void> {
  const key = hostId ?? ''
  const load = { changes: [] as Change[] }
  loads.set(key, load)
  try {
    const state = parseBotGroups(await hostAt(hostId, 'bots.groups', undefined))
    if (loads.get(key) !== load) return
    tell(
      key,
      load.changes.reduce((read, apply) => apply(read), state),
    )
  } catch (error) {
    // After any other failure the host's next connection reads them.
    if (errorCode(error) === 'unknown_method' && loads.get(key) === load) tell(key, undefined)
  } finally {
    if (loads.get(key) === load) loads.delete(key)
  }
}

/** Shows a change at once, and takes back only that one when the host refuses it. */
export async function changeBotGroups<T>(
  hostId: string | null,
  next: Change,
  request: () => Promise<T>,
): Promise<T> {
  const key = hostId ?? ''
  const change: PendingChange = { apply: next, told: false }
  pending.set(key, [...(pending.get(key) ?? []), change])
  show(key)
  const settle = () =>
    pending.set(
      key,
      (pending.get(key) ?? []).filter((item) => item !== change),
    )
  try {
    const answer = await request()
    settle()
    // What the host told since has the change in it already, and maybe later ones.
    if (change.told) show(key)
    else receiveChange(key, next)
    return answer
  } catch (error) {
    settle()
    show(key)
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
  // The host tells of the new group itself; this only covers the answer coming first.
  receiveChange(hostId ?? '', (state) =>
    state.groups.some((item) => item.id === group.id)
      ? state
      : {
          ...state,
          groups: [...state.groups, group],
          members: {
            ...state.members,
            ...Object.fromEntries(botIds.map((botId) => [rawBotId(botId), group.id])),
          },
        },
  )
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

/** Pins or unpins a Bot on its host (`scope: 'global'` = on its computer, `'sidebar'` = globally). */
export function pinBot(
  hostId: string | null,
  botId: string,
  pinned: boolean,
  scope?: HostPinScope,
): Promise<void> {
  const rawId = rawBotId(botId)
  return changeBotGroups(
    hostId,
    (state) => {
      const pins = { ...(state.pins ?? {}) }
      if (!pinned) {
        delete pins[rawId]
      } else {
        const prev = pins[rawId]
        const nextScope = scope === 'sidebar' ? ('sidebar' as const) : undefined
        const unchanged = prev !== undefined && prev.pinScope === nextScope
        pins[rawId] = {
          pinnedAt: unchanged ? prev.pinnedAt : Date.now(),
          ...(nextScope === 'sidebar' ? { pinScope: 'sidebar' } : {}),
        }
      }
      if (Object.keys(pins).length === 0) {
        const next = { ...state }
        delete next.pins
        return next
      }
      return { ...state, pins }
    },
    () =>
      hostAt(
        hostId,
        'bots.pin',
        pinned && scope !== undefined ? { botId, pinned, scope } : { botId, pinned },
      ),
  )
}

/** Pins or unpins one computer's Bot group (always in the top Pinned section). */
export function pinBotGroup(hostId: string | null, id: string, pinned: boolean): Promise<BotGroup> {
  return changeBotGroups(
    hostId,
    (state) => ({
      ...state,
      groups: state.groups.map((group) => {
        if (group.id !== id) return group
        if (!pinned) {
          const next = { ...group }
          delete next.pinnedAt
          return next
        }
        return { ...group, pinnedAt: group.pinnedAt ?? Date.now() }
      }),
    }),
    () => hostAt(hostId, 'bots.pinGroup', { id, pinned }),
  )
}
