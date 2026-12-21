import { memo, useState } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  MoreHorizontalIcon,
  PlayIcon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RoutineView } from '@shared/routines'
import {
  resolveProjectRoutineClickTarget,
  resolveProjectRoutineEndSignal,
} from '@shared/sidebar-project-routines'
import { INDENT_PAD, ROW_PAD } from '@shared/sidebar-tree'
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
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { formatBadgeCount } from '@renderer/features/overview/inbox-model'
import { openActiveRun, openLastRun } from '@renderer/features/routines/actions'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openRoutine, useViewStore } from '@renderer/stores/view'
import { SidebarRunningPill } from './nav-ends'
import { RowBody, RowEnd } from './session-indicator'

function hasCachedRoutineSession(routineId: string, sessionId: string): boolean {
  if (useSessionsStore.getState().byId[sessionId]) return true
  return Boolean(
    useRoutinesStore
      .getState()
      .runs[routineId]?.items.some((item) => item.session?.id === sessionId),
  )
}

/**
 * A project-bound standalone routine listed inside its owning project folder: 30 px row at the
 * same 30 px indent as session rows, with live routine status signals in the end slot and quick
 * actions in its context and More menus.
 */
export const RoutineRow = memo(function RoutineRow({
  routine,
  indent = true,
}: {
  routine: RoutineView
  indent?: boolean
}) {
  const { t } = useTranslation(['sidebar', 'routines'])
  const hostId = routineHost(routine.id)
  const otherHost = useOtherHost(hostId)
  const away = isAway(otherHost?.connection ?? null)
  const disabled = !routine.enabled
  const name = routine.name.trim() || t('routines:routine.untitled')

  const current = useViewStore((s) => {
    if (s.settings.open) return false
    if (s.main.kind === 'routine') return s.main.routineId === routine.id
    if (s.main.kind === 'session') {
      return (
        s.main.sessionId === routine.activeRun?.sessionId ||
        s.main.sessionId === routine.lastRun?.sessionId
      )
    }
    return false
  })

  const endSignal = resolveProjectRoutineEndSignal(routine, { away })
  const hasEndContent = disabled || endSignal !== null

  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)

  const handleClick = () => {
    const target = resolveProjectRoutineClickTarget(routine, {
      away,
      hasSession: (sessionId) => hasCachedRoutineSession(routine.id, sessionId),
    })
    if (target.kind === 'active-run') {
      void openActiveRun(routine).catch(() => openRoutine(routine.id))
      return
    }
    if (target.kind === 'last-run') {
      void openLastRun(routine).catch(() => openRoutine(routine.id))
      return
    }
    openRoutine(routine.id)
  }

  const menuItems =
    menuMounted || moreMounted ? <RoutineRowMenuItems routine={routine} away={away} /> : null

  const rowButton = (
    <button
      type="button"
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      data-routine-id={routine.id}
      tabIndex={-1}
      title={name}
      aria-current={current ? 'page' : undefined}
      className={cn('ui-as-side__item ui-as-chat-row__link select-none', away && 'text-(--faint)!')}
      onClick={handleClick}
      onKeyDown={(event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreMounted(true)
          setMoreOpen(true)
        }
      }}
      style={{ paddingLeft: indent ? INDENT_PAD : ROW_PAD, WebkitTouchCallout: 'none' }}
    >
      <RowBody>
        <span
          className={cn(
            'ui-as-chat-row__logo relative',
            disabled ? 'text-tertiary' : 'text-secondary',
          )}
        >
          <Glyph icon={TimeScheduleIcon} size={16} />
        </span>
        <span className={cn('ui-as-side__text', disabled && 'text-tertiary')} dir="auto">
          {name}
        </span>
        <RowEnd empty={!hasEndContent}>
          {disabled && (
            <span className="shrink-0 text-[11.5px] font-normal text-tertiary">
              {t('sidebar:routine.off')}
            </span>
          )}
          {endSignal?.kind === 'waiting' && (
            <span
              role="img"
              aria-label={t('routines:signal.waiting', { count: endSignal.count })}
              title={t('routines:signal.waiting', { count: endSignal.count })}
              className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-attention px-1 text-[11px] leading-none font-semibold text-attention-foreground tabular"
            >
              {formatBadgeCount(endSignal.count)}
            </span>
          )}
          {endSignal?.kind === 'running' && (
            <SidebarRunningPill
              count={endSignal.count}
              label={t('routines:signal.running', { count: endSignal.count })}
              className="ml-0"
            />
          )}
          {endSignal?.kind === 'failed' && (
            <span
              role="img"
              aria-label={t('routines:signal.failed')}
              title={t('routines:signal.failed')}
              className="grid size-4 shrink-0 place-items-center text-danger"
            >
              <Glyph icon={Alert02Icon} size={14} />
            </span>
          )}
        </RowEnd>
      </RowBody>
    </button>
  )

  return (
    <li className="relative flex shrink-0 flex-col">
      <div
        className="ui-as-chat-row"
        data-indent={indent ? '' : undefined}
        data-menu={menuOpen || moreOpen || undefined}
        data-has-tools="1"
      >
        <ContextMenu
          onOpenChange={(next) => {
            setMenuOpen(next)
            if (next) setMenuMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setMenuMounted(false)
          }}
        >
          <ContextMenuTrigger render={rowButton} />
          {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>
        <span className="ui-as-chat-row__tools">
          <DropdownMenu
            open={moreOpen}
            onOpenChange={(next) => {
              setMoreOpen(next)
              if (next) setMoreMounted(true)
            }}
            onOpenChangeComplete={(next) => {
              if (!next) setMoreMounted(false)
            }}
          >
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t('sidebar:row.moreFor', { title: name })}
                  title={t('sidebar:row.more')}
                  className="ui-as-chat-row__tool"
                />
              }
            >
              <Glyph icon={MoreHorizontalIcon} size={15} />
            </DropdownMenuTrigger>
            {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
          </DropdownMenu>
        </span>
      </div>
    </li>
  )
})

function RoutineRowMenuItems({ routine, away }: { routine: RoutineView; away: boolean }) {
  const { t } = useTranslation(['sidebar', 'routines'])
  const lastRunSessionId = routine.lastRun?.sessionId ?? null
  const canViewLastRun = Boolean(
    lastRunSessionId && (!away || hasCachedRoutineSession(routine.id, lastRunSessionId)),
  )
  const canRunNow = !away && !routine.activeRun

  return (
    <DropdownMenuGroup>
      <DropdownMenuItem onClick={() => openRoutine(routine.id)}>
        <MenuGlyph icon={ArrowUpRight01Icon} />
        {t('sidebar:routine.open')}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!canRunNow}
        onClick={() => {
          void useRoutinesStore
            .getState()
            .runNow(routine.id)
            .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
        }}
      >
        <MenuGlyph icon={PlayIcon} />
        {t('routines:routine.runNow')}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={!canViewLastRun}
        onClick={() => {
          void openLastRun(routine).catch((error: unknown) =>
            toast(errorMessage(error), undefined, { tone: 'warning' }),
          )
        }}
      >
        <MenuGlyph icon={ArrowUpRight01Icon} />
        {t('routines:menu.viewLastRun')}
      </DropdownMenuItem>
    </DropdownMenuGroup>
  )
}
