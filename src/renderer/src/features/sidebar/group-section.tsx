// A group of a sidebar list: its heading, which folds, renames and drags it, and its rows. What the
// group holds and what its menu does beyond that comes from the list.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  FolderLibraryIcon,
  FolderRemoveIcon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
  PinIcon,
  PinOffIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MAX_PROJECT_GROUP_NAME,
  resolveProjectGroupEmptyState,
  validateProjectGroupName,
  type ProjectGroupEmptyHintKey,
} from '@shared/project-groups'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { selectRenameText } from '@renderer/lib/rename-selection'
import { cn } from '@renderer/lib/utils'
import {
  useGroupDragHandle,
  type DragSourceData,
  type GroupItem,
  type GroupSectionDrag,
} from './group-drag'
import { useGroupHead } from './shown-rows'
import { SidebarFold } from './sidebar-fold'
import { useRenaming } from './use-renaming'

export function DraggableSlot<T extends GroupItem>({
  item,
  groupId,
  disabled,
  isDragging,
  dropPosition,
  renderItem,
}: {
  item: T
  groupId: string | null
  disabled: boolean
  isDragging: boolean
  dropPosition: 'before' | 'after' | null
  renderItem: (item: T, handleRef: (element: Element | null) => void) => ReactNode
}) {
  const dragData = useMemo<DragSourceData>(
    () => ({
      kind: 'item',
      path: item.path,
      name: item.name,
      groupId,
    }),
    [item.path, item.name, groupId],
  )
  const handleRef = useGroupDragHandle(`pg-proj:${item.path}`, dragData, disabled)
  return (
    <div
      className="kettu-pg-project-slot"
      data-pg-project-path={item.path}
      data-pg-project-group={groupId ?? ''}
      data-dragging={isDragging || undefined}
      data-drop={dropPosition || undefined}
    >
      {renderItem(item, handleRef)}
    </div>
  )
}

