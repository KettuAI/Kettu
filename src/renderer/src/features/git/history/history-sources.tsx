import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArchiveArrowDownIcon,
  ArchiveArrowUpIcon,
  ArrowTurnBackwardIcon,
  CloudIcon,
  Copy01Icon,
  Delete02Icon,
  GitBranchIcon,
  GitMergeIcon,
  Tag01Icon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { splitRemoteBranchName } from '@shared/branch-switcher-model'
import type { BranchList, GitStatus, StashEntry } from '@shared/git'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { cn } from '@renderer/lib/utils'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { GitSection } from '../parts/bar'
import { focusListRowIfFree } from '../parts/context-menu-anchor'
import { GitRowMain } from '../parts/list'
import { gitRowsGlide } from '../parts/list-rows'
import { GIT_MENU_CLASS } from '../parts/menu'
import { runStep } from '../steps'
import { historySourceKey, historySourceLabel, type HistorySource } from './history-sources-model'

interface RemoteOnlyItem {
  fullName: string
  displayName: string
}

function deriveRemoteOnlyBranches(branchList: BranchList | null): RemoteOnlyItem[] {
  if (!branchList) return []
  const localNames = new Set(branchList.branches.map((branch) => branch.name))
  const remoteNames = new Set<string>()
  const parsed: Array<{ fullName: string; remote: string; branch: string }> = []
  for (const rb of branchList.remoteBranches) {
    const split = splitRemoteBranchName(rb.name, branchList.remotes)
    if (!split) continue
    remoteNames.add(split.remote)
    parsed.push({ fullName: rb.name, remote: split.remote, branch: split.branch })
  }
  const multiRemote = branchList.remotes.length > 1 || remoteNames.size > 1
  const out: RemoteOnlyItem[] = []
  for (const item of parsed) {
    if (localNames.has(item.branch)) continue
    out.push({
      fullName: item.fullName,
      displayName: multiRemote ? item.fullName : item.branch,
    })
  }
  return out
}

type VirtualAnchor = { getBoundingClientRect: () => DOMRect }

function pointAnchor(x: number, y: number): VirtualAnchor {
  return { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) }
}

interface SourceRowDescriptor {
  key: string
  source: HistorySource
  label: string
  title: string
  icon: IconSvgElement
  current?: boolean
}

export interface HistorySourcesListProps {
  status: GitStatus
  branchList: BranchList | null
  stashes: readonly StashEntry[]
  selected: HistorySource
  onSelect: (source: HistorySource) => void
  onStashChanged: () => void
  className?: string
}

/**
 * Left Sources column for maximized History: All branches, Local, Only on the remote, Tags, and
 * Stashes. Empty sections are omitted; roving focus + Arrow keys move selection cleanly.
 */
