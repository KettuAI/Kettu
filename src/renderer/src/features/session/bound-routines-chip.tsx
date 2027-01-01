// In the top bar, the Routines whose runs come into this session as new turns: their names, and
// from the menu each Routine's page or a new one bound here.

import { RepeatIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { RoutineView } from '@shared/routines'
import { Dropdown } from '@renderer/components/affect/app-shell'
import { GlideList } from '@renderer/components/glide-list'
import { boundRoutineItems, useBoundRoutines } from './bound-routines'
import { useHeaderChip } from './header-chip'

export function BoundRoutinesChip({
  sessionId,
  routines,
}: {
  sessionId: string
  routines: readonly RoutineView[]
}) {
  const { t } = useTranslation('session')
  const chip = useHeaderChip()
  if (routines.length === 0) return null
  const label =
    routines.length === 1
      ? t('routineChip.one', { name: routines[0]!.name })
      : t('routineChip.many', { count: routines.length })
  const off = routines.every((routine) => !routine.enabled)
  return (
    <Dropdown
      align="end"
      title={t('routineChip.title')}
      items={boundRoutineItems(sessionId, routines, {
        lost: t('routineChip.lost'),
        off: t('routineChip.off'),
        add: t('routineChip.add'),
      })}
      trigger={({ open, toggle }) =>
        chip(
          <button
            type="button"
            aria-label={label}
            title={label}
            aria-haspopup="menu"
            aria-expanded={open}
            data-tone={off ? 'background' : undefined}
            className="ks-chip app-region-no-drag"
            onClick={toggle}
          >
            <HugeiconsIcon
              icon={RepeatIcon}
              strokeWidth={1.9}
              aria-hidden
              className="size-3.25 shrink-0"
            />
            <span className="ks-chip__text ks-chip__full">
              {routines.length === 1 ? routines[0]!.name : label}
            </span>
            <span aria-hidden className="ks-chip__num ks-chip__short tabular">
              {routines.length}
            </span>
          </button>,
          {
            id: 'routines',
            label,
            count: String(routines.length),
            ...(off ? { tone: 'background' } : {}),
            pressed: open,
          },
          (size = 13) => (
            <HugeiconsIcon icon={RepeatIcon} strokeWidth={1.9} aria-hidden size={size} />
          ),
        )
      }
    />
  )
}

/** The chip in a Bot's top bar, for the Routines bound to the chat it shows. */
export function BotChatRoutinesChip({ sessionId }: { sessionId: string }) {
  const routines = useBoundRoutines(sessionId)
  if (routines.length === 0) return null
  return (
    <GlideList
      rows=".ks-chip"
      className="ks-glide-zone ks-header-chips @max-[520px]/top-bar:[&_.ks-chip\\_\\_text]:hidden"
      glideClassName="rounded-[7px]"
    >
      <BoundRoutinesChip sessionId={sessionId} routines={routines} />
    </GlideList>
  )
}