export function GroupSection<T extends GroupItem>({
  group,
  items,
  collapseKey,
  open,
  away,
  busy = false,
  holdsShown = false,
  drag: {
    canDragGroup,
    canDragItems,
    canMoveUp,
    canMoveDown,
    isDraggingGroup,
    groupDropPos,
    isDropInto,
    draggedPath,
    dropSlot,
    onMoveUp,
    onMoveDown,
  },
  what,
  hostName,
  status,
  addItem,
  addButton,
  renameLabel,
  emptyText,
  pinned = false,
  pinDisabled = false,
  pinDisabledReason,
  onTogglePin,
  onToggle,
  onRename,
  onDissolve,
  onCreateGroup,
  renderItem,
}: {
  group: { id: string; name: string }
  items: readonly T[]
  collapseKey: string
  open: boolean
  /** No computer that keeps the group can be reached. */
  away: boolean
  /** A menu of `addButton` is open, which keeps the heading as on hover. */
  busy?: boolean
  /** Folded, the group holds what is in front. */
  holdsShown?: boolean
  drag: GroupSectionDrag
  /** The menu's first faint line. */
  what: ReactNode
  hostName?: ReactNode
  /** What the group shows at its row's end while it is folded. */
  status: ReactNode
  /** The menu item and the button that add something to the group. */
  addItem: ReactNode
  addButton: ReactNode
  renameLabel: string
  emptyText: (key: ProjectGroupEmptyHintKey) => string
  pinned?: boolean
  pinDisabled?: boolean
  pinDisabledReason?: string
  onTogglePin?: () => void
  onToggle: () => void
  onRename: (name: string) => void
  onDissolve: () => void
  onCreateGroup: () => void
  renderItem: (item: T, handleRef: (element: Element | null) => void) => ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  if (ctxOpen && !ctxMounted) setCtxMounted(true)

  const headerButtonRef = useRef<HTMLButtonElement | null>(null)
  const rename = useRenaming(() => headerButtonRef.current)
  const [draftName, setDraftName] = useState(group.name)
  const [wasRenaming, setWasRenaming] = useState(false)
  if (rename.renaming !== wasRenaming) {
    setWasRenaming(rename.renaming)
    if (rename.renaming) setDraftName(group.name)
  }
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameCommittedRef = useRef(false)

  useEffect(() => {
    if (!rename.renaming) return
    renameCommittedRef.current = false
    const frame = requestAnimationFrame(() => {
      const input = renameInputRef.current
      if (!input) return
      input.focus()
      selectRenameText(input)
    })
    return () => cancelAnimationFrame(frame)
  }, [rename.renaming])

  const commitRename = useCallback(
    (restoreFocus: boolean) => {
      if (renameCommittedRef.current) return
      renameCommittedRef.current = true
      const checked = validateProjectGroupName(draftName)
      rename.finish(restoreFocus)
      if (!checked.ok || checked.name === group.name) return
      onRename(checked.name)
    },
    [draftName, group.name, onRename, rename],
  )

  const cancelRename = useCallback(
    (restoreFocus: boolean) => {
      renameCommittedRef.current = true
      rename.finish(restoreFocus)
    },
    [rename],
  )

  const dragData = useMemo<DragSourceData>(
    () => ({ kind: 'group', groupId: group.id, name: group.name }),
    [group.id, group.name],
  )
  const dragHandleRef = useGroupDragHandle(
    `pg-grp:${group.id}`,
    dragData,
    !canDragGroup || rename.renaming,
  )
  const bindHeaderButton = useCallback(
    (element: HTMLButtonElement | null) => {
      headerButtonRef.current = element
      dragHandleRef(element)
    },
    [dragHandleRef],
  )

  const head = useGroupHead(collapseKey, holdsShown)

  const handleHeaderKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.defaultPrevented) return
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      setMoreOpen(true)
    } else if (event.key === 'F2' && !away) {
      event.preventDefault()
      rename.start()
    } else if (event.key === 'ArrowRight' && !open) {
      onToggle()
    } else if (event.key === 'ArrowLeft' && open) {
      onToggle()
    }
  }

  const menuItems =
    ctxMounted || moreMounted ? (
      <>
        {what}
        <DropdownMenuGroup>
          {onTogglePin && (
            <DropdownMenuItem
              disabled={away || pinDisabled}
              data-reason={!away && pinDisabled && pinDisabledReason ? '' : undefined}
              className={
                !away && pinDisabled && pinDisabledReason ? 'h-auto items-start py-1.5' : undefined
              }
              onClick={onTogglePin}
            >
              <Glyph
                icon={pinned ? PinOffIcon : PinIcon}
                size={15}
                className={cn(
                  'shrink-0 text-icon',
                  !away && pinDisabled && pinDisabledReason && 'mt-0.5',
                )}
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{t(pinned ? 'pinned.unpin' : 'pinned.pin')}</span>
                {!away && pinDisabled && pinDisabledReason && (
                  <span className="mt-0.5 text-caption leading-snug text-tertiary">
                    {pinDisabledReason}
                  </span>
                )}
              </span>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={away} onClick={() => rename.menu.onRename()}>
            <MenuGlyph icon={PencilEdit01Icon} />
            {t('projectGroup.menu.rename')}
          </DropdownMenuItem>
          {(canMoveUp || canMoveDown) && (
            <>
              <DropdownMenuItem disabled={away || !canMoveUp} onClick={onMoveUp}>
                <MenuGlyph icon={ArrowUp01Icon} />
                {t('projectGroup.menu.moveUp')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={away || !canMoveDown} onClick={onMoveDown}>
                <MenuGlyph icon={ArrowDown01Icon} />
                {t('projectGroup.menu.moveDown')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {addItem}
          <DropdownMenuItem disabled={away} onClick={onCreateGroup}>
            <MenuGlyph icon={FolderLibraryIcon} />
            {t('projectGroup.menu.newGroup')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={away} onClick={onDissolve}>
            <MenuGlyph icon={FolderRemoveIcon} />
            {t('projectGroup.menu.ungroup')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </>
    ) : null

  const headerButton = (
    <button
      ref={bindHeaderButton}
      type="button"
      data-sidebar-row=""
      data-sidebar-group={collapseKey}
      {...head}
      aria-expanded={open}
      onClick={(event) => {
        if (!event.defaultPrevented) onToggle()
      }}
      onKeyDown={handleHeaderKeyDown}
      className="kettu-pg-head"
    >
      <span className="kettu-pg-head__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={12} />
      </span>
      <span className="kettu-pg-head__label">
        <span className="kettu-pg-head__name">{group.name}</span>
        {hostName}
        <span className="kettu-pg-head__count tabular-nums">{items.length}</span>
      </span>
      {!open && !away && items.length > 0 && (
        <span className="kettu-pg-head__status">{status}</span>
      )}
    </button>
  )

  const emptyState = resolveProjectGroupEmptyState({
    groupId: group.id,
    canDragProjects: canDragItems,
    isDropInto,
    away,
  })
  const allowProjectDrop = emptyState.dropTargetId !== undefined
  const allowGroupDrag = canDragGroup && !away

  return (
    <section
      className="kettu-pg-section"
      data-pg-group-id={allowGroupDrag ? group.id : undefined}
      data-dragging={allowGroupDrag && isDraggingGroup ? true : undefined}
      data-drop={allowGroupDrag ? groupDropPos || undefined : undefined}
      aria-label={group.name}
    >
      <div
        className="kettu-pg-head-row"
        data-pg-header-id={allowProjectDrop ? group.id : undefined}
        data-menu={moreOpen || ctxOpen || busy || undefined}
        data-drop={emptyState.dropState}
      >
        {rename.renaming ? (
          <div className="kettu-pg-rename" data-open={open || undefined}>
            <span className="kettu-pg-head__arrow" aria-hidden>
              <Glyph icon={ArrowRight01Icon} size={12} />
            </span>
            <input
              ref={renameInputRef}
              type="text"
              value={draftName}
              maxLength={MAX_PROJECT_GROUP_NAME}
              aria-label={renameLabel}
              className="kettu-pg-rename__input"
              onChange={(event) => setDraftName(event.target.value)}
              onBlur={() => commitRename(false)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitRename(true)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  cancelRename(true)
                }
              }}
            />
          </div>
        ) : (
          <>
            <ContextMenu
              onOpenChange={setCtxOpen}
              onOpenChangeComplete={(next) => {
                rename.menu.onOpenChangeComplete(next)
                if (!next) setCtxMounted(false)
              }}
            >
              <ContextMenuTrigger render={headerButton} />
              {ctxMounted && (
                <ContextMenuContent finalFocus={rename.menu.finalFocus}>
                  {menuItems}
                </ContextMenuContent>
              )}
            </ContextMenu>
            <span className="ui-as-chat-row__tools kettu-pg-head__tools">
              <DropdownMenu
                open={moreOpen}
                onOpenChange={setMoreOpen}
                onOpenChangeComplete={(next) => {
                  rename.menu.onOpenChangeComplete(next)
                  if (!next) setMoreMounted(false)
                }}
              >
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={t('row.moreFor', { title: group.name })}
                      title={t('row.more')}
                      className="ui-as-chat-row__tool"
                    />
                  }
                >
                  <Glyph icon={MoreHorizontalIcon} size={15} />
                </DropdownMenuTrigger>
                {moreMounted && (
                  <DropdownMenuContent align="start" finalFocus={rename.menu.finalFocus}>
                    {menuItems}
                  </DropdownMenuContent>
                )}
              </DropdownMenu>
              {addButton}
            </span>
          </>
        )}
      </div>
      <SidebarFold open={open}>
        <div className="kettu-pg-body">
          {items.length > 0 ? (
            items.map((item) => (
              <DraggableSlot
                key={item.path}
                item={item}
                groupId={group.id}
                disabled={!canDragItems}
                isDragging={draggedPath === item.path}
                dropPosition={dropSlot?.path === item.path ? dropSlot.position : null}
                renderItem={renderItem}
              />
            ))
          ) : (
            <div
              className="kettu-pg-empty"
              data-pg-empty-id={emptyState.dropTargetId}
              data-drop={emptyState.dropState}
            >
              {emptyText(emptyState.hintKey)}
            </div>
          )}
        </div>
      </SidebarFold>
    </section>
  )
}
