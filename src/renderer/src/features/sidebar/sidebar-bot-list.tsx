// The sidebar's Bots of one computer, or of every one shown: a plain list until there is a group,
// then the groups above the Bots in none, dragged as project groups are.

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { Add01Icon, RoboticIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botGroupKey, type BotGroupRow } from '@shared/bot-groups'
import type { ProjectDropPlan } from '@shared/project-groups'
import { reorderGlobalBotOrder, type GlobalSidebarBotEntry } from '@shared/sidebar-bots'
import { mergePinnedOrder, seedPinnedBotIds } from '@shared/sidebar-pin-model'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotOpenWork, useSidebarOpenWork } from '@renderer/features/bots/use-bot-open-work'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { moveBotToGroup, reorderBotGroups, useBotGroupsStore } from '@renderer/stores/bot-groups'
import { resolveHostLabel } from '@renderer/stores/hosts'
import { hostSupportsSidebarPins, noProjectKey, useProjectsStore } from '@renderer/stores/projects'
import { hostGroup } from '@renderer/stores/sessions'
import {
  openBot,
  openBotEditor,
  setHidePausedBots,
  THIS_COMPUTER,
  useViewStore,
} from '@renderer/stores/view'
import {
  dissolveBotGroup,
  openNewBotGroup,
  renameBotGroup,
  setBotGroupCollapsed,
  warnOf,
} from './bot-group-actions'
import {
  useBotGroupRowOf,
  useBotGroupRows,
  useNewBotGroupHost,
  useNewBotTarget,
} from './bot-group-hooks'
import { BotGroupScopeContext } from './bot-group-scope'
import { BotsFoldState } from './bot-head'
import type { GroupItem, GroupSectionDrag } from './group-drag'
import { GroupSection } from './group-section'
import { GroupedRows } from './grouped-rows'
import { HostPickerMenuItem, NewBotHostPickerButton } from './new-bot-button'
import { useOpenWorkMark } from './open-work-mark'
import { runPinBotGroup } from './pin-actions'
import { RowHostName } from './row-host-name'
import { MenuWhat } from './sidebar-menu-parts'
import { SortableGroup, SortableList } from './sortable-list'

export type RenderBotRow = (
  entry: GlobalSidebarBotEntry,
  handleRef: (element: Element | null) => void,
) => ReactNode

interface BotItem extends GroupItem {
  entry: GlobalSidebarBotEntry
}

/** Keeps the order Bots were dragged into, on this device: of one computer, or of the one list. */
function saveBotOrder(
  hostId: string | null,
  merged: boolean,
  shown: readonly string[],
  from: number,
  to: number,
  seedOrder?: readonly string[],
): void {
  useViewStore.setState((s) => {
    if (merged) {
      return { globalBotOrder: reorderGlobalBotOrder(s.globalBotOrder, shown, from, to, seedOrder) }
    }
    const key = hostId ?? THIS_COMPUTER
    const order = reorderGlobalBotOrder(s.botOrder[key] ?? [], shown, from, to, seedOrder)
    return { botOrder: { ...s.botOrder, [key]: order } }
  })
}

/** Keeps where the merged list's groups were dragged, those of computers not shown last. */
function saveGroupOrder(rows: readonly BotGroupRow[], ids: readonly string[]): void {
  const keys = ids.flatMap(
    (id) => rows.find((row) => row.id === id)?.parts.map((part) => botGroupKey(part)) ?? [],
  )
  useViewStore.setState((s) => ({
    globalBotGroupOrder: [...new Set([...keys, ...s.globalBotGroupOrder])],
  }))
}

