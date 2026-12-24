// What the sidebar's Bot groups can be made to do. A row can stand for the groups of one name on
// several computers: a change goes to each, and any that did not take it is named.

import { create } from 'zustand'
import {
  botGroupKey,
  botGroupNamed,
  changeBotGroupParts,
  type BotGroup,
  type BotGroupPart,
  type BotGroupPartsResult,
  type BotGroupRow,
} from '@shared/bot-groups'
import type { BotView } from '@shared/bots'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  botGroupsOf,
  changeBotGroups,
  createBotGroup,
  pinBotGroup,
  putBotInGroupNamed,
  reorderBotGroups,
  useBotGroupsStore,
} from '@renderer/stores/bot-groups'
import { awayHosts, resolveHostLabel } from '@renderer/stores/hosts'
import { hostSupportsSidebarPins, useProjectsStore } from '@renderer/stores/projects'
import { expandPinnedGroup, useViewStore } from '@renderer/stores/view'

export function warnOf(error: unknown): void {
  toast(errorMessage(error), undefined, { tone: 'warning' })
}

interface NewBotGroup {
  hostId: string | null
  /** The Bot that goes into the group right away. */
  bot: Pick<BotView, 'id' | 'name'> | null
  /** Asked for in the merged list, where a name the computer has already is the same group. */
  merged: boolean
}

/** The group being named; `target` stays while the dialog closes. */
export const useNewBotGroup = create<{ open: boolean; target: NewBotGroup | null }>()(() => ({
  open: false,
  target: null,
}))

export function openNewBotGroup(target: NewBotGroup): void {
  useNewBotGroup.setState({ open: true, target })
}

/** Unfolds the groups of one name on every computer, as one row can stand for all of them. */
function unfoldGroupsNamed(name: string): void {
  const parts = Object.keys(useBotGroupsStore.getState().byHost).flatMap((key): BotGroupPart[] => {
    const hostId = key || null
    const group = botGroupNamed(botGroupsOf(hostId), name)
    return group ? [{ hostId, groupId: group.id }] : []
  })
  if (parts.some(isCollapsed)) setBotGroupCollapsed(parts, false)
}

/**
 * Puts a Bot just made into its group, unfolded so the Bot is seen there, and says so when only
 * that part failed.
 */
export function fileNewBot(
  hostId: string | null,
  bot: Pick<BotView, 'id' | 'name'>,
  group: string,
): void {
  putBotInGroupNamed(hostId, bot.id, group).then(
    () => unfoldGroupsNamed(group),
    (error: unknown) =>
      toast(
        i18n.t('bots:sidebar.groups.fileFailed', {
          bot: bot.name,
          group,
          error: errorMessage(error),
        }),
        undefined,
        { tone: 'warning' },
      ),
  )
}

/** Makes a change on every computer of a row, leaving out at once those that are offline. */
function onEach<T>(
  parts: readonly BotGroupPart[],
  change: (part: BotGroupPart) => Promise<T>,
): Promise<BotGroupPartsResult<T>> {
  const away = new Set<string | null>(awayHosts())
  return changeBotGroupParts(parts, async (part) => {
    if (away.has(part.hostId)) throw new Error(i18n.t('bots:sidebar.groups.offline'))
    return change(part)
  })
}

/** The computers a change did not reach, named one after another. */
function namesOf(failed: readonly { part: BotGroupPart }[]): string {
  const names = new Set(failed.map(({ part }) => resolveHostLabel(part.hostId)))
  return new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(names)
}

/** Says why nothing changed: the computer's own words, or for several, which ones they are. */
function warnUnchanged(row: BotGroupRow, failed: BotGroupPartsResult<unknown>['failed']): void {
  if (row.parts.length === 1) {
    warnOf(failed[0]?.error)
    return
  }
  toast(
    i18n.t('bots:sidebar.groups.unchanged', { name: row.name, hosts: namesOf(failed) }),
    undefined,
    { tone: 'warning', description: errorMessage(failed[0]?.error) },
  )
}

export async function renameBotGroup(row: BotGroupRow, name: string): Promise<void> {
  const { done, failed } = await onEach<BotGroup>(row.parts, ({ hostId, groupId }) =>
    changeBotGroups(
      hostId,
      (state) => ({
        ...state,
        groups: state.groups.map((group) => (group.id === groupId ? { ...group, name } : group)),
      }),
      () => hostAt(hostId, 'bots.renameGroup', { id: groupId, name }),
    ),
  )
  if (failed.length === 0) return
  if (done.length === 0) {
    warnUnchanged(row, failed)
    return
  }
  toast(i18n.t('bots:sidebar.groups.renamedPartly', { name, hosts: namesOf(failed) }), undefined, {
    tone: 'warning',
  })
}

