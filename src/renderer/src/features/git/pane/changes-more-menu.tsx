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
import { resolveStashUntracked } from '@shared/git-counts'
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
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { GitContextMenu } from '../parts/context-menu'
import { pointAnchor, type PointAnchor } from '../parts/context-menu-anchor'
import { GIT_MENU_CLASS } from '../parts/menu'
import { StashContextMenuItems } from '../parts/stash-menu'
import { runStep } from '../steps'
import {
  setChangesFlatView,
  setChangesGroupBySession,
  type ChangesViewPrefs,
} from './changes-view-prefs'
import { committable } from './commit-selection'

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
  const { projectPath, changes, head, operation } = status
  const running = useGitStore((s) => s.running[projectPath] ?? null)
  const [stashMenu, setStashMenu] = useState<{ entry: StashEntry; anchor: PointAnchor } | null>(
    null,
  )
  const [stashMenuOpen, setStashMenuOpen] = useState(false)

  const blocked = !!operation || changes.conflicted > 0
  const unborn = head.oid === null
  const trackedCount = changes.staged + changes.unstaged
  const untracked = resolveStashUntracked(changes, files, changesError)
  const hasAnyChanges = trackedCount > 0 || untracked.hasUntracked
  const canStash = !blocked && !unborn && hasAnyChanges && running === null

  const clean = files ? committable(files) : []
  const canDiscardAll = !blocked && changesError === null && clean.length > 0 && running === null

  const applyOrPop = async (entry: StashEntry, kind: 'stashApply' | 'stashPop'): Promise<void> => {
    if (blocked || running !== null) return
    await runStep(projectPath, { kind, ref: entry.ref, oid: entry.oid })
    onStashDone()
  }

  const discardAll = (): void => {
    if (!canDiscardAll) return
    const entries = clean.map((file) => ({ path: file.path, status: file.status }))
    const seen = new Set<string>()
    let hasAmbiguous = false
    for (const file of files ?? []) {
      if (seen.has(file.path)) {
        hasAmbiguous = true
        break
      }
      seen.add(file.path)
    }
    openGitDialog(projectPath, {
      kind: 'discard',
      entries,
      ...(hasAmbiguous ? {} : { paths: entries.map((entry) => entry.path) }),
    })
  }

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
      <DropdownMenuItem
        disabled={!canStash}
        onClick={() => openGitDialog(projectPath, { kind: 'saveStash', files, changesError })}
      >
        <Glyph icon={ArchiveArrowDownIcon} />
        {t('pane.changes.stashCurrent')}
      </DropdownMenuItem>
      {stashes.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={blocked || running !== null}>
            <Glyph icon={ArchiveArrowUpIcon} />
            <span className="flex-1 truncate">{t('pane.changes.popStash')}</span>
            <span className="text-small text-tertiary tabular">{stashes.length}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className={cn(GIT_MENU_CLASS, 'w-72')}>
            {stashes.map((entry) => (
              <DropdownMenuItem
                key={`${entry.ref}:${entry.oid}`}
                disabled={blocked || running !== null}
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
                  disabled={blocked || running !== null}
                  onClick={() => void applyOrPop(stashes[0]!, 'stashApply')}
                >
                  <Glyph icon={ArrowTurnBackwardIcon} />
                  {t('pane.stash.applyTooltip')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={running !== null}
                  onClick={() =>
                    openGitDialog(projectPath, { kind: 'dropStash', entry: stashes[0]! })
                  }
                >
                  <Glyph icon={Delete02Icon} />
                  {t('pane.stash.drop')}
                </DropdownMenuItem>
              </>
            ) : (
              <>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={blocked || running !== null}>
                    <Glyph icon={ArrowTurnBackwardIcon} />
                    {t('pane.stash.applyTooltip')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className={cn(GIT_MENU_CLASS, 'w-72')}>
                    {stashes.map((entry) => (
                      <DropdownMenuItem
                        key={`apply:${entry.ref}:${entry.oid}`}
                        disabled={blocked || running !== null}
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
                  <DropdownMenuSubTrigger disabled={running !== null}>
                    <Glyph icon={Delete02Icon} />
                    {t('pane.stash.drop')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className={cn(GIT_MENU_CLASS, 'w-72')}>
                    {stashes.map((entry) => (
                      <DropdownMenuItem
                        key={`drop:${entry.ref}:${entry.oid}`}
                        variant="destructive"
                        disabled={running !== null}
                        onClick={() => openGitDialog(projectPath, { kind: 'dropStash', entry })}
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
            busy={running !== null}
            onPop={(entry) => void applyOrPop(entry, 'stashPop')}
            onApply={(entry) => void applyOrPop(entry, 'stashApply')}
            onDrop={(entry) => openGitDialog(projectPath, { kind: 'dropStash', entry })}
          />
        </GitContextMenu>
      )}
    </>
  )
}
