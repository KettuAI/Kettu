import { useMemo, useRef, useState } from 'react'
import { ArrowDown01Icon, Download04Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { exportSideChat } from '@renderer/features/session/export-conversation'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { daysBefore, resetDay } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { ownTab } from '@renderer/lib/window-role'
import { useSessionsStore } from '@renderer/stores/sessions'
import { sideAsked, useSideWindow } from '@renderer/stores/sides'
import { useAwayTabs } from '@renderer/stores/tab-windows'
import { useViewStore } from '@renderer/stores/view'
import { sideName } from './side-actions'
import { SideMark } from './side-parts'

/** The side chat's name, a button listing the session's side chats with where each lives. */
export function SideList({
  sessionId,
  side,
  sides,
  old,
  onPick,
}: {
  sessionId: string
  side: SessionSummary | undefined
  sides: readonly SessionSummary[]
  old: boolean
  onPick: (sideId: string) => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const floats = useSideWindow(sessionId, (window) => window.floats)
  const sideDocs = useViewStore((s) => s.sideDocs[sessionId])
  const panelSideIds = useMemo(
    () => (sideDocs ?? []).filter((tab) => tab.kind === 'side').map((tab) => tab.id),
    [sideDocs],
  )
  const away = useAwayTabs('side')
  // A window of its own hears of no floats, and has no side panel.
  const placed = ownTab() === null
  const waiting = sides.some((one) => one.id !== side?.id && one.status === 'awaiting_permission')
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <button
        ref={anchor}
        type="button"
        className="ks-side__name"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <span className="truncate">{side && sideAsked(side) ? sideName(side) : t('side.new')}</span>
        <Glyph icon={ArrowDown01Icon} size={13} />
        {waiting && <span className="ks-side__dot" />}
      </button>
      <DropdownMenuContent anchor={anchor} align="start" className="w-75">
        {sides.map((one) => {
          const inFloat = placed && floats.includes(one.id)
          const inPanel = placed && panelSideIds.includes(one.id)
          const isWaiting = one.status === 'awaiting_permission'
          const isRunning = one.status === 'running' || one.status === 'starting'
          const meta = isWaiting
            ? t('side.waiting')
            : isRunning
              ? t('side.replying')
              : away.has(one.id)
                ? t('side.homeWindow')
                : inFloat
                  ? t('side.homeFloat')
                  : inPanel
                    ? t('side.homePanel')
                    : daysBefore(one.updatedAt) === 1
                      ? t('common:time.yesterdayTitle')
                      : resetDay(one.updatedAt)
          return (
            <DropdownMenuItem key={one.id} onClick={() => onPick(one.id)}>
              <SideMark side={one} />
              <span className="min-w-0 flex-1 truncate">{sideName(one)}</span>
              <span
                className={cn(
                  'shrink-0 text-hint',
                  isWaiting ? 'text-(--attention)' : 'text-tertiary',
                )}
              >
                {meta}
              </span>
              <span className="flex w-3.5 shrink-0 justify-center">
                {one.id === side?.id && <Glyph icon={Tick02Icon} size={13} />}
              </span>
            </DropdownMenuItem>
          )
        })}
        {old && (
          <>
            {sides.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              onClick={() => {
                const main = useSessionsStore.getState().byId[sessionId]
                if (main) exportSideChat(main)
              }}
            >
              <MenuGlyph icon={Download04Icon} />
              {t('side.exportOld')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
