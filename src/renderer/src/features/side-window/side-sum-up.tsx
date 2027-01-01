import { ArrowMoveUpLeftIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { sideAsked, useSideWindow } from '@renderer/stores/sides'
import type { SidePlaceKind } from './side-context'
import { sumUpSide } from './side-window-actions'

/** Has the side chat summed up for the main conversation, once there is something to sum up. */
export function SideSumUp({
  sessionId,
  side,
  place,
}: {
  sessionId: string
  side: SessionSummary
  place: SidePlaceKind
}) {
  const { t } = useTranslation('session')
  const digesting = useSideWindow(sessionId, (window) => window.digesting.includes(side.id))
  if (!sideAsked(side)) return null
  const answered = side.lastTurn != null || side.status === 'ready'
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="ks-side__sum"
            disabled={!answered || digesting}
            onClick={() => void sumUpSide(sessionId, side.id, place)}
          />
        }
      >
        {digesting ? (
          <Spinner className="size-3.5" />
        ) : (
          <Glyph icon={ArrowMoveUpLeftIcon} size={14} />
        )}
        <span>{digesting ? t('side.summingUp') : t('side.sumUp')}</span>
      </TooltipTrigger>
      <TooltipContent>{t('side.sumUpNote')}</TooltipContent>
    </Tooltip>
  )
}
