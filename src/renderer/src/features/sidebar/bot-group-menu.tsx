// The menu rows of Bot groups: a heading's New Bot group…, and Move to group › of a Bot.

import { useContext } from 'react'
import { FolderLibraryIcon, FolderTransferIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BOT_GROUPS_SINCE } from '@shared/bot-groups'
import type { BotView } from '@shared/bots'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { moveBotToGroup, useBotGroupsStore } from '@renderer/stores/bot-groups'
import { openNewBotGroup, warnOf } from './bot-group-actions'
import { useBotGroupRowOf } from './bot-group-hooks'
import { BotGroupScopeContext } from './bot-group-scope'
import { GroupSubMenu } from './group-sub-menu'

type MenuIcon = typeof FolderTransferIcon

/** A row greyed because the computer's Kettu is from before Bot groups, saying so. */
function NeedsNewerKettu({ icon, label }: { icon: MenuIcon; label: string }) {
  const { t } = useTranslation('sidebar')
  return (
    <DropdownMenuItem disabled data-reason="" className="h-auto items-start py-1.5">
      <MenuGlyph icon={icon} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        <span className="mt-0.5 text-caption leading-snug text-tertiary">
          {t('project.folder.needsVersion', { version: BOT_GROUPS_SINCE })}
        </span>
      </span>
    </DropdownMenuItem>
  )
}

export function NewBotGroupItem({
  supported,
  onClick,
}: {
  supported: boolean
  onClick: () => void
}) {
  const { t } = useTranslation('bots')
  const label = t('sidebar.groups.new')
  if (!supported) return <NeedsNewerKettu icon={FolderLibraryIcon} label={label} />
  return (
    <DropdownMenuItem onClick={onClick}>
      <MenuGlyph icon={FolderLibraryIcon} />
      {label}
    </DropdownMenuItem>
  )
}

/** Move to group › in a Bot's menu: the groups its list shows, a new one, or none. */
export function BotGroupSubMenu({
  bot,
  hostId,
  away,
}: {
  bot: BotView
  hostId: string | null
  away: boolean
}) {
  const { t } = useTranslation('sidebar')
  const { rows, merged } = useContext(BotGroupScopeContext)
  const supported = useBotGroupsStore((s) => s.byHost[hostId ?? ''] !== undefined)
  const rowOf = useBotGroupRowOf(rows)
  if (!supported && !away) {
    return <NeedsNewerKettu icon={FolderTransferIcon} label={t('project.menu.moveToGroup')} />
  }
  return (
    <GroupSubMenu
      groups={rows}
      currentGroupId={rowOf(hostId, bot.id) ?? null}
      disabled={away}
      onAssign={(id) => {
        const row = rows.find((item) => item.id === id) ?? null
        moveBotToGroup(hostId, bot.id, row).catch(warnOf)
      }}
      onCreateGroup={() => openNewBotGroup({ hostId, bot, merged })}
    />
  )
}