export function SidebarBotList({
  entries,
  hostPinnedEntries = [],
  allOrderIds,
  hiddenPausedCount = 0,
  hiddenPausedHoldsCurrent = false,
  hosts,
  away,
  merged = false,
  renderRow,
}: {
  entries: readonly GlobalSidebarBotEntry[]
  /** Computer-pinned Bots (By computer arrangement) rendered above the host's Bot groups. */
  hostPinnedEntries?: readonly GlobalSidebarBotEntry[]
  /** Full unhidden Bot order for preserving hidden paused Bots' slots during drag reorder. */
  allOrderIds?: readonly string[]
  /** Number of paused Bots currently hidden by the "Hide paused Bots" option. */
  hiddenPausedCount?: number
  /** True when the currently open Bot is among the hidden paused Bots. */
  hiddenPausedHoldsCurrent?: boolean
  /** The computers listed; just the one without `merged`. */
  hosts: readonly (string | null)[]
  /** Those of them that are offline. */
  away: readonly string[]
  merged?: boolean
  renderRow: RenderBotRow
}) {
  const { t } = useTranslation('bots')
  const allRows = useBotGroupRows(hosts, merged)
  const rows = useMemo(() => allRows.filter((row) => row.pinnedAt == null), [allRows])
  const scope = useMemo(() => ({ rows: allRows, merged }), [allRows, merged])
  const hostId = hosts[0] ?? null
  const movable = entries.length > 1 && (merged || !entries[0]?.away)
  const localPinnedBotOrder = useProjectsStore(
    (s) => s.noProjects[noProjectKey(null)]?.pinnedBotOrder,
  )
  const handleHostPinnedBotMove = useCallback(
    (from: number, to: number) => {
      const shown = hostPinnedEntries.map((entry) => entry.bot.id)
      const allPinnedBotIds = seedPinnedBotIds(useBotGroupsStore.getState().byHost)
      const next = mergePinnedOrder(localPinnedBotOrder, shown, from, to, allPinnedBotIds)
      if (!next) return
      useProjectsStore
        .getState()
        .setPinnedBotOrder(next)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [hostPinnedEntries, localPinnedBotOrder],
  )
  return (
    <BotGroupScopeContext value={scope}>
      <div className="kettu-bot-list">
        {hostPinnedEntries.length > 0 && (
          <SortableList
            className="kettu-bot-rows"
            dragPinKind="bot"
            onMove={handleHostPinnedBotMove}
            onPress={(id) => openBot(id)}
          >
            {hostPinnedEntries.map((entry, index) => (
              <SortableGroup
                key={entry.bot.id}
                id={entry.bot.id}
                index={index}
                disabled={entry.away}
                host={merged ? hostGroup(entry.hostId) : undefined}
              >
                {(handleRef) => renderRow(entry, handleRef)}
              </SortableGroup>
            ))}
          </SortableList>
        )}
        {rows.length > 0 ? (
          <GroupedBots
            entries={entries}
            allOrderIds={allOrderIds}
            rows={rows}
            hosts={hosts}
            away={away}
            merged={merged}
            renderRow={renderRow}
          />
        ) : (
          entries.length > 0 && (
            <SortableList
              className="kettu-bot-rows"
              dragPinKind="bot"
              onMove={(from, to) =>
                saveBotOrder(
                  hostId,
                  merged,
                  entries.map((entry) => entry.bot.id),
                  from,
                  to,
                  allOrderIds,
                )
              }
              onPress={(id) => openBot(id)}
            >
              {entries.map((entry, index) => (
                <SortableGroup
                  key={entry.bot.id}
                  id={entry.bot.id}
                  index={index}
                  disabled={!movable && !entry.away ? false : !movable}
                  host={merged ? hostGroup(entry.hostId) : undefined}
                >
                  {(handleRef) => renderRow(entry, handleRef)}
                </SortableGroup>
              ))}
            </SortableList>
          )
        )}
        {hiddenPausedCount > 0 && (
          <button
            type="button"
            data-sidebar-row=""
            data-hidden-paused-bots=""
            data-holds-current={hiddenPausedHoldsCurrent || undefined}
            tabIndex={-1}
            title={t('sidebar.showPaused')}
            aria-label={`${t('sidebar.hiddenPaused', { count: hiddenPausedCount })} · ${t('sidebar.showPaused')}`}
            onClick={() => setHidePausedBots(false)}
            className="kettu-bot-hidden-paused"
          >
            <span className="truncate">
              {t('sidebar.hiddenPaused', { count: hiddenPausedCount })}
            </span>
          </button>
        )}
      </div>
    </BotGroupScopeContext>
  )
}

function GroupedBots({
  entries,
  allOrderIds,
  rows,
  hosts,
  away,
  merged,
  renderRow,
}: {
  entries: readonly GlobalSidebarBotEntry[]
  allOrderIds?: readonly string[]
  rows: readonly BotGroupRow[]
  hosts: readonly (string | null)[]
  away: readonly string[]
  merged: boolean
  renderRow: RenderBotRow
}) {
  const hostId = hosts[0] ?? null
  const byHost = useBotGroupsStore((s) => s.byHost)
  const rowOf = useBotGroupRowOf(rows)
  const items = useMemo(
    () =>
      entries.map((entry): BotItem => ({
        path: entry.bot.id,
        name: entry.bot.name,
        groupId: rowOf(entry.hostId, entry.bot.id) ?? null,
        entry,
      })),
    [entries, rowOf],
  )
  const draggable = merged || (hostId === null ? true : !away.includes(hostId))

  // A Bot of a computer that is offline or cannot group Bots still moves among its neighbours.
  const allowDrop = useCallback(
    (path: string, plan: ProjectDropPlan) => {
      const item = items.find(({ path: id }) => id === path)
      if (!item) return false
      if (plan.groupId === (item.groupId ?? null)) return true
      return !item.entry.away && byHost[item.entry.hostId ?? ''] !== undefined
    },
    [byHost, items],
  )

  const moveBot = useCallback(
    (path: string, { before, groupId }: ProjectDropPlan) => {
      const item = items.find(({ path: id }) => id === path)
      if (!item) return
      const shown = items.map(({ path: id }) => id)
      const rest = shown.filter((id) => id !== path)
      const to = before === null ? rest.length : rest.indexOf(before)
      saveBotOrder(hostId, merged, shown, shown.indexOf(path), to, allOrderIds)
      if (groupId === (item.groupId ?? null)) return
      const row = rows.find(({ id }) => id === groupId) ?? null
      moveBotToGroup(item.entry.hostId, path, row).catch(warnOf)
    },
    [allOrderIds, hostId, items, merged, rows],
  )

  const reorderGroups = useCallback(
    (ids: string[]) => {
      if (merged) {
        saveGroupOrder(rows, ids)
        return
      }
      const groupIds = ids.flatMap(
        (id) => rows.find((row) => row.id === id)?.parts.map((part) => part.groupId) ?? [],
      )
      reorderBotGroups(hostId, groupIds).catch(warnOf)
    },
    [hostId, merged, rows],
  )

  return (
    <GroupedRows
      items={items}
      groups={rows}
      canDragItems={draggable}
      canDragGroups={draggable}
      dragPinKind="bot"
      rowSelector=".kettu-bot-row"
      allowDrop={allowDrop}
      onMoveItem={moveBot}
      onReorderGroups={reorderGroups}
      renderSection={(row, sectionItems, drag) => (
        <BotGroupSection
          row={row}
          items={sectionItems}
          hosts={hosts}
          away={row.parts.every((part) => part.hostId !== null && away.includes(part.hostId))}
          merged={merged}
          drag={drag}
          renderItem={(item, handleRef) => renderRow(item.entry, handleRef)}
        />
      )}
      renderItem={(item, handleRef) => renderRow(item.entry, handleRef)}
      renderMark={({ entry: { bot } }) => (
        <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={18} />
      )}
    />
  )
}

function BotGroupSection({
  row,
  items,
  hosts,
  away,
  merged,
  drag,
  renderItem,
}: {
  row: BotGroupRow
  items: readonly BotItem[]
  hosts: readonly (string | null)[]
  away: boolean
  merged: boolean
  drag: GroupSectionDrag
  renderItem: (item: BotItem, handleRef: (element: Element | null) => void) => ReactNode
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const open = useViewStore(
    (s) => !row.parts.some((part) => s.collapsedProjects[botGroupKey(part)]),
  )
  const noProjects = useProjectsStore((s) => s.noProjects)
  const canPinGroup = row.parts.some((part) => hostSupportsSidebarPins(noProjects, part.hostId))
  const firstUnsupportedHost = row.parts.find(
    (part) => !hostSupportsSidebarPins(noProjects, part.hostId),
  )
  const entries = useMemo(() => items.map((item) => item.entry), [items])
  const workBot = useOpenWorkMark((s) =>
    !open && entries.some(({ bot }) => bot.id === s.botId) ? s.botId : null,
  )
  const workBotEntry = workBot ? entries.find(({ bot }) => bot.id === workBot)?.bot : undefined
  const work = useSidebarOpenWork(workBotEntry, useBotOpenWork(workBot ?? '', away))
  const holdsShown = useViewStore(
    ({ main }) => main.kind === 'session' && work.some(({ id }) => id === main.sessionId),
  )
  const partHosts = useMemo(() => [...new Set(row.parts.map((part) => part.hostId))], [row.parts])
  const groupHost = useNewBotGroupHost(hosts)
  const [adding, setAdding] = useState(false)
  const addLabel = t('sidebar.groups.newBot')

  return (
    <GroupSection
      group={row}
      items={items}
      collapseKey={row.id}
      open={open}
      away={away}
      busy={adding}
      holdsShown={holdsShown}
      drag={drag}
      pinned={row.pinnedAt != null}
      pinDisabled={!canPinGroup}
      pinDisabledReason={
        !canPinGroup && firstUnsupportedHost
          ? t('sidebar:pinned.updateHostFirst', {
              name: resolveHostLabel(firstUnsupportedHost.hostId),
            })
          : undefined
      }
      onTogglePin={() => void runPinBotGroup(row, row.pinnedAt == null)}
      what={<MenuWhat name={row.name} hostId={partHosts[0] ?? null} hostIds={partHosts} />}
      hostName={
        merged && partHosts.length > 1 ? null : <RowHostName hostId={partHosts[0] ?? null} />
      }
      status={<BotsFoldState entries={entries} />}
      addItem={<NewBotInGroupItem hosts={partHosts} name={row.name} label={addLabel} />}
      addButton={
        <NewBotHostPickerButton
          hosts={partHosts}
          label={addLabel}
          groupName={row.name}
          buttonClassName="ui-as-chat-row__tool"
          onOpenChange={setAdding}
        />
      }
      renameLabel={t('sidebar.groups.renameAria')}
      emptyText={(key) =>
        t(key === 'projectGroup.emptyHint' ? 'sidebar.groups.emptyHint' : 'sidebar.groups.empty')
      }
      onToggle={() => setBotGroupCollapsed(row.parts, open)}
      onRename={(name) => void renameBotGroup(row, name)}
      onDissolve={() => void dissolveBotGroup(row)}
      onCreateGroup={() => {
        if (groupHost) openNewBotGroup({ hostId: groupHost.hostId, bot: null, merged })
      }}
      renderItem={renderItem}
    />
  )
}

/** New Bot in this group…, asking which computer when the group is on several. */
function NewBotInGroupItem({
  hosts,
  name,
  label,
}: {
  hosts: readonly (string | null)[]
  name: string
  label: string
}) {
  const target = useNewBotTarget(hosts)
  if (target.kind !== 'pick') {
    return (
      <DropdownMenuItem
        disabled={target.kind === 'none'}
        onClick={() => {
          if (target.kind === 'direct') {
            openBotEditor(null, { hostId: target.hostId, groupName: name })
          }
        }}
      >
        <MenuGlyph icon={RoboticIcon} />
        {label}
      </DropdownMenuItem>
    )
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={Add01Icon} />
        {label}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {target.hostIds.map((hostId) => (
          <HostPickerMenuItem
            key={hostId ?? THIS_COMPUTER}
            hostId={hostId}
            onSelect={() => openBotEditor(null, { hostId, groupName: name })}
          />
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
