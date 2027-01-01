import { memo } from 'react'
import { Cancel01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import {
  askRestart,
  cancelRestart,
  useRestartOption,
} from '@renderer/features/sidebar/restart-model'
import { errorMessage, host } from '@renderer/lib/host'
import type { SteadySummary } from '@renderer/stores/session-nodes'
import { useSessionsStore } from '@renderer/stores/sessions'
import type { SessionHead } from './session-head'

/**
 * One line over the thread: a restart that waits or is under way, or that the extensions changed
 * since the session's agent started, which a restart takes in.
 */
export const RestartBanner = memo(function RestartBanner({
  summary,
  session,
}: {
  summary: SteadySummary
  session: SessionHead | undefined
}) {
  const { t } = useTranslation('sidebar')
  const option = useRestartOption(summary)
  const state = session?.restart ?? null
  if (!option || option.state === 'refused' || (!state && !session?.restartHint)) return null
  const { id } = summary
  const dismiss = (): void =>
    void host('sessions.dismissRestartHint', { sessionId: id }).catch((error: unknown) =>
      toast(errorMessage(error)),
    )
  const ask = (): void => {
    const current = useSessionsStore.getState().byId[id]
    if (current) void askRestart(current)
  }
  const message = t(state ? `restart.${state}` : 'restart.hint')
  return (
    <div className="ks-project-config-banner px-8 pt-2.5">
      <div
        data-thread-column=""
        className="ks-project-config-banner__card ks-restart-banner mx-auto flex w-full max-w-(--thread-column) items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs"
        role="status"
      >
        {state === 'running' ? (
          <RingSpinner aria-hidden className="size-3.5 shrink-0" />
        ) : (
          <HugeiconsIcon
            icon={RefreshIcon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3.5 shrink-0"
          />
        )}
        <span className="min-w-0 flex-1 truncate" title={message}>
          {message}
        </span>
        {state !== 'running' && (
          <button
            type="button"
            className="ks-project-config-banner__action"
            onClick={() => (state ? cancelRestart(id) : ask())}
          >
            {t(state ? 'restart.cancel' : 'restart.action')}
          </button>
        )}
        {!state && (
          <button
            type="button"
            className="ks-project-config-banner__close"
            aria-label={t('restart.dismiss')}
            onClick={dismiss}
          >
            <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} aria-hidden className="size-3" />
          </button>
        )}
      </div>
    </div>
  )
})
