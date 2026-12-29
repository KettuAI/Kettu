// Header button and dropdown list for a session's side chats.

import { useMemo, useState } from 'react'
import {
  Chatting01Icon,
  Download04Icon,
  Layout2ColumnIcon,
  MinusSignIcon,
  PictureInPictureOnIcon,
  PlusSignIcon,
  SidebarRightIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { exportSideChat } from '@renderer/features/session/export-conversation'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { useWindowAction } from '@renderer/features/shell/window-actions'
import { drawnKey } from '@renderer/features/theme-components/hooks'
import { daysBefore, resetDay } from '@renderer/lib/format'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  setSideDefaultHome,
  sideAsked,
  useSidesStore,
  useSideWindow,
} from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import {
  openInFloat,
  openNewSide,
  openSideInPanel,
  pickSide,
  sideName,
  tidyFloats,
  toggleAllFloats,
} from './side-actions'
import { SideMark } from './side-parts'
import { useAskedSides } from './use-sides'
import './side-window.css'

export interface SideToolState {
  label: string
  open: boolean
  floatCount: number
  hasAny: boolean
  canTidy: boolean
  running: boolean
  dot?: 'news' | 'needs'
}

/**
 * The side chat button in a session's top bar.
 * When the session has zero open or past side chats, clicking directly opens a new side chat;
 * otherwise clicking opens the side chat list with open chats, past chats, default home toggle
 * and window management actions.
 */
