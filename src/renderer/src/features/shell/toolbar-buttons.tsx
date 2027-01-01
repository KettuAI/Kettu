import { useState, type ReactElement, type ReactNode } from 'react'
import {
  Activity01Icon,
  ArrowLeftRightIcon,
  MoreHorizontalIcon,
  PinIcon,
  Search01Icon,
  Settings02Icon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isKettuToolbarItem,
  type KettuToolbarItem,
  type ToolbarItem,
  type ToolbarSide,
} from '@shared/settings'

import { toggleAlwaysOnTop } from '@renderer/app/always-on-top'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { TITLE_BUTTON } from '@renderer/features/shell/title-button'
import type { PluginEntry } from '@renderer/features/slots/entry'
import { useActions } from '@renderer/features/slots/slot-actions'
import { PluginHomeItem } from '@renderer/features/slots/slot-menu'
import { SlotSpot } from '@renderer/features/slots/slot-spot'
import { TOOLBAR_PLACE, useToolbarEntries } from '@renderer/features/slots/toolbar-slot'
import { drawnKey } from '@renderer/features/theme-components/hooks'
import {
  activityButtonTone,
  activitySummaryText,
  searchButtonLabel,
} from '@renderer/features/sidebar/activity-sessions'
import { useActivityCounts } from '@renderer/features/sidebar/use-activity-sessions'
import { formatShortcut } from '@renderer/lib/platform'
import {
  useAriaShortcut,
  useFormattedShortcut,
  useShortcutOverrides,
} from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  showSearch,
  sidebarInView,
  toggleSidebarActivity,
  useViewStore,
} from '@renderer/stores/view'
import { useNarrowWindow } from './narrow'
import {
  activityDotToneClass,
  customizeToolbar,
  hideToolbarItem,
  moveToolbarItem,
  runToolbarItem,
  TOOLBAR_ITEM_ICON,
  TOOLBAR_ITEM_PART,
  toolbarItemShortcut,
  useFocusedTerminalPanel,
} from './toolbar-model'
import { actionMark, useWindowAction } from './window-actions'

/**
 * Wraps a toolbar button with its right-click menu and hover tooltip. Movable items offer Move to
 * left/right, Hide, and Customize toolbar...; the sidebar toggle offers Customize toolbar... alone.
 */
