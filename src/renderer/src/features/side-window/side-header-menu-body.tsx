// Lazy dropdown body of the top-bar side chat menu; loaded after first paint via `lazySoon`.

import { useMemo } from 'react'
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
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { exportSideChat } from '@renderer/features/session/export-conversation'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { daysBefore, resetDay } from '@renderer/lib/format'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { useSessionsStore } from '@renderer/stores/sessions'
import { setSideDefaultHome, sideAsked, useSidesStore, useSideWindow } from '@renderer/stores/sides'
import { useAwayTabs } from '@renderer/stores/tab-windows'
import { useViewStore } from '@renderer/stores/view'
import {
  openInFloat,
  openNewSide,
  openSideInPanel,
  pickSide,
  sideName,
  toggleAllFloats,
} from './side-actions'
import type { SideToolState } from './side-header-menu'
import { SideMark } from './side-parts'
import { tidyFloats } from './side-window-actions'
import { useAskedSides } from './use-sides'
import './side-window.css'

export function SideHeaderMenuBody({
  sessionId,
  side,
  shortcut,
  old,
  onClose,
}: {
  sessionId: string
  side: SideToolState
  shortcut?: string
  old: boolean
  onClose: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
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

  const away = useAwayTabs('side')
  const openRows = useMemo(() => {
    const inWindow = [...away].filter((id) => byId[id]?.parentId === sessionId)
    const seen = new Set<string>(inWindow)
    const list: { id: string; where: 'float' | 'panel' | 'window' }[] = inWindow.map((id) => ({
      id,
      where: 'window',
    }))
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
  }, [away, byId, sessionId, floats, panelSideIds])

  const pastSides = useMemo(() => {
    const openSet = new Set(openRows.map((row) => row.id))
    return askedSides.filter((one) => !openSet.has(one.id))
  }, [askedSides, openRows])

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuItem
          onClick={() => {
            onClose()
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
          <DropdownMenuLabel>{t('session:side.openGroup')}</DropdownMenuLabel>
          {openRows.map(({ id, where }) => {
            const summary = byId[id]
            const isWaiting = summary?.status === 'awaiting_permission'
            const isRunning = summary?.status === 'running' || summary?.status === 'starting'
            const meta = isWaiting
              ? t('session:side.waiting')
              : isRunning
                ? t('session:side.replying')
                : where === 'float'
                  ? t('session:side.homeFloat')
                  : where === 'window'
                    ? t('session:side.homeWindow')
                    : t('session:side.homePanel')
            return (
              <DropdownMenuItem
                key={id}
                onClick={() => {
                  onClose()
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
          <DropdownMenuLabel>{t('session:side.earlierGroup')}</DropdownMenuLabel>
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
                    onClose()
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
                          tabIndex={-1}
                          className="kp-tool kp-tool--sm"
                          aria-label={t('session:side.openAsFloat')}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation()
                            onClose()
                            openInFloat(sessionId, one.id)
                          }}
                        />
                      }
                    >
                      <PaneIcon icon={PictureInPictureOnIcon} size={14} />
                    </TooltipTrigger>
                    <TooltipContent>{t('session:side.openAsFloat')}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          tabIndex={-1}
                          className="kp-tool kp-tool--sm"
                          aria-label={t('session:side.openInPanel')}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation()
                            onClose()
                            openSideInPanel(sessionId, one.id)
                          }}
                        />
                      }
                    >
                      <PaneIcon icon={SidebarRightIcon} size={14} />
                    </TooltipTrigger>
                    <TooltipContent>{t('session:side.openInPanel')}</TooltipContent>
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
        <span className="ks-side-menu__home-label">{t('session:side.openInLabel')}</span>
        <SegmentedControl
          variant="tray"
          size="sm"
          aria-label={t('session:side.openInLabel')}
          value={defaultHome}
          onChange={setSideDefaultHome}
          options={[
            { value: 'float', label: t('session:side.homeFloat') },
            { value: 'panel', label: t('session:side.homePanel') },
          ]}
        />
      </div>

      {side.open && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            {side.canTidy && (
              <DropdownMenuItem
                onClick={() => {
                  onClose()
                  tidyFloats(sessionId)
                }}
              >
                <MenuGlyph icon={Layout2ColumnIcon} />
                <span>{t('session:side.tidy')}</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onClick={() => {
                onClose()
                toggleAllFloats(sessionId)
              }}
            >
              <MenuGlyph icon={MinusSignIcon} />
              <span className="min-w-0 flex-1 truncate">{t('session:side.hideAll')}</span>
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
              onClose()
              const main = useSessionsStore.getState().byId[sessionId]
              if (main) exportSideChat(main)
            }}
          >
            <MenuGlyph icon={Download04Icon} />
            {t('session:side.exportOld')}
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}