export function SideHeaderButton({
  sessionId,
  side,
  shortcut,
  onFocusPane,
}: {
  sessionId: string
  side: SideToolState
  shortcut?: string
  onFocusPane?: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const [menuOpen, setMenuOpen] = useState(false)
  const draw = useWindowAction()
  const newSideShortcut = useFormattedShortcut('newSideChat')
  const defaultHome = useSidesStore((s) => s.defaultHome)
  const floats = useSideWindow(sessionId, (window) => window.floats)
  const sideDocs = useViewStore((s) => s.sideDocs[sessionId])
  const panelSideIds = useMemo(
    () => (sideDocs ?? []).filter((tab) => tab.kind === 'side').map((tab) => tab.id),
    [sideDocs],
  )
  const askedSides = useAskedSides(sessionId)
  const byId = useSessionsStore((s) => s.byId)
  const old = useThreadsStore(
    (s) => (s.replicas[sessionId]?.state?.session.sideChat?.entries.length ?? 0) > 0,
  )

  const openRows = useMemo(() => {
    const seen = new Set<string>()
    const list: { id: string; where: 'float' | 'panel' }[] = []
    for (const id of floats) {
      if (!seen.has(id)) {
        seen.add(id)
        list.push({ id, where: 'float' })
      }
    }
    for (const id of panelSideIds) {
      if (!seen.has(id)) {
        seen.add(id)
        list.push({ id, where: 'panel' })
      }
    }
    return list
  }, [floats, panelSideIds])

  const pastSides = useMemo(() => {
    const openSet = new Set(openRows.map((row) => row.id))
    return askedSides.filter((one) => !openSet.has(one.id))
  }, [askedSides, openRows])

  const showCount = side.floatCount > 1
  const dotNode = side.dot ? (
    <span
      aria-hidden
      data-tool="side"
      className={side.dot === 'needs' ? 'kp-bar-dot kp-bar-dot--needs' : 'kp-bar-dot'}
    />
  ) : null

  const iconNode = side.running ? (
    <TurnDots phase="working" className="size-3.5 text-(--control-on)" />
  ) : (
    <PaneIcon icon={Chatting01Icon} size={16} />
  )

  const pressed = side.open || menuOpen
  const hasMenu = side.hasAny || old

  const rawButton = (
    <button
      type="button"
      aria-label={side.label}
      aria-pressed={pressed}
      className={cn('kp-tool', showCount && 'kp-tool--count')}
      onClick={
        hasMenu
          ? onFocusPane
          : () => {
              onFocusPane?.()
              openNewSide(sessionId)
            }
      }
    />
  )
  const { button } = draw(
    rawButton,
    { id: 'side', place: 'page', label: side.label, pressed, mark: side.dot },
    (size = 16) => <PaneIcon icon={Chatting01Icon} size={size} />,
  )

  const buttonBody = (
    <>
      {iconNode}
      {showCount && <span>{side.floatCount}</span>}
      {dotNode}
    </>
  )

  const tooltipText = (
    <TooltipContent>
      <span>
        {side.label}
        {shortcut && (
          <>
            {' '}
            <span className="opacity-60">{shortcut}</span>
          </>
        )}
      </span>
    </TooltipContent>
  )

  if (!hasMenu) {
    return (
      <Tooltip key={drawnKey(button)}>
        <TooltipTrigger render={button}>{buttonBody}</TooltipTrigger>
        {tooltipText}
      </Tooltip>
    )
  }

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip key={drawnKey(button)} open={menuOpen ? false : undefined}>
        <TooltipTrigger render={<DropdownMenuTrigger render={button} />}>
          {buttonBody}
        </TooltipTrigger>
        {tooltipText}
      </Tooltip>
      <DropdownMenuContent align="end" className="ks-side-menu">
        <DropdownMenuGroup>
          <DropdownMenuItem
            onClick={() => {
              setMenuOpen(false)
              openNewSide(sessionId)
            }}
          >
            <MenuGlyph icon={PlusSignIcon} />
            <span className="min-w-0 flex-1 truncate">{t('session:side.new')}</span>
            {newSideShortcut && <DropdownMenuShortcut>{newSideShortcut}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        </DropdownMenuGroup>

        {openRows.length > 0 && (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('session:side.menu.open')}</DropdownMenuLabel>
            {openRows.map(({ id, where }) => {
              const summary = byId[id]
              const isWaiting = summary?.status === 'awaiting_permission'
              const isRunning = summary?.status === 'running' || summary?.status === 'starting'
              const meta = isWaiting
                ? t('session:side.waiting')
                : isRunning
                  ? t('session:side.replying')
                  : where === 'float'
                    ? t('session:side.inFloat')
                    : t('session:side.inPanel')
              return (
                <DropdownMenuItem
                  key={id}
                  onClick={() => {
                    setMenuOpen(false)
                    if (where === 'float') openInFloat(sessionId, id)
                    else openSideInPanel(sessionId, id)
                  }}
                >
                  {summary ? <SideMark side={summary} /> : <MenuGlyph icon={Chatting01Icon} />}
                  <span className="min-w-0 flex-1 truncate">
                    {summary && sideAsked(summary) ? sideName(summary) : t('session:side.new')}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 text-hint',
                      isWaiting ? 'text-(--attention)' : 'text-tertiary',
                    )}
                  >
                    {meta}
                  </span>
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuGroup>
        )}

        {pastSides.length > 0 && (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('session:side.menu.past')}</DropdownMenuLabel>
            {pastSides.map((one) => {
              const isWaiting = one.status === 'awaiting_permission'
              const isRunning = one.status === 'running' || one.status === 'starting'
              const meta = isWaiting
                ? t('session:side.waiting')
                : isRunning
                  ? t('session:side.replying')
                  : daysBefore(one.updatedAt) === 1
                    ? t('common:time.yesterdayTitle')
                    : resetDay(one.updatedAt)
              return (
                <div key={one.id} className="ks-side-menu__past">
                  <DropdownMenuItem
                    className="ks-side-menu__past-item"
                    onClick={() => {
                      setMenuOpen(false)
                      pickSide(sessionId, one.id)
                    }}
                  >
                    <SideMark side={one} />
                    <span className="min-w-0 flex-1 truncate">{sideName(one)}</span>
                    <span
                      className={cn(
                        'ks-side-menu__meta shrink-0 text-hint',
                        isWaiting ? 'text-(--attention)' : 'text-tertiary',
                      )}
                    >
                      {meta}
                    </span>
                  </DropdownMenuItem>
                  <div className="ks-side-menu__ops">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            className="kp-tool kp-tool--sm"
                            aria-label={t('session:side.menu.openFloat')}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation()
                              setMenuOpen(false)
                              openInFloat(sessionId, one.id)
                            }}
                          />
                        }
                      >
                        <PaneIcon icon={PictureInPictureOnIcon} size={14} />
                      </TooltipTrigger>
                      <TooltipContent>{t('session:side.menu.openFloat')}</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            className="kp-tool kp-tool--sm"
                            aria-label={t('session:side.menu.openPanel')}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation()
                              setMenuOpen(false)
                              openSideInPanel(sessionId, one.id)
                            }}
                          />
                        }
                      >
                        <PaneIcon icon={SidebarRightIcon} size={14} />
                      </TooltipTrigger>
                      <TooltipContent>{t('session:side.menu.openPanel')}</TooltipContent>
                    </Tooltip>
                  </div>
                </div>
              )
            })}
          </DropdownMenuGroup>
        )}

        <DropdownMenuSeparator />
        <div
          className="ks-side-menu__home"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <span className="ks-side-menu__home-label">{t('session:side.menu.defaultHome')}</span>
          <div className="ks-side-seg" role="radiogroup" aria-label={t('session:side.menu.defaultHome')}>
            <button
              type="button"
              role="radio"
              aria-checked={defaultHome === 'float'}
              data-active={defaultHome === 'float' ? '' : undefined}
              onClick={() => setSideDefaultHome('float')}
            >
              {t('session:side.inFloat')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={defaultHome === 'panel'}
              data-active={defaultHome === 'panel' ? '' : undefined}
              onClick={() => setSideDefaultHome('panel')}
            >
              {t('session:side.inPanel')}
            </button>
          </div>
        </div>

        {side.open && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {side.canTidy && (
                <DropdownMenuItem
                  onClick={() => {
                    setMenuOpen(false)
                    tidyFloats(sessionId)
                  }}
                >
                  <MenuGlyph icon={Layout2ColumnIcon} />
                  <span>{t('session:side.menu.tidy')}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={() => {
                  setMenuOpen(false)
                  toggleAllFloats(sessionId)
                }}
              >
                <MenuGlyph icon={MinusSignIcon} />
                <span className="min-w-0 flex-1 truncate">{t('session:side.menu.hideAll')}</span>
                {shortcut && <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}

        {old && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                setMenuOpen(false)
                const main = useSessionsStore.getState().byId[sessionId]
                if (main) exportSideChat(main)
              }}
            >
              <MenuGlyph icon={Download04Icon} />
              {t('session:side.exportOld')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