export function ToolbarButtonShell({
  item,
  side,
  plugin,
  tooltip,
  tooltipClassName,
  tooltipDisabled,
  button,
  children,
  ...drawn
}: {
  item?: ToolbarItem
  side?: ToolbarSide
  /** The plugin's entry, for a button of one. */
  plugin?: PluginEntry
  tooltip: ReactNode
  tooltipClassName?: string
  tooltipDisabled?: boolean
  button: ReactElement
  children: ReactNode
  /** Set where the theme shows the button only while the pointer is on its row. */
  'data-theme-hover'?: string
}) {
  const { t } = useTranslation('shell')
  const [menuOpen, setMenuOpen] = useState(false)
  const [tipOpen, setTipOpen] = useState(false)
  const itemName = plugin?.label ?? (isKettuToolbarItem(item) ? t(`toolbar.items.${item}`) : null)

  return (
    <ContextMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip
        key={drawnKey(button)}
        disabled={tooltipDisabled}
        open={tipOpen && !menuOpen}
        onOpenChange={setTipOpen}
      >
        <TooltipTrigger {...drawn} render={<ContextMenuTrigger render={button} />}>
          {children}
        </TooltipTrigger>
        <TooltipContent side="bottom" className={cn('px-2.25 py-1.5', tooltipClassName)}>
          {tooltip}
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent
        side="bottom"
        align="start"
        sideOffset={4}
        alignOffset={0}
        className="min-w-48"
      >
        {item && side ? (
          <>
            <ContextMenuGroup>
              <ContextMenuLabel>{itemName}</ContextMenuLabel>
              <ContextMenuItem
                onClick={() => moveToolbarItem(item, side === 'left' ? 'right' : 'left')}
              >
                <MenuGlyph icon={ArrowLeftRightIcon} />
                {t(side === 'left' ? 'toolbar.moveRight' : 'toolbar.moveLeft')}
              </ContextMenuItem>
              <ContextMenuItem onClick={() => hideToolbarItem(item)}>
                <MenuGlyph icon={ViewOffSlashIcon} />
                {t('toolbar.hide')}
              </ContextMenuItem>
            </ContextMenuGroup>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => customizeToolbar(item)}>
              <MenuGlyph icon={Settings02Icon} />
              {t('toolbar.customize')}
            </ContextMenuItem>
            {plugin && <PluginHomeItem plugin={plugin.plugin} />}
          </>
        ) : (
          <ContextMenuItem onClick={() => customizeToolbar('toggle')}>
            <MenuGlyph icon={Settings02Icon} />
            {t('toolbar.customize')}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** One customizable button in either the left or the right group of the corner's row. */
export function ToolbarItemButton({ item, side }: { item: ToolbarItem; side: ToolbarSide }) {
  if (item === 'pin') return <PinToolbarButton side={side} />
  if (item === 'search') return <SearchToolbarButton side={side} />
  if (item === 'activity') return <ActivityToolbarButton side={side} />
  if (item === 'terminal') return <TerminalToolbarButton side={side} />
  if (!isKettuToolbarItem(item)) return <PluginToolbarButton item={item} side={side} />
  return <ActionToolbarButton item={item} side={side} />
}

function PinToolbarButton({ side }: { side: ToolbarSide }) {
  const { t } = useTranslation('shell')
  const pinned = useSettingsStore((s) => s.settings.appearance.alwaysOnTop)
  const shortcut = useFormattedShortcut('toggleAlwaysOnTop')
  const ariaKey = useAriaShortcut('toggleAlwaysOnTop')
  const label = pinned ? t('topBar.unpinWindow') : t('topBar.pinWindow')
  const draw = useWindowAction()
  return (
    <ToolbarButtonShell
      item="pin"
      side={side}
      tooltip={
        <span>
          {label} <span className="opacity-60">{shortcut}</span>
        </span>
      }
      {...draw(
        <button
          type="button"
          data-toolbar-item="pin"
          data-toolbar-side={side}
          data-pin-window=""
          aria-label={label}
          aria-pressed={pinned}
          aria-keyshortcuts={ariaKey}
          onClick={toggleAlwaysOnTop}
          className={TITLE_BUTTON}
        />,
        { id: 'pin', place: side, label, pressed: pinned },
        (size = 16) => <Icon icon={PinIcon} size={size} />,
      )}
    >
      <Icon icon={PinIcon} size={16} />
    </ToolbarButtonShell>
  )
}

function SearchToolbarButton({ side }: { side: ToolbarSide }) {
  const { t } = useTranslation('sidebar')
  const searchOpen = useViewStore((s) => s.searchOpen)
  const shortcut = useFormattedShortcut('searchSessions')
  const ariaKey = useAriaShortcut('searchSessions')
  const name = t('nav.search')
  const ariaLabel = searchButtonLabel(name, shortcut)
  const draw = useWindowAction()
  return (
    <ToolbarButtonShell
      item="search"
      side={side}
      tooltip={
        <span>
          {name} <span className="opacity-60">{shortcut}</span>
        </span>
      }
      {...draw(
        <button
          type="button"
          data-toolbar-item="search"
          data-toolbar-side={side}
          data-sidebar-search=""
          aria-label={ariaLabel}
          aria-keyshortcuts={ariaKey}
          aria-haspopup="dialog"
          aria-expanded={searchOpen}
          onClick={() => showSearch(true)}
          className={TITLE_BUTTON}
        />,
        { id: 'search', place: side, label: name, pressed: searchOpen },
        (size = 16) => <Icon icon={Search01Icon} size={size} />,
      )}
    >
      <Icon icon={Search01Icon} size={16} />
    </ToolbarButtonShell>
  )
}

function ActivityToolbarButton({ side }: { side: ToolbarSide }) {
  const { t } = useTranslation('sidebar')
  const narrow = useNarrowWindow()
  const activityOpen = useViewStore((s) => s.sidebarView === 'activity' && sidebarInView(s, narrow))
  const counts = useActivityCounts()
  const name = t('nav.activity')
  const summary = activitySummaryText(t, counts)
  const tone = activityButtonTone(counts)
  const description = activityOpen
    ? summary
      ? `${summary}${t('activity.separator')}${t('nav.activityBack')}`
      : t('nav.activityBack')
    : (summary ?? undefined)

  const draw = useWindowAction()
  return (
    <ToolbarButtonShell
      item="activity"
      side={side}
      tooltipClassName={cn((summary || activityOpen) && 'flex-col items-start gap-0.5')}
      tooltip={
        <>
          <span>{name}</span>
          {summary && <span className="opacity-60">{summary}</span>}
          {activityOpen && <span className="opacity-60">{t('nav.activityBack')}</span>}
        </>
      }
      {...draw(
        <button
          type="button"
          data-toolbar-item="activity"
          data-toolbar-side={side}
          data-sidebar-activity=""
          data-active={activityOpen ? '' : undefined}
          data-activity-unread={counts.unreadCompleted > 0 ? '' : undefined}
          data-activity-unread-count={
            counts.unreadCompleted > 0 ? String(counts.unreadCompleted) : undefined
          }
          aria-label={name}
          aria-pressed={activityOpen}
          aria-description={description}
          onClick={toggleSidebarActivity}
          className={TITLE_BUTTON}
        />,
        { id: 'activity', place: side, label: name, pressed: activityOpen, mark: actionMark(tone) },
        (size = 16) => <Icon icon={Activity01Icon} size={size} />,
      )}
    >
      <Icon icon={Activity01Icon} size={16} />
      {tone && (
        <span
          aria-hidden
          data-activity-dot={tone}
          className={cn(
            'pointer-events-none absolute top-1.25 right-1.25 size-1.5 rounded-full shadow-[0_0_0_1.5px_var(--bg-sidebar)]',
            activityDotToneClass(tone),
          )}
        />
      )}
    </ToolbarButtonShell>
  )
}

function TerminalToolbarButton({ side }: { side: ToolbarSide }) {
  const { t } = useTranslation('shell')
  const panel = useFocusedTerminalPanel()
  const name = t('toolbar.items.terminal')
  const shortcut = useFormattedShortcut('toggleTerminal')
  const ariaKey = useAriaShortcut('toggleTerminal')
  const draw = useWindowAction()
  return (
    <ToolbarButtonShell
      item="terminal"
      side={side}
      tooltip={
        <span>
          {name} <span className="opacity-60">{shortcut}</span>
        </span>
      }
      {...draw(
        <button
          type="button"
          data-toolbar-item="terminal"
          data-toolbar-side={side}
          aria-label={name}
          aria-keyshortcuts={ariaKey}
          disabled={!panel}
          data-opens={TOOLBAR_ITEM_PART.terminal}
          onClick={() => runToolbarItem('terminal')}
          className={TITLE_BUTTON}
        />,
        { id: 'terminal', place: side, label: name, disabled: !panel },
        (size = 16) => <Icon icon={TOOLBAR_ITEM_ICON.terminal} size={size} />,
      )}
    >
      <Icon icon={TOOLBAR_ITEM_ICON.terminal} size={16} />
    </ToolbarButtonShell>
  )
}

function ActionToolbarButton({
  item,
  side,
}: {
  item: Exclude<KettuToolbarItem, 'pin' | 'search' | 'activity' | 'terminal'>
  side: ToolbarSide
}) {
  const { t } = useTranslation('shell')
  const overrides = useShortcutOverrides()
  const name = t(`toolbar.items.${item}`)
  const shortcutToken = toolbarItemShortcut(item, overrides)
  const shortcut = shortcutToken ? formatShortcut(shortcutToken) : null
  const draw = useWindowAction()
  return (
    <ToolbarButtonShell
      item={item}
      side={side}
      tooltip={
        shortcut ? (
          <span>
            {name} <span className="opacity-60">{shortcut}</span>
          </span>
        ) : (
          <span>{name}</span>
        )
      }
      {...draw(
        <button
          type="button"
          data-toolbar-item={item}
          data-toolbar-side={side}
          aria-label={name}
          data-opens={TOOLBAR_ITEM_PART[item]}
          onClick={() => runToolbarItem(item)}
          className={TITLE_BUTTON}
        />,
        { id: item, place: side, label: name },
        (size = 16) => <Icon icon={TOOLBAR_ITEM_ICON[item]} size={size} />,
      )}
    >
      <Icon icon={TOOLBAR_ITEM_ICON[item]} size={16} />
    </ToolbarButtonShell>
  )
}

function PluginToolbarButton({ item, side }: { item: ToolbarItem; side: ToolbarSide }) {
  const entry = useToolbarEntries().get(item)
  const [action] = useActions(entry ? [entry] : NO_ENTRIES, TOOLBAR_PLACE)
  const draw = useWindowAction()
  if (!action) return null
  const { label, plugin, icon, live, open } = action
  const glyph = (size = 16) =>
    live ? <Spinner className="size-4" /> : <Icon icon={icon} size={size} />
  return (
    <SlotSpot entry={action}>
      <ToolbarButtonShell
        item={item}
        side={side}
        plugin={action}
        tooltip={
          <span>
            {label} <span className="opacity-60">{plugin.title}</span>
          </span>
        }
        {...draw(
          <button
            type="button"
            data-toolbar-item={item}
            data-toolbar-side={side}
            aria-label={label}
            aria-busy={live || undefined}
            onClick={open}
            className={TITLE_BUTTON}
          />,
          { id: item, place: side, label },
          glyph,
        )}
      >
        {glyph()}
      </ToolbarButtonShell>
    </SlotSpot>
  )
}

const NO_ENTRIES: readonly PluginEntry[] = []

/**
 * Overflow menu button rendered at the start of the right toolbar group whenever one or more
 * optional buttons do not fit on one row. While Activity is folded, carries its status dot only for
 * what waits for the user; the menu's own row shows the rest.
 */
export function ToolbarMoreButton({ folded }: { folded: readonly ToolbarItem[] }) {
  if (folded.length === 0) return null
  return <ToolbarMoreButtonMenu folded={folded} />
}

function ToolbarMoreButtonMenu({ folded }: { folded: readonly ToolbarItem[] }) {
  const { t } = useTranslation('shell')
  const { t: ts } = useTranslation('sidebar')
  const pinned = useSettingsStore((s) => s.settings.appearance.alwaysOnTop)
  const overrides = useShortcutOverrides()
  const counts = useActivityCounts()
  const terminalPanel = useFocusedTerminalPanel()
  const entries = useToolbarEntries()
  const added = useActions(
    folded.flatMap((item) => entries.get(item) ?? []),
    TOOLBAR_PLACE,
  )
  const [menuOpen, setMenuOpen] = useState(false)
  const [tipOpen, setTipOpen] = useState(false)

  const activityFolded = folded.includes('activity')
  const activityTone = activityFolded ? activityButtonTone(counts) : null
  const buttonTone =
    activityTone === 'waiting' || activityTone === 'interrupted' ? activityTone : null
  const activitySummary = activityFolded ? activitySummaryText(ts, counts) : null
  const label = t('toolbar.more')
  const draw = useWindowAction()

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip open={tipOpen && !menuOpen} onOpenChange={setTipOpen}>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                draw(
                  <button
                    type="button"
                    data-toolbar-more=""
                    aria-label={label}
                    className={TITLE_BUTTON}
                  />,
                  { id: 'more', place: 'right', label, mark: actionMark(buttonTone) },
                  (size = 16) => <Icon icon={MoreHorizontalIcon} size={size} />,
                ).button
              }
            />
          }
        >
          <Icon icon={MoreHorizontalIcon} size={16} />
          {buttonTone && (
            <span
              aria-hidden
              data-activity-dot={buttonTone}
              className={cn(
                'pointer-events-none absolute top-1.25 right-1.25 size-1.5 rounded-full shadow-[0_0_0_1.5px_var(--bg-sidebar)]',
                activityDotToneClass(buttonTone),
              )}
            />
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom" className="px-2.25 py-1.5">
          {label}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" sideOffset={4} className="min-w-52">
        {folded.map((item) => {
          const shortcutToken = toolbarItemShortcut(item, overrides)
          const shortcut = shortcutToken ? formatShortcut(shortcutToken) : null
          if (item === 'pin') {
            if (pinned) {
              return (
                <DropdownMenuCheckboxItem key={item} checked onCheckedChange={toggleAlwaysOnTop}>
                  <MenuGlyph icon={PinIcon} />
                  <span>{t('topBar.unpinWindow')}</span>
                  {shortcut && <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>}
                </DropdownMenuCheckboxItem>
              )
            }
            return (
              <DropdownMenuItem key={item} onClick={toggleAlwaysOnTop}>
                <MenuGlyph icon={PinIcon} />
                <span>{t('toolbar.items.pin')}</span>
                {shortcut && <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>}
              </DropdownMenuItem>
            )
          }
          if (item === 'activity') {
            return (
              <DropdownMenuItem key={item} onClick={toggleSidebarActivity}>
                <MenuGlyph icon={Activity01Icon} />
                <span>{t('toolbar.items.activity')}</span>
                {activityTone && activitySummary && (
                  <span className="ml-auto inline-flex max-w-36 items-center gap-1.5 pl-4 text-small text-tertiary">
                    <span
                      aria-hidden
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        activityDotToneClass(activityTone),
                      )}
                    />
                    <span className="truncate">{activitySummary}</span>
                  </span>
                )}
              </DropdownMenuItem>
            )
          }
          if (!isKettuToolbarItem(item)) {
            const action = added.find(({ key }) => key === item)
            if (!action) return null
            return (
              <DropdownMenuItem key={item} disabled={action.live} onClick={action.open}>
                <MenuGlyph icon={action.icon} />
                <span>{action.label}</span>
              </DropdownMenuItem>
            )
          }
          return (
            <DropdownMenuItem
              key={item}
              disabled={item === 'terminal' && !terminalPanel}
              data-opens={TOOLBAR_ITEM_PART[item]}
              onClick={() => runToolbarItem(item)}
            >
              <MenuGlyph icon={TOOLBAR_ITEM_ICON[item]} />
              <span>{t(`toolbar.items.${item}`)}</span>
              {shortcut && <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>}
            </DropdownMenuItem>
          )
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => customizeToolbar()}>
          <MenuGlyph icon={Settings02Icon} />
          {t('toolbar.customize')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
