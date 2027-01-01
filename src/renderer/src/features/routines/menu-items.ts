// The actions a routine offers, as the shell's menu lists them.

import {
  ArrowUpRight01Icon,
  Copy01Icon,
  Delete02Icon,
  PlayIcon,
  StopCircleIcon,
  Tick02Icon,
  ToggleOffIcon,
  ToggleOnIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { runSessionOf, type RoutineView } from '@shared/routines'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { routineUnseenKind } from './signal'

export interface MenuActions {
  /** The list's; the routine's page is already open. */
  onOpen?: () => void
  /** Opens the currently running session when activeRun.sessionId is present. */
  onViewRun?: () => void
  /** Opens the last run session when no run is active and lastRun.sessionId is present. */
  onViewLastRun?: () => void
  /** Marks unseen run results on this routine as read. */
  onMarkRead?: () => void
  /** Cancels the currently active run. */
  onStopRun?: () => void
  /** The list's; the page has Run now and its switch as buttons of their own. */
  onRunNow?: () => void
  /** Opens New routine prefilled with a copy of this routine. */
  onDuplicate?: () => void
  onToggle?: (enabled: boolean) => void
  onDelete: () => void
}

/** The actions as the shell's menu lists them. Active runs expose view/stop instead of Run now. */
export function routineMenu(
  routine: RoutineView,
  t: TFunction<'routines'>,
  {
    onOpen,
    onViewRun,
    onViewLastRun,
    onMarkRead,
    onStopRun,
    onRunNow,
    onDuplicate,
    onToggle,
    onDelete,
  }: MenuActions,
): MenuItem[] {
  const items: MenuItem[] = []
  if (onOpen) items.push({ label: t('menu.open'), icon: ArrowUpRight01Icon, onSelect: onOpen })
  if (onMarkRead && routineUnseenKind(routine) !== null) {
    items.push({ label: t('menu.markRead'), icon: Tick02Icon, onSelect: onMarkRead })
  }
  if (routine.activeRun) {
    if (onViewRun && runSessionOf(routine.activeRun)) {
      items.push({
        label: t('routine.viewRunningSession'),
        icon: ArrowUpRight01Icon,
        onSelect: onViewRun,
      })
    }
    if (onStopRun) {
      items.push({
        label: t('routine.stopRun'),
        icon: StopCircleIcon,
        danger: true,
        onSelect: onStopRun,
      })
    }
  } else {
    if (onViewLastRun && runSessionOf(routine.lastRun)) {
      items.push({
        label: t('menu.viewLastRun'),
        icon: ArrowUpRight01Icon,
        onSelect: onViewLastRun,
      })
    }
    if (onRunNow) {
      items.push({ label: t('routine.runNow'), icon: PlayIcon, onSelect: onRunNow })
    }
  }
  if (onDuplicate) {
    items.push({ label: t('routine.duplicate'), icon: Copy01Icon, onSelect: onDuplicate })
  }
  if (onToggle)
    items.push({
      label: t(routine.enabled ? 'menu.turnOff' : 'menu.turnOn'),
      icon: routine.enabled ? ToggleOffIcon : ToggleOnIcon,
      onSelect: () => onToggle(!routine.enabled),
    })
  items.push({
    label: t('routine.delete'),
    icon: Delete02Icon,
    danger: true,
    divider: items.length > 0,
    onSelect: onDelete,
  })
  return items
}
