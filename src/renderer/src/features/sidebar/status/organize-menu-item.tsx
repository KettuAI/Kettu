import { ArrowTurnBackwardIcon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { isSettled } from '@shared/session-organization'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { canOrganize, organizeSessions } from './organization-actions'
import { useStatusGrouping } from './status-prefs'

/**
 * Settle, or Move to active for settled ones, in a session's menu while the sidebar lists by
 * status; by project the menu stays as it was.
 */
export function OrganizeMenuItem(props: {
  summaries: readonly SessionSummary[]
  onDone?: () => void
}) {
  // By project nothing of it is worked out at all.
  return useStatusGrouping() ? <OrganizeItem {...props} /> : null
}

function OrganizeItem({
  summaries,
  onDone,
}: {
  summaries: readonly SessionSummary[]
  onDone?: () => void
}) {
  const { t } = useTranslation('sidebar')
  const eligible = summaries.filter((summary) => canOrganize(summary))
  if (eligible.length === 0) return null
  // Several picked: settle them all unless every one is settled already.
  const settle = !eligible.every((summary) => isSettled(summary))
  return (
    <DropdownMenuItem
      data-status-organize-item={settle ? 'settle' : 'active'}
      onClick={() => {
        onDone?.()
        void organizeSessions(
          eligible.map((summary) => summary.id),
          settle,
        )
      }}
    >
      <MenuGlyph icon={settle ? CheckmarkCircle02Icon : ArrowTurnBackwardIcon} />
      {t(settle ? 'status.settle' : 'status.moveToActive')}
    </DropdownMenuItem>
  )
}
