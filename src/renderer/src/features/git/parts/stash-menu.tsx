import {
  ArchiveArrowUpIcon,
  ArrowTurnBackwardIcon,
  Delete02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { StashEntry } from '@shared/git'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'

/**
 * Shared context-menu items for a Git stash entry: pop, apply, and drop.
 * Reused across stash lists and submenus so every stash entry exposes the exact same actions.
 */
export function StashContextMenuItems({
  entry,
  blocked,
  busy,
  onPop,
  onApply,
  onDrop,
}: {
  entry: StashEntry
  blocked: boolean
  busy: boolean
  onPop: (entry: StashEntry) => void
  onApply: (entry: StashEntry) => void
  onDrop: (entry: StashEntry) => void
}) {
  const { t } = useTranslation('git')
  return (
    <>
      <DropdownMenuItem disabled={blocked || busy} onClick={() => onPop(entry)}>
        <Glyph icon={ArchiveArrowUpIcon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.stash.pop')}</span>
        <DropdownMenuShortcut>↩</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem disabled={blocked || busy} onClick={() => onApply(entry)}>
        <Glyph icon={ArrowTurnBackwardIcon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.stash.apply')}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" disabled={busy} onClick={() => onDrop(entry)}>
        <Glyph icon={Delete02Icon} size={14} />
        <span className="min-w-0 flex-1 truncate">{t('pane.stash.drop')}</span>
      </DropdownMenuItem>
    </>
  )
}
