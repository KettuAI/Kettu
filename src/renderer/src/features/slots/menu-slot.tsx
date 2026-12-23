// Plugins' items in a menu of Kettu's: a few at the end of its everyday part, more in a menu of
// their own, so what the menu is for stays where it was.

import { FileExportIcon, PuzzleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PluginSlotSubject } from '@shared/plugin-slot-content'
import type { PluginMenuPlace } from '@shared/plugin-slots'
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { exportInFormat, type Exported } from './export-slot'
import { useSlotActions, type SlotAction } from './slot-actions'
import { SlotSpot } from './slot-spot'
import { usePluginEntries } from './use-entries'
import './slots.css'

/** The items that stand in the menu itself. */
const FITS = 3

function Items({ actions }: { actions: readonly SlotAction[] }) {
  return actions.map((action) => (
    <SlotSpot key={action.key} entry={action}>
      <DropdownMenuItem
        disabled={action.live}
        title={action.description}
        onClick={action.open}
        className="k-slot-item"
      >
        <MenuGlyph icon={action.icon} />
        <span className="k-slot-menu__label">{action.label}</span>
        <span className="k-slot-menu__from">{action.plugin.title}</span>
      </DropdownMenuItem>
    </SlotSpot>
  ))
}

/** The items of a list of actions, in a menu that is open. */
export function MenuActions({ actions }: { actions: readonly SlotAction[] }) {
  const { t } = useTranslation('plugin-views')
  if (actions.length <= FITS) return <Items actions={actions} />
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={PuzzleIcon} />
        {t('slots.more')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="k-slot-menu">
        <Items actions={actions} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/** The formats plugins add beside a menu's own export of a conversation. */
export function ExportFormats({
  hostId,
  exported,
}: {
  hostId: string | null
  exported: () => Exported
}) {
  const { t } = useTranslation('plugin-views')
  const formats = usePluginEntries('export.format', hostId, { of: 'conversation' })
  if (formats.length === 0) return null
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={FileExportIcon} />
        {t('slots.exportAs')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="k-slot-menu">
        {formats.map((entry) => (
          <DropdownMenuItem
            key={entry.key}
            title={entry.description}
            onClick={() => exportInFormat(entry, exported())}
          >
            <MenuGlyph icon={entry.icon} />
            <span className="k-slot-menu__label">{entry.label}</span>
            <span className="k-slot-menu__from">{entry.plugin.title}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/** What plugins add to the menu of a session or a project. */
export function MenuSlot({
  place,
  hostId,
  sessionId,
  subject,
}: {
  place: PluginMenuPlace
  hostId: string | null
  sessionId?: string
  subject: () => PluginSlotSubject | null
}) {
  const facts = { in: place }
  const actions = useSlotActions('menu.item', { hostId, facts, subject, sessionId })
  return <MenuActions actions={actions} />
}