export function HistorySourcesList({
  status,
  branchList,
  stashes,
  selected,
  onSelect,
  onStashChanged,
  className,
}: HistorySourcesListProps) {
  const { t } = useTranslation('git')
  const running = useGitStore((s) => s.running[status.projectPath] ?? null)
  const blocked = !!status.operation || status.changes.conflicted > 0
  const selectedKey = historySourceKey(selected)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())

  const [menuState, setMenuState] = useState<{
    source: HistorySource
    anchor: VirtualAnchor
  } | null>(null)

  const remoteOnly = useMemo(() => deriveRemoteOnlyBranches(branchList), [branchList])
  const tags = useMemo(() => branchList?.tags ?? [], [branchList])

  const sections = useMemo(() => {
    const allRow: SourceRowDescriptor = {
      key: 'all',
      source: { kind: 'all' },
      label: t('pane.history.allBranches'),
      title: t('pane.history.allBranches'),
      icon: GitMergeIcon,
    }
    const localRows: SourceRowDescriptor[] = (branchList?.branches ?? []).map((branch) => ({
      key: `local:${branch.name}`,
      source: { kind: 'local', name: branch.name },
      label: branch.name,
      title: branch.name,
      icon: GitBranchIcon,
      current: branch.current,
    }))
    // Ensure the current branch still appears while `git.branches` loads.
    if (localRows.length === 0 && status.head.branch) {
      localRows.push({
        key: `local:${status.head.branch}`,
        source: { kind: 'local', name: status.head.branch },
        label: status.head.branch,
        title: status.head.branch,
        icon: GitBranchIcon,
        current: true,
      })
    }
    const remoteRows: SourceRowDescriptor[] = remoteOnly.map((item) => ({
      key: `remote:${item.fullName}`,
      source: { kind: 'remote', fullName: item.fullName, displayName: item.displayName },
      label: item.displayName,
      title: item.fullName,
      icon: CloudIcon,
    }))
    const tagRows: SourceRowDescriptor[] = tags.map((tag) => ({
      key: `tag:${tag.name}`,
      source: { kind: 'tag', name: tag.name, oid: tag.oid },
      label: tag.name,
      title: tag.name,
      icon: Tag01Icon,
    }))
    const stashRows: SourceRowDescriptor[] = stashes.map((entry) => ({
      key: `stash:${entry.ref}:${entry.oid}`,
      source: { kind: 'stash', entry },
      label: entry.message || entry.ref,
      title: `${entry.ref}: ${entry.message}`,
      icon: ArchiveArrowDownIcon,
    }))
    const flat = [allRow, ...localRows, ...remoteRows, ...tagRows, ...stashRows]
    return { allRow, localRows, remoteRows, tagRows, stashRows, flat }
  }, [branchList, remoteOnly, stashes, status.head.branch, t, tags])

  const activeKey = useMemo(
    () =>
      sections.flat.some((row) => row.key === selectedKey)
        ? selectedKey
        : (sections.flat[0]?.key ?? 'all'),
    [sections.flat, selectedKey],
  )

  const registerRow = useCallback((key: string, el: HTMLButtonElement | null) => {
    if (el) rowRefs.current.set(key, el)
    else rowRefs.current.delete(key)
  }, [])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      if (
        event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return
      }
      const index = sections.flat.findIndex((row) => row.key === activeKey)
      let nextIndex = index
      if (event.key === 'ArrowDown') nextIndex = Math.min(sections.flat.length - 1, index + 1)
      else if (event.key === 'ArrowUp') nextIndex = Math.max(0, index - 1)
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = sections.flat.length - 1
      if (nextIndex === index || nextIndex < 0 || nextIndex >= sections.flat.length) return
      event.preventDefault()
      const target = sections.flat[nextIndex]!
      onSelect(target.source)
      requestAnimationFrame(() => {
        const el = rowRefs.current.get(target.key)
        el?.focus({ preventScroll: true })
        el?.scrollIntoView({ block: 'nearest' })
      })
    },
    [activeKey, onSelect, sections.flat],
  )

  const renderRow = (row: SourceRowDescriptor) => {
    const isSelected = row.key === activeKey
    const hasContextMenu = row.source.kind !== 'all'
    return (
      <div
        key={row.key}
        data-source-key={row.key}
        data-selected={isSelected || undefined}
        onContextMenu={
          hasContextMenu
            ? (event) => {
                event.preventDefault()
                event.stopPropagation()
                setMenuState({
                  source: row.source,
                  anchor: pointAnchor(event.clientX, event.clientY),
                })
              }
            : undefined
        }
        className="kg-row kg-src__row"
      >
        <GitRowMain
          ref={(el) => registerRow(row.key, el)}
          role="option"
          tabIndex={isSelected ? 0 : -1}
          aria-selected={isSelected}
          title={row.title}
          onClick={() => onSelect(row.source)}
        >
          <Glyph
            icon={row.icon}
            size={14}
            className={cn('shrink-0', row.current ? 'text-(--control-on)' : 'text-tertiary')}
          />
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-ui',
              row.current ? 'font-semibold text-primary' : 'text-primary',
            )}
          >
            {row.label}
          </span>
        </GitRowMain>
      </div>
    )
  }

  const runStashAction = async (entry: StashEntry, kind: 'stashApply' | 'stashPop') => {
    if (blocked || running !== null) return
    await runStep(status.projectPath, { kind, ref: entry.ref, oid: entry.oid })
    onStashChanged()
  }

  return (
    <>
      <div
        ref={gitRowsGlide}
        role="listbox"
        aria-label={t('pane.maximized.sourcesLabel')}
        data-menu-open={menuState ? '' : undefined}
        onKeyDown={handleKeyDown}
        className={cn('kg-list flex flex-col', className)}
      >
        {renderRow(sections.allRow)}

        {sections.localRows.length > 0 && (
          <>
            <GitSection className="kg-src__head">{t('pane.maximized.local')}</GitSection>
            {sections.localRows.map(renderRow)}
          </>
        )}

        {sections.remoteRows.length > 0 && (
          <>
            <GitSection className="kg-src__head">{t('switcher.onlyOnRemote')}</GitSection>
            {sections.remoteRows.map(renderRow)}
          </>
        )}

        {sections.tagRows.length > 0 && (
          <>
            <GitSection className="kg-src__head">{t('pane.maximized.tags')}</GitSection>
            {sections.tagRows.map(renderRow)}
          </>
        )}

        {sections.stashRows.length > 0 && (
          <>
            <GitSection className="kg-src__head">{t('pane.maximized.stashes')}</GitSection>
            {sections.stashRows.map(renderRow)}
          </>
        )}
      </div>

      {menuState && (
        <DropdownMenu
          open
          onOpenChange={(open) => {
            if (!open) setMenuState(null)
          }}
        >
          <DropdownMenuContent
            anchor={menuState.anchor}
            side="right"
            align="start"
            sideOffset={0}
            finalFocus={() =>
              focusListRowIfFree(
                () =>
                  rowRefs.current.get(historySourceKey(menuState.source)) ??
                  rowRefs.current.get(activeKey),
              )
            }
            className={GIT_MENU_CLASS}
          >
            {menuState.source.kind === 'local' && (
              <>
                {menuState.source.name !== status.head.branch && (
                  <>
                    <DropdownMenuItem
                      disabled={blocked || running !== null}
                      onClick={() =>
                        void runStep(status.projectPath, {
                          kind: 'switch',
                          branch: menuState.source.kind === 'local' ? menuState.source.name : '',
                          create: false,
                        })
                      }
                    >
                      <Glyph icon={GitBranchIcon} />
                      {t('pane.maximized.switchToBranch')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem
                  onClick={() =>
                    void copyOrTell(menuState.source.kind === 'local' ? menuState.source.name : '')
                  }
                >
                  <Glyph icon={Copy01Icon} />
                  {t('pane.copyBranch')}
                </DropdownMenuItem>
              </>
            )}
            {menuState.source.kind === 'remote' && (
              <>
                <DropdownMenuItem
                  disabled={blocked || running !== null}
                  onClick={() =>
                    void runStep(status.projectPath, {
                      kind: 'switch',
                      branch: menuState.source.kind === 'remote' ? menuState.source.fullName : '',
                      create: false,
                    })
                  }
                >
                  <Glyph icon={GitBranchIcon} />
                  {t('pane.maximized.switchToBranch')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() =>
                    void copyOrTell(
                      menuState.source.kind === 'remote' ? menuState.source.fullName : '',
                    )
                  }
                >
                  <Glyph icon={Copy01Icon} />
                  {t('pane.copyBranch')}
                </DropdownMenuItem>
              </>
            )}
            {menuState.source.kind === 'tag' && (
              <DropdownMenuItem
                onClick={() =>
                  void copyOrTell(menuState.source.kind === 'tag' ? menuState.source.name : '')
                }
              >
                <Glyph icon={Copy01Icon} />
                {t('pane.maximized.copyTag')}
              </DropdownMenuItem>
            )}
            {menuState.source.kind === 'stash' && (
              <>
                <DropdownMenuItem
                  disabled={blocked || running !== null}
                  onClick={() =>
                    menuState.source.kind === 'stash' &&
                    void runStashAction(menuState.source.entry, 'stashPop')
                  }
                >
                  <Glyph icon={ArchiveArrowUpIcon} />
                  {t('pane.stash.pop')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={blocked || running !== null}
                  onClick={() =>
                    menuState.source.kind === 'stash' &&
                    void runStashAction(menuState.source.entry, 'stashApply')
                  }
                >
                  <Glyph icon={ArrowTurnBackwardIcon} />
                  {t('pane.stash.apply')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabled={running !== null}
                  onClick={() =>
                    menuState.source.kind === 'stash' &&
                    openGitDialog(status.projectPath, {
                      kind: 'dropStash',
                      entry: menuState.source.entry,
                    })
                  }
                >
                  <Glyph icon={Delete02Icon} />
                  {t('pane.stash.drop')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  )
}

/** Compact toolbar trigger for switching History sources when the left column folds on narrow windows. */
export function HistorySourcesPopover({
  status,
  branchList,
  stashes,
  selected,
  onSelect,
  onStashChanged,
}: HistorySourcesListProps) {
  const { t } = useTranslation('git')
  const [open, setOpen] = useState(false)
  const label = historySourceLabel(selected, t)
  const icon =
    selected.kind === 'all'
      ? GitMergeIcon
      : selected.kind === 'remote'
        ? CloudIcon
        : selected.kind === 'tag'
          ? Tag01Icon
          : selected.kind === 'stash'
            ? ArchiveArrowDownIcon
            : GitBranchIcon

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-git-folded-sources=""
            aria-label={`${t('pane.maximized.sourcesLabel')}: ${label}`}
            title={label}
            className="inline-flex h-(--control-height) max-w-44 shrink-0 items-center gap-1.5 rounded-(--git-button-radius) border border-(--git-button-line) bg-(--git-well) px-2 text-small font-medium text-primary outline-none transition-colors hover:bg-hover focus-visible:focus-ring"
          />
        }
      >
        <Glyph icon={icon} size={13} className="shrink-0 text-tertiary" />
        <span className="kg-folded-sources__label min-w-0 truncate">{label}</span>
        <Glyph icon={UnfoldMoreIcon} size={12} className="shrink-0 text-tertiary" />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="w-56 p-1.5">
        <div className="max-h-80 overflow-y-auto overscroll-contain">
          <HistorySourcesList
            status={status}
            branchList={branchList}
            stashes={stashes}
            selected={selected}
            onSelect={(source) => {
              onSelect(source)
              setOpen(false)
            }}
            onStashChanged={onStashChanged}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