/** One computer's group as it was, to make it again on Undo. */
interface DissolvedBotGroup {
  name: string
  botIds: string[]
  /** The order of the computer's groups, this one's old id among them. */
  order: string[]
  collapsed: boolean
  pinned: boolean
}

function isCollapsed(part: BotGroupPart): boolean {
  return useViewStore.getState().collapsedProjects[botGroupKey(part)] === true
}

/** Folds or unfolds the groups behind a row together. */
export function setBotGroupCollapsed(parts: readonly BotGroupPart[], collapsed: boolean): void {
  useViewStore.setState((state) => {
    const collapsedProjects = { ...state.collapsedProjects }
    for (const part of parts) {
      if (collapsed) collapsedProjects[botGroupKey(part)] = true
      else delete collapsedProjects[botGroupKey(part)]
    }
    return { collapsedProjects }
  })
}

async function dissolvePart(part: BotGroupPart): Promise<DissolvedBotGroup> {
  const { hostId, groupId } = part
  const state = botGroupsOf(hostId) ?? { groups: [], members: {} }
  const target = state.groups.find((group) => group.id === groupId)
  const before: DissolvedBotGroup = {
    name: target?.name ?? '',
    botIds: Object.keys(state.members).filter((botId) => state.members[botId] === groupId),
    order: state.groups.map((group) => group.id),
    collapsed: isCollapsed(part),
    pinned: target?.pinnedAt != null,
  }
  await changeBotGroups(
    hostId,
    (current) => ({
      ...current,
      groups: current.groups.filter((group) => group.id !== groupId),
      members: Object.fromEntries(
        Object.entries(current.members).filter(([, memberOf]) => memberOf !== groupId),
      ),
    }),
    () => hostAt(hostId, 'bots.deleteGroup', { id: groupId }),
  )
  setBotGroupCollapsed([part], false)
  return before
}

/** Undo: the group again where it was, with the Bots that went into no other one meanwhile. */
async function restorePart(
  { hostId, groupId }: BotGroupPart,
  { name, botIds, order, collapsed, pinned }: DissolvedBotGroup,
): Promise<void> {
  const members = botGroupsOf(hostId)?.members ?? {}
  const free = botIds.filter((botId) => members[botId] === undefined)
  const { id } = await createBotGroup(hostId, name, free)
  if (pinned) await pinBotGroup(hostId, id, true)
  const part = { hostId, groupId: id }
  if (collapsed) setBotGroupCollapsed([part], true)
  const oldKey = botGroupKey({ hostId, groupId })
  useViewStore.setState((state) => ({
    globalBotGroupOrder: state.globalBotGroupOrder.map((key) =>
      key === oldKey ? botGroupKey(part) : key,
    ),
  }))
  if (order.at(-1) !== groupId) {
    await reorderBotGroups(
      hostId,
      order.map((item) => (item === groupId ? id : item)),
    )
  }
}

/** Dissolves a row at once. Its Bots stay; Undo makes the group again on each computer it left. */
export async function dissolveBotGroup(row: BotGroupRow): Promise<void> {
  const { done, failed } = await onEach(row.parts, dissolvePart)
  if (done.length === 0) {
    warnUnchanged(row, failed)
    return
  }
  const undo = async () => {
    const restored = await changeBotGroupParts(
      done.map(({ part }) => part),
      (part) => restorePart(part, done.find((item) => item.part === part)!.value),
    )
    if (restored.failed.length === 0) return
    toast(
      i18n.t('bots:sidebar.groups.restoreFailed', {
        name: row.name,
        hosts: namesOf(restored.failed),
      }),
      undefined,
      { tone: 'warning', description: errorMessage(restored.failed[0]?.error) },
    )
  }
  toast(
    failed.length === 0
      ? i18n.t('sidebar:projectGroup.dissolved', { name: row.name })
      : i18n.t('bots:sidebar.groups.dissolvedPartly', { name: row.name, hosts: namesOf(failed) }),
    { label: i18n.t('sidebar:row.undo'), onClick: () => void undo() },
    failed.length === 0 ? undefined : { tone: 'warning' },
  )
}

/** Pins or unpins every supported computer's part of a Bot group row. */
export async function pinBotGroupRow(row: BotGroupRow, pinned: boolean): Promise<void> {
  const noProjects = useProjectsStore.getState().noProjects
  const supportedParts = row.parts.filter((part) =>
    hostSupportsSidebarPins(noProjects, part.hostId),
  )
  if (supportedParts.length === 0) return
  const { done, failed } = await onEach(supportedParts, ({ hostId, groupId }) =>
    pinBotGroup(hostId, groupId, pinned),
  )
  if (done.length > 0 && pinned) expandPinnedGroup()
  if (failed.length > 0 && done.length === 0) warnUnchanged(row, failed)
}
