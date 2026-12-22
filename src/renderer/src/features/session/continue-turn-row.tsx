import { PlayIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePane } from '@renderer/features/split/pane-context'
import { resetTime } from '@renderer/lib/format'
import { useAgentSwitchStore } from '@renderer/stores/agent-switch'
import { useStoppedTurn } from '@renderer/stores/continue-turn'

/** Continue at the end of a turn that stopped early. The composer below carries it out. */
export function ContinueTurnRow({
  sessionId,
  mustSwitch,
}: {
  sessionId: string
  mustSwitch: boolean
}) {
  const { t } = useTranslation('session')
  const paneId = usePane()?.paneId ?? null
  const hasPendingSwitch = useAgentSwitchStore((s) => Boolean(s.pending[sessionId]))
  const { turn, continuing } = useStoppedTurn(sessionId, { mustSwitch, hasPendingSwitch })
  if (!turn) return null
  const planned = turn.continuesAt !== null
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 pt-3.5">
      <Button
        type="button"
        variant="outline"
        size="compact"
        disabled={continuing}
        data-continue-turn={turn.reason}
        onClick={() => emitAppEvent({ kind: 'continue-turn', sessionId, paneId })}
      >
        {continuing ? (
          <Spinner data-icon="inline-start" />
        ) : (
          <Glyph icon={PlayIcon} size={14} data-icon="inline-start" />
        )}
        {t(planned ? 'continueTurn.now' : 'continueTurn.continue')}
      </Button>
      {turn.continuesAt !== null && (
        <span className="min-w-0 text-small wrap-anywhere tabular text-secondary">
          {t('continueTurn.planned', { time: resetTime(turn.continuesAt) })}
        </span>
      )}
    </div>
  )
}
