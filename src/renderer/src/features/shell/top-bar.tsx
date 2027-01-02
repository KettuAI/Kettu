import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { OwnSidebarPage } from '@shared/settings'
import { ArrowRight01Icon, PinIcon, SidebarLeftIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { toggleAlwaysOnTop } from '@renderer/app/always-on-top'
import { useHistoryDialog } from '@renderer/app/history'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { BackForward } from '@renderer/features/shell/back-forward'
import { DebugMarker } from '@renderer/features/shell/debug-mode'
import { TITLE_BUTTON } from '@renderer/features/shell/title-button'
import { ToolbarButtonShell, ToolbarItemButton } from '@renderer/features/shell/toolbar-buttons'
import { useToolbarStore } from '@renderer/features/shell/toolbar-model'
import { useToolbarItems, useWindowAction } from '@renderer/features/shell/window-actions'
import { useNotices } from '@renderer/features/sidebar/notices'
import { hasCaptionButtons, isWeb } from '@renderer/lib/platform'
import { useAriaShortcut, useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { useWindowFullScreen } from '@renderer/lib/window-fullscreen'
import { useSettingsStore } from '@renderer/stores/settings'
import { toggleSidebar, useViewStore } from '@renderer/stores/view'
import { pageIcon } from '@renderer/features/sidebar/sidebar-pages'
import { useCaptioned, useCornered } from './corner'
import { useNarrowWindow, usePhoneWindow } from './narrow'
import { SHEET_HEAD, sheetHeadRef } from './sheet'
import { createShellResizeDeferrer } from './shell-resize'
import { leaveToggle, pointAtToggle } from './sidebar-peek'

const HistoryDialog = lazyPart(() =>
  import('@renderer/features/shell/history-dialog').then((m) => ({ default: m.HistoryDialog })),
)

/**
 * A sheet's head, as App Shell's chat bar: the title row's part over the sheet, which drags the
 * window. In the window's top left corner, with the sidebar hidden, it starts after the toggle,
 * Back and Forward; at the row's right end on Windows and Linux it ends before the window's buttons.
 */
export function TopBar({
  children,
  className,
  cornered: given,
}: {
  children: ReactNode
  className?: string
  /** Whether it may take the window's top left corner; with the sidebar shown, none does. */
  cornered?: boolean
}) {
  const corner = useCornered()
  const cornered = (given ?? true) && corner
  const captioned = useCaptioned()
  return (
    <header
      ref={sheetHeadRef}
      data-kettu-region="topbar"
      data-corner-head={(given ?? true) ? '' : undefined}
      className={cn(
        '@container/top-bar app-region-drag flex h-top-bar shrink-0 items-center gap-2.5 pr-3 pl-5',
        SHEET_HEAD,
        className,
        cornered && 'pl-(--corner-inset)',
      )}
    >
      {cornered && <CornerControlsSpace />}
      {children}
      {captioned && <CaptionSpace />}
    </header>
  )
}

/**
 * The title row over a page without tools of its own there: the page's icon and name, after the
 * page it is a part of, and what the page adds after them. A phone has no such row, and its page
 * starts with its title.
 */
export function PageHead({
  page,
  icon,
  title,
  parent,
  children,
}: {
  title: string
  /** The page this one is a part of, which its name leads back to. */
  parent?: { title: string; onOpen: () => void }
  children?: ReactNode
} & (
  | { page: OwnSidebarPage; icon?: undefined }
  /** A page that is not one of Kettu's own. */
  | { page?: undefined; icon: IconSvgElement }
)) {
  if (usePhoneWindow()) return null
  return (
    <TopBar>
      <span className="flex min-w-0 items-center gap-2 text-label font-medium text-primary">
        <Icon icon={icon ?? pageIcon(page)} size={16} />
        {parent && (
          <>
            <button
              type="button"
              onClick={parent.onOpen}
              className="-mx-1.5 shrink-0 rounded-md px-1.5 py-0.5 text-secondary outline-none hover:bg-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-control-on"
            >
              {parent.title}
            </button>
            <Icon icon={ArrowRight01Icon} size={13} color="var(--text-tertiary)" />
          </>
        )}
        <h1 className="truncate">{title}</h1>
      </span>
      {children}
    </TopBar>
  )
}

/** A page's title in the page itself, which only a phone shows: elsewhere PageHead has it. */
export const PAGE_TITLE = 'ui-as-page-title hidden phone:block'

/** 桌面端主窗口置顶一键切换按钮，位于左上角控件组。 */
export function WindowPinButton({ className }: { className?: string }) {
  const { t } = useTranslation('shell')
  const pinned = useSettingsStore((s) => s.settings.appearance.alwaysOnTop)
  const shortcut = useFormattedShortcut('toggleAlwaysOnTop')
  const ariaKey = useAriaShortcut('toggleAlwaysOnTop')
  if (isWeb) return null
  const label = pinned ? t('topBar.unpinWindow') : t('topBar.pinWindow')
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-pin-window=""
            aria-label={label}
            aria-pressed={pinned}
            aria-keyshortcuts={ariaKey}
            onClick={toggleAlwaysOnTop}
            className={cn(TITLE_BUTTON, className)}
          />
        }
      >
        <Icon icon={PinIcon} size={16} />
      </TooltipTrigger>
      <TooltipContent side="bottom" className="px-2.25 py-1.5">
        <span>
          {label} <span className="opacity-60">{shortcut}</span>
        </span>
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * The sidebar toggle, Back and Forward, and the user's left-group toolbar buttons in the window's
 * top left corner after the traffic lights, where they stay whether the sidebar shows or not; with
 * them the history dialog and debug mode's mark in a debug run.
 */
export function CornerControls() {
  const folded = useToolbarStore((s) => s.folded)
  const historyOpen = useHistoryDialog((s) => s.open)
  const [historyMounted, setHistoryMounted] = useState(historyOpen)
  if (historyOpen && !historyMounted) setHistoryMounted(true)

  const { left, showHistory } = useToolbarItems()
  const foldedSet = new Set(folded)
  const visibleLeft = left.filter((item) => !foldedSet.has(item))

  return (
    <>
      <SidebarToggle />
      {showHistory && <BackForward />}
      {visibleLeft.map((item) => (
        <ToolbarItemButton key={item} item={item} side="left" />
      ))}
      <DebugMarker />
      {historyMounted && (
        <PartBoundary>
          <HistoryDialog />
        </PartBoundary>
      )}
    </>
  )
}

/**
 * Keeps the corner controls clickable over a page head's drag region. Electron applies drag and
 * no-drag regions in document order, so a head that reaches the corner later in the document
 * would swallow clicks on the controls; this no-drag box comes after the whole frame.
 */
export function CornerDragHole() {
  return (
    <>
      <DragHole over=".ui-as-corner > .ui-as-corner__tools" />
      <DragHole over=".ui-as-corner > .kettu-side-head-actions" />
    </>
  )
}

interface HoleRect {
  left: number
  top: number
  width: number
  height: number
}

function DragHole({ over }: { over: string }) {
  const [rect, setRect] = useState<HoleRect | null>(null)
  // The right group closes up to the left one with the sidebar hidden, which resizes neither.
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const travel = useToolbarStore((s) => s.cornerTravel)
  const fullScreen = useWindowFullScreen()
  const sidebarStyle = useSettingsStore((s) => s.settings.appearance.sidebarStyle)
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  const uiSize = useSettingsStore((s) => s.settings.appearance.uiSize)
  useLayoutEffect(() => {
    const group = document.querySelector<HTMLElement>(over)
    const row = group?.parentElement
    if (!group || !row) return
    // While the sidebar's edge is dragged no head is under the row, so its end is soon enough.
    const drag = createShellResizeDeferrer(row, () => update())
    const update = (): void => {
      if (drag.defer()) return
      // Its place in the row, not on screen: while the sidebar slides it is still on its way there.
      const origin = row.getBoundingClientRect()
      const next: HoleRect = {
        left: origin.left + group.offsetLeft,
        top: origin.top + group.offsetTop,
        width: group.offsetWidth,
        height: group.offsetHeight,
      }
      setRect((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.height === next.height
          ? prev
          : next,
      )
    }
    // Observing measures it first, after the frame's own layout: a toggle never waits for one here.
    const observer = new ResizeObserver(update)
    observer.observe(group)
    observer.observe(row)
    window.addEventListener('resize', update)
    return () => {
      drag.dispose()
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [over, collapsed, travel, fullScreen, sidebarStyle, uiSize, zoom])
  if (!rect || rect.width === 0) return null
  return (
    <div
      aria-hidden
      className="app-region-no-drag pointer-events-none fixed"
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    />
  )
}

/**
 * As the corner's hole, for the sidebar floating over the page: the page heads' drag regions under
 * its top come later in the document and would take its clicks.
 */
export function PeekDragHole() {
  const hole = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const side = document.querySelector<HTMLElement>('.ui-as-app > .ui-as-side')
    const origin = side?.parentElement?.getBoundingClientRect()
    if (!side || !origin || !hole.current) return
    Object.assign(hole.current.style, {
      left: `${origin.left + side.offsetLeft}px`,
      top: `${origin.top + side.offsetTop}px`,
      width: `${side.offsetWidth}px`,
      height: `${side.offsetHeight}px`,
    })
  }, [])
  return <div ref={hole} aria-hidden className="app-region-no-drag pointer-events-none fixed" />
}

/**
 * Keeps the open narrow sidebar drawer and its backdrop scrim clickable over page heads' drag
 * regions on desktop, and marks an overlay layer so native browser views freeze beneath the drawer.
 */
export function DrawerDragHole() {
  return (
    <div
      aria-hidden
      data-overlay-layer=""
      className={cn(
        'app-region-no-drag pointer-events-none fixed inset-0',
        hasCaptionButtons && 'top-(--title-row)',
      )}
    />
  )
}

/** Reserves the corner controls' width in a head without moving the controls into that sheet. */
export function CornerControlsSpace({ className }: { className?: string; divided?: boolean }) {
  const measured = useToolbarStore((s) => s.cornerControlsWidth)
  return (
    <div aria-hidden data-corner-space="" className={cn('flex shrink-0 items-center', className)}>
      <span
        className="h-7 w-[max(0px,calc(var(--corner-controls)-var(--corner-overlap)))] shrink-0"
        style={
          measured != null ? ({ '--corner-controls': `${measured}px` } as CSSProperties) : undefined
        }
      />
    </div>
  )
}

/** Keeps a head clear of the window's own buttons at the title row's right end. */
export function CaptionSpace() {
  return <span aria-hidden data-caption-space="" className="w-(--caption-room) shrink-0" />
}

/**
 * Things side by side in a title bar. It is no region of its own: the buttons in it take clicks and
 * what is between them drags the window (globals.css).
 */
export function BarGroup({ children, className, ref, ...props }: ComponentProps<'div'>) {
  return (
    <div ref={ref} {...props} className={cn('flex items-center', className)}>
      {children}
    </div>
  )
}

/**
 * Room in a title bar that always drags the window, however long the title before it is. It comes
 * after that title, so a part of the title cut off over it takes nothing from it. `fixed` is only
 * the least room, for a bar whose other parts fill it. Beside a side panel, whose tabs keep room as
 * well, it gives way to a title already as short as BAR_TITLE lets it be.
 */
export function BarRoom({ fixed = false, className }: { fixed?: boolean; className?: string }) {
  // A browser's page has no window to drag, so its bar keeps no room for that.
  if (isWeb) return fixed ? null : <span className="flex-1" />
  return (
    <span
      aria-hidden
      data-bar-room=""
      className={cn(
        'app-region-drag self-stretch',
        fixed ? 'w-(--bar-room) flex-none' : 'min-w-3 shrink grow basis-(--bar-room)',
        className,
      )}
    />
  )
}

export function SidebarToggle({ className }: { className?: string }) {
  const { t } = useTranslation('shell')
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const drawer = useViewStore((s) => s.sidebarDrawer)
  // A narrow window's sidebar is a drawer, shown only while it is open.
  const shown = useNarrowWindow() ? drawer : !collapsed
  const { summary } = useNotices()
  // The sidebar shows over the page while the pointer is on this button, which says the same.
  const peeking = useViewStore((s) => s.sidebarPeek !== null)
  const button = useRef<HTMLButtonElement>(null)
  // Move focus out of the sidebar before collapsing makes it inert; a closing drawer, whose own
  // button App Shell would return it to is not drawn, gives it back to this one.
  useLayoutEffect(
    () =>
      useViewStore.subscribe((state, previous) => {
        const at = document.activeElement
        if (state.sidebarCollapsed && !previous.sidebarCollapsed) {
          if (at?.closest('.ui-as-side') && !at.closest('.kettu-ab-bar')) button.current?.focus()
        } else if (!state.sidebarDrawer && previous.sidebarDrawer) {
          if (
            !at ||
            at === document.body ||
            (at.closest('.ui-as-side') && !at.closest('.kettu-ab-bar'))
          ) {
            button.current?.focus()
          }
        }
      }),
    [],
  )
  // Hidden, the sidebar's notices are out of sight, so the toggle marks and names them.
  const notices = shown ? null : summary
  const label = shown ? t('topBar.hideSidebar') : t('topBar.showSidebar')
  const sidebarShortcut = useFormattedShortcut('toggleSidebar')
  const draw = useWindowAction()
  return (
    <ToolbarButtonShell
      tooltipDisabled={peeking}
      tooltipClassName={cn(notices && 'flex-col items-start gap-0.5')}
      tooltip={
        <>
          <span>
            {label} <span className="opacity-60">{sidebarShortcut}</span>
          </span>
          {notices?.labels.map((notice) => (
            <span key={notice} className="opacity-60">
              {notice}
            </span>
          ))}
        </>
      }
      {...draw(
        <button
          ref={button}
          type="button"
          data-sidebar-toggle=""
          aria-label={label}
          aria-expanded={shown}
          aria-description={notices?.name}
          onClick={toggleSidebar}
          onPointerEnter={(event) => event.pointerType !== 'touch' && pointAtToggle()}
          onPointerLeave={leaveToggle}
          className={cn(TITLE_BUTTON, className)}
        />,
        {
          id: 'sidebar',
          place: 'left',
          label,
          pressed: shown,
          mark: notices ? 'needs' : undefined,
        },
        (size = 16) => <Icon icon={SidebarLeftIcon} size={size} />,
      )}
    >
      <Icon icon={SidebarLeftIcon} size={16} />
      {notices && (
        <span
          aria-hidden
          className="absolute top-1.25 right-1.25 size-1.5 rounded-full bg-attention-dot shadow-[0_0_0_1.5px_var(--bg-sidebar)]"
        />
      )}
    </ToolbarButtonShell>
  )
}
