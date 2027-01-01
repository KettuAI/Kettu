import { useState, type MouseEvent } from 'react'
import {
  ArchiveArrowDownIcon,
  ArchiveArrowUpIcon,
  ArrowTurnBackwardIcon,
  Comment01Icon,
  Delete02Icon,
  Menu01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ChangedFile, GitStatus, StashEntry } from '@shared/git'
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { GitContextMenu } from '../parts/context-menu'
import { pointAnchor, type PointAnchor } from '../parts/context-menu-anchor'
import { GIT_MENU_CLASS } from '../parts/menu'
import { StashContextMenuItems } from '../parts/stash-menu'
import { useChangesActions } from './changes-actions'
import {
  setChangesFlatView,
  setChangesGroupBySession,
  type ChangesViewPrefs,
} from './changes-view-prefs'

/**
 * Changes-page entries shown at the top of the header's More menu: flat view, session grouping,
 * stashing, popping stashes (only when any exist), and discarding all uncommitted changes.
 */
export function ChangesMoreItems({
  status,
  files,
  changesError,
  stashes,
  prefs,
  onStashDone,
}: {
  status: GitStatus
  files: readonly ChangedFile[] | null
  changesError: string | null
  stashes: readonly StashEntry[]
  prefs: ChangesViewPrefs
  onStashDone: () => void
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const [stashMenu, setStashMenu] = useState<{ entry: StashEntry; anchor: PointAnchor } | null>(
    null,
  )
  const [stashMenuOpen, setStashMenuOpen] = useState(false)
  const { blocked, busy, canStash, stash, applyOrPop, dropStash, canDiscardAll, discardAll } =
    useChangesActions({ status, files, changesError, onStashDone })

  const openStashContextMenu = (event: MouseEvent<HTMLElement>, entry: StashEntry): void => {
    event.preventDefault()
    event.stopPropagation()
    setStashMenu({ entry, anchor: pointAnchor(event.clientX, event.clientY) })
    setStashMenuOpen(true)
  }

  return (
    <>
      <DropdownMenuCheckboxItem
        checked={prefs.flat}
        onCheckedChange={(checked) => setChangesFlatView(checked === true)}
      >
        <Glyph icon={Menu01Icon} />
        {t('pane.changes.flatView')}
      </DropdownMenuCheckboxItem>
      <DropdownMenuCheckboxItem
        checked={prefs.groupBySession}
        onCheckedChange={(checked) => setChangesGroupBySession(checked === true)}
      >
        <Glyph icon={Comment01Icon} />
        {t('pane.changes.groupBySession')}
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem disabled={!canStash} onClick={stash}>
        <Glyph icon={ArchiveArrowDownIcon} />
        {t('pane.changes.stashCurrent')}
      </DropdownMenuItem>
      {stashes.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={blocked || busy}>
            <Glyph icon={ArchiveArrowUpIcon} />
            <span className="flex-1 truncate">{t('pane.changes.popStash')}</span>
            <span className="text-small text-tertiary tabular">{stashes.length}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className={cn(GIT_MENU_CLASS, 'w-72')}>
            {stashes.map((entry) => (
              <DropdownMenuItem
                key={`${entry.ref}:${entry.oid}`}
                disabled={blocked || busy}
                onClick={() => void applyOrPop(entry, 'stashPop')}
                onContextMenu={(event) => openStashContextMenu(event, entry)}
              >
                <Glyph icon={ArchiveArrowUpIcon} />
                <span className="min-w-0 flex-1 truncate" title={entry.message}>
                  {entry.message}
                </span>
                {entry.createdAt > 0 && (
                  <span className="shrink-0 text-caption text-tertiary tabular">
                    {shortAgo(entry.createdAt, now)}
                  </span>
                )}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            {stashes.length === 1 ? (
              <>
                <DropdownMenuItem
                  disabled={blocked || busy}
                  onClick={() => void applyOrPop(stashes[0]!, 'stashApply')}
                >
                  <Glyph icon={ArrowTurnBackwardIcon} />
                  {t('pane.stash.applyTooltip')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={busy}
                  onClick={() => dropStash(stashes[0]!)}
                >
                  <Glyph icon={Delete02Icon} />
                  {t('pane.stash.drop')}
                </DropdownMenuItem>
              </>
            ) : (
              <>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={blocked || busy}>
                    <Glyph icon={ArrowTurnBackwardIcon} />
                    {t('pane.stash.applyTooltip')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className={cn(GIT_MENU_CLASS, 'w-72')}>
                    {stashes.map((entry) => (
                      <DropdownMenuItem
                        key={`apply:${entry.ref}:${entry.oid}`}
                        disabled={blocked || busy}
                        onClick={() => void applyOrPop(entry, 'stashApply')}
                      >
                        <span className="min-w-0 flex-1 truncate" title={entry.message}>
                          {entry.message}
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={busy}>
                    <Glyph icon={Delete02Icon} />
                    {t('pane.stash.drop')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className={cn(GIT_MENU_CLASS, 'w-72')}>
                    {stashes.map((entry) => (
                      <DropdownMenuItem
                        key={`drop:${entry.ref}:${entry.oid}`}
                        variant="destructive"
                        disabled={busy}
                        onClick={() => dropStash(entry)}
                      >
                        <span className="min-w-0 flex-1 truncate" title={entry.message}>
                          {entry.message}
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem disabled={!canDiscardAll} onClick={discardAll}>
        <Glyph icon={Delete02Icon} />
        {t('pane.changes.discardAll')}
      </DropdownMenuItem>
      {stashMenu && (
        <GitContextMenu
          open={stashMenuOpen}
          anchor={stashMenu.anchor}
          onOpenChange={setStashMenuOpen}
          onClosed={() => setStashMenu(null)}
        >
          <StashContextMenuItems
            entry={stashMenu.entry}
            blocked={blocked}
            busy={busy}
            onPop={(entry) => void applyOrPop(entry, 'stashPop')}
            onApply={(entry) => void applyOrPop(entry, 'stashApply')}
            onDrop={dropStash}
          />
        </GitContextMenu>
      )}
    </>
  )
}
