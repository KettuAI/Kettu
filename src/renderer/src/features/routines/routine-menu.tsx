// The actions a routine offers, in its row's context menu and More menu, and in its page's.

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
import { useTranslation } from 'react-i18next'
import type { RoutineView } from '@shared/routines'
import { Icon } from '@renderer/components/affect/app-shell'
import { DropdownMenuItem, DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import type { MenuActions } from './menu-items'
import { routineUnseenKind } from './signal'

/** The same actions as a context menu's items. */
export function RoutineMenuItems({
  routine,
  onOpen,
  onViewRun,
  onViewLastRun,
  onMarkRead,
  onStopRun,
  onRunNow,
  onDuplicate,
  onToggle,
  onDelete,
}: { routine: RoutineView } & MenuActions) {
  const { t } = useTranslation('routines')
  const hasMarkRead = !!(onMarkRead && routineUnseenKind(routine) !== null)
  const hasRunningView = !!(routine.activeRun?.sessionId && onViewRun)
  const hasRunningStop = !!(routine.activeRun && onStopRun)
  const hasLastRunView = !!(!routine.activeRun && routine.lastRun?.sessionId && onViewLastRun)
  const hasRunNow = !!(!routine.activeRun && onRunNow)
  const actions = !!(
    onOpen ||
    hasMarkRead ||
    hasRunningView ||
    hasRunningStop ||
    hasLastRunView ||
    hasRunNow ||
    onDuplicate ||
    onToggle
  )
  return (
    <>
      {onOpen && (
        <DropdownMenuItem onClick={onOpen}>
          <Icon icon={ArrowUpRight01Icon} size={15} />
          {t('menu.open')}
        </DropdownMenuItem>
      )}
      {hasMarkRead && (
        <DropdownMenuItem onClick={onMarkRead}>
          <Icon icon={Tick02Icon} size={15} />
          {t('menu.markRead')}
        </DropdownMenuItem>
      )}
      {hasRunningView && (
        <DropdownMenuItem onClick={onViewRun}>
          <Icon icon={ArrowUpRight01Icon} size={15} />
          {t('routine.viewRunningSession')}
        </DropdownMenuItem>
      )}
      {hasRunningStop && (
        <DropdownMenuItem variant="destructive" onClick={onStopRun}>
          <Icon icon={StopCircleIcon} size={15} />
          {t('routine.stopRun')}
        </DropdownMenuItem>
      )}
      {hasLastRunView && (
        <DropdownMenuItem onClick={onViewLastRun}>
          <Icon icon={ArrowUpRight01Icon} size={15} />
          {t('menu.viewLastRun')}
        </DropdownMenuItem>
      )}
      {hasRunNow && (
        <DropdownMenuItem onClick={onRunNow}>
          <Icon icon={PlayIcon} size={15} />
          {t('routine.runNow')}
        </DropdownMenuItem>
      )}
      {onDuplicate && (
        <DropdownMenuItem onClick={onDuplicate}>
          <Icon icon={Copy01Icon} size={15} />
          {t('routine.duplicate')}
        </DropdownMenuItem>
      )}
      {onToggle && (
        <DropdownMenuItem onClick={() => onToggle(!routine.enabled)}>
          <Icon icon={routine.enabled ? ToggleOffIcon : ToggleOnIcon} size={15} />
          {t(routine.enabled ? 'menu.turnOff' : 'menu.turnOn')}
        </DropdownMenuItem>
      )}
      {actions && <DropdownMenuSeparator />}
      <DropdownMenuItem variant="destructive" onClick={onDelete}>
        <Icon icon={Delete02Icon} size={15} />
        {t('routine.delete')}
      </DropdownMenuItem>
    </>
  )
}
