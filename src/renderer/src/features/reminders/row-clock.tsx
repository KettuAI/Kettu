import { useState } from 'react'
import { Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionReminder } from '@shared/session-reminders'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePendingReminder } from '@renderer/stores/reminders'
import { openTimeMenu, sessionTimeAsk, subjectOf } from './model'
import { reminderTime } from './times'

/** The quiet clock at a row's end while its session has a reminder ahead; a press changes it. */
export function RowClock({
  reminder,
  onOpen,
  onPopupOpenChange,
}: {
  reminder: SessionReminder
  /** Its tooltip or menu opened, in the place of the row's card. */
  onOpen?: () => void
  onPopupOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  const [mounted, setMounted] = useState(false)
  const label = t('remind.tooltip', { time: reminderTime(reminder.at) })
  return (
    <Tooltip
      onOpenChange={(open) => {
        if (open) {
          setMounted(true)
          onOpen?.()
        }
        onPopupOpenChange?.(open)
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setMounted(false)
      }}
    >
      <TooltipTrigger
        delay={300}
        render={
          <span
            role="button"
            tabIndex={-1}
            aria-label={label}
            data-kettu-slot="row-badge"
            data-reminder-clock=""
            className="inline-flex h-5 shrink-0 items-center rounded px-[3px] text-(--faint) outline-none hover:text-(--ink)"
            onMouseDown={(event) => event.preventDefault()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              onOpen?.()
              const { sessionId } = reminder
              openTimeMenu(sessionTimeAsk(sessionId, subjectOf(sessionId)), event.currentTarget)
            }}
          />
        }
      >
        <Glyph icon={Clock01Icon} size={13} />
      </TooltipTrigger>
      {mounted && (
        <TooltipContent side="right">
          <span className="flex max-w-60 flex-col gap-0.5">
            <span className="font-medium">{label}</span>
            {reminder.note && (
              <span className="wrap-anywhere opacity-75" dir="auto">
                {reminder.note}
              </span>
            )}
          </span>
        </TooltipContent>
      )}
    </Tooltip>
  )
}

/** The clock of a row without a card of its own to close, while a reminder is ahead. */
export function SessionClock({ sessionId }: { sessionId: string }) {
  const reminder = usePendingReminder(sessionId)
  return reminder && <RowClock reminder={reminder} />
}
