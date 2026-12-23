import { useMemo } from 'react'
import { Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { useHostLabel } from '@renderer/features/sidebar/host-label'
import { useUnreadMarkBlock } from '@renderer/stores/hosts'
import { useRemindersStore } from '@renderer/stores/reminders'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { sessionTimeAsk } from './model'
import { TimeItems } from './time-items'

/** Remind me later, with its times; while the session's computer is away it says why it cannot. */
export function ReminderMenu({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('sidebar')
  const { id } = summary
  const hostId = hostOfSession(summary)
  const targets = useMemo(() => [{ hostId, shown: false }], [hostId])
  const block = useUnreadMarkBlock(targets, false)
  const hostName = useHostLabel(hostId)
  // Read anew when the reminder changes under the open menu.
  useRemindersStore((s) => s.openBySession[id])
  if (block) {
    return (
      <DropdownMenuItem disabled data-reason="" className="h-auto items-start py-1.5">
        <Glyph icon={Clock01Icon} size={15} className="mt-0.5 shrink-0 text-icon" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{t('remind.menu')}</span>
          <span className="mt-0.5 text-caption leading-snug text-tertiary">
            {t('row.unreadBlocked.offline', { host: hostName })}
          </span>
        </span>
      </DropdownMenuItem>
    )
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={Clock01Icon} />
        {t('remind.menu')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-52">
        <TimeItems ask={sessionTimeAsk(id, sessionTitle(summary))} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
