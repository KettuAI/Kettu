import { useState, type MouseEvent } from 'react'
import {
  AlertCircleIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  isLatestLimitContinueNotice,
  resolveLimitContinueDisplay,
} from '@shared/limit-reached-notice'
import { failedTurnRetryContent } from '@shared/thread'
import { retryTurn } from '@renderer/app/actions'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { CopyButton } from '@renderer/features/git/copy-button'
import { limitPhrase, resetTime } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import {
  dispatchCancelContinue,
  remoteSessionActionError,
} from '@renderer/lib/remote-session-compat'
import { cn } from '@renderer/lib/utils'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import {
  getAgentProviderConfig,
  getHostProviderState,
  officialSourceOff,
  usableBoundProvidersFor,
} from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useFindRevealNonce } from '@renderer/stores/find'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { dismissTurnFailedNotice, useThreadsStore } from '@renderer/stores/threads'
import { ConfirmedLink } from '../link-confirm'
import { FailedActions } from '../session-states'
import { splitLinks } from './text-links'

/**
 * Retry and Report a problem under the notice of a failed turn, while it ends the latest turn and
 * the session is free. Retry sends the turn's message again under its own entry (or continues in
 * place when the loaded page was cut after the turn's opening prompt).
 */
export function FailedTurnActions({
  sessionId,
  entryId,
  error,
  providerKey,
}: {
  sessionId: string
  entryId: string
  /** What the report carries as the error. */
  error: string
  /** Set when a model gateway refused the turn: the way to its key goes first. */
  providerKey?: { providerId: string | null }
}) {
  const { t } = useTranslation('session')
  const content = useThreadsStore((s) => failedTurnRetryContent(s.replicas[sessionId], entryId))
  const agentId = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.agentId)
  const hostId = useSessionsStore((s) => {
    const summary = s.byId[sessionId]
    return summary ? hostOfSession(summary) : null
  })
  const [retrying, setRetrying] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  if (!content) return null
  const retry = () => {
    setRetrying(true)
    setFailed(null)
    // Held after a success: the actions go once the turn that starts reaches the replica.
    retryTurn(sessionId, content).catch((e: unknown) => {
      setFailed(errorMessage(e))
      setRetrying(false)
    })
  }
  const checkKey = () =>
    providerKey?.providerId
      ? openHostSettingsItem(hostId, 'providers', providerKey.providerId)
      : openHostSettingsItem(hostId, 'agents', agentId ?? null)
  return (
    <>
      <FailedActions
        action={
          providerKey && (
            <Button type="button" size="compact" onClick={checkKey}>
              {t('failed.checkProviderKey')}
            </Button>
          )
        }
        className="col-start-2 mt-2 min-w-0"
        onRetry={retry}
        retrying={retrying}
        report={{ hostId, sessionId, ...(agentId ? { agentId } : {}) }}
        origin="turn"
        error={error}
      />
      {failed && (
        <p className="col-start-2 mt-1 min-w-0 text-small wrap-anywhere text-danger">{failed}</p>
      )}
    </>
  )
}

/** Whether the session's agent has a source on, its own account included, besides the one in use. */
function hasOtherProvider(sessionId: string, hostId: string | null): boolean {
  const session = useThreadsStore.getState().replicas[sessionId]?.state?.session
  if (!session) return false
  const { agentId, provider: used } = session
  const state = getHostProviderState(hostId)
  // Not read yet: the menu reads them as it opens.
  if (!state?.loaded) return !state?.unsupported
  const config = getAgentProviderConfig(hostId, agentId)
  const status = agentsOn(useAgentsStore.getState(), hostId).byId[agentId]
  if (used && status && !officialSourceOff({ loaded: true, config }, status)) {
    if (status.signIn !== 'required' && status.account?.kind !== 'none') return true
  }
  return usableBoundProvidersFor(agentId, config, state.providers).some(
    ({ provider }) => provider.id !== used?.providerId,
  )
}

/**
 * Actions under a protocol conversion failure notice: "Use another provider" and "Retry".
 */
export function ProtocolConversionFailedActions({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const { t } = useTranslation(['session', 'common'])
  const content = useThreadsStore((s) => failedTurnRetryContent(s.replicas[sessionId], entryId))
  const [retrying, setRetrying] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  if (!content) return null
  const retry = (): void => {
    setRetrying(true)
    setFailed(null)
    retryTurn(sessionId, content).catch((e: unknown) => {
      setFailed(errorMessage(e))
      setRetrying(false)
    })
  }
  const useAnotherProvider = (event: MouseEvent<HTMLElement>): void => {
    // The composer under this very thread: split panes and kept sessions draw other ones beside it.
    const trigger = event.currentTarget
      .closest('.ks-session')
      ?.querySelector<HTMLElement>('.kettu-agent-picker [data-model-picker-trigger]:enabled')
    const summary = useSessionsStore.getState().byId[sessionId]
    const hostId = summary ? hostOfSession(summary) : null
    if (trigger && hasOtherProvider(sessionId, hostId)) trigger.click()
    else openHostSettingsItem(hostId, 'providers', null)
  }
  return (
    <>
      <div className="col-start-2 mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
        <Button type="button" size="compact" disabled={retrying} onClick={useAnotherProvider}>
          {t('protocolConversion.useAnotherProvider')}
        </Button>
        <Button type="button" size="compact" variant="outline" disabled={retrying} onClick={retry}>
          {retrying ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <HugeiconsIcon
              icon={RefreshIcon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-start"
            />
          )}
          {t('common:actions.retry')}
        </Button>
      </div>
      {failed && (
        <p className="col-start-2 mt-1 min-w-0 text-small wrap-anywhere text-danger">{failed}</p>
      )}
    </>
  )
}

/**
 * Under the notice of a turn that a used-up plan window stopped: when Kettu sends the session a
 * message to carry on, why automatic continue was paused up front (cold cache), or that the user
 * stopped it. Only the thread's last error notice shows it.
 */
export function LimitContinueLine({ sessionId, entryId }: { sessionId: string; entryId: string }) {
  const { t } = useTranslation('session')
  const origin = useSessionsStore((s) => s.byId[sessionId]?.origin)
  const lastTurn = useSessionsStore((s) => s.byId[sessionId]?.lastTurn)
  const latest = useThreadsStore((s) =>
    isLatestLimitContinueNotice(s.replicas[sessionId]?.state, entryId),
  )
  const [stopping, setStopping] = useState(false)
  const display = resolveLimitContinueDisplay(lastTurn)
  // User-facing sessions show the dedicated hold card at the end of the thread instead of duplicating here.
  if (origin !== 'subagent' && origin !== 'bot_work') return null
  if (!latest || !display) return null
  const limit = lastTurn?.limit ? limitPhrase(lastTurn.limit) : ''
  const planned = display.kind === 'planned'
  const statusText = planned
    ? limit
      ? t('continueLimit.plannedWithLimit', { time: resetTime(display.continuesAt), limit })
      : t('continueLimit.planned', { time: resetTime(display.continuesAt) })
    : t('continueLimit.off')
  const stop = (): void => {
    setStopping(true)
    dispatchCancelContinue(sessionId)
      .catch((error: unknown) =>
        toast(
          remoteSessionActionError(
            'sessions.cancelContinue',
            sessionId,
            error,
            t('continueLimit.cancelFailed'),
          ),
        ),
      )
      .finally(() => setStopping(false))
  }
  return (
    <div
      className={cn(
        'col-start-2 mt-2 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-small',
        planned ? 'text-foreground' : 'text-secondary',
      )}
    >
      <span className="inline-flex min-w-0 items-start gap-1.5" data-selectable="">
        <HugeiconsIcon
          icon={Clock01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0"
        />
        <span className={cn('min-w-0 wrap-anywhere tabular', planned && 'font-medium')}>
          {statusText}
        </span>
      </span>
      {planned && (
        <Button type="button" variant="outline" size="xs" disabled={stopping} onClick={stop}>
          {t('continueLimit.cancel')}
        </Button>
      )}
    </div>
  )
}

function errorPreviewLine(title: string, description?: string): string {
  const source = (description?.trim() || title).replace(/\r\n/g, '\n')
  return (
    source
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? title
  )
}

/**
 * Compact neutral summary bar for a `turn_failed` notice that has already recovered or been
 * superseded by subsequent output/turns. Collapses by default to avoid visual clutter while
 * letting the user expand full error details for troubleshooting or permanently dismiss it.
 */
export function RecoveredTurnFailedNotice({
  sessionId,
  entryId,
  title,
  description,
  className,
}: {
  sessionId: string
  entryId: string
  title: string
  description?: string
  className?: string
}) {
  const { t } = useTranslation('session')
  const [expanded, setExpanded] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const revealNonce = useFindRevealNonce(sessionId, entryId)
  const [lastRevealNonce, setLastRevealNonce] = useState(revealNonce)
  if (revealNonce > lastRevealNonce) {
    setLastRevealNonce(revealNonce)
    if (!expanded) setExpanded(true)
  }

  const preview = errorPreviewLine(title, description)
  const fullError = description ? `${title}\n${description}` : title

  const dismiss = (): void => {
    if (dismissing) return
    setDismissing(true)
    dismissTurnFailedNotice(sessionId, entryId).catch(() => {
      setDismissing(false)
      toast(t('thread.turnFailedRecovered.dismissFailed'))
    })
  }

  return (
    <div
      className={cn('ks-recovered-notice', className)}
      data-entry-id={entryId}
      data-expanded={expanded || undefined}
    >
      <div className="ks-recovered-notice__row">
        <button
          type="button"
          className="ks-recovered-notice__toggle-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <HugeiconsIcon
            icon={AlertCircleIcon}
            size={14}
            strokeWidth={1.9}
            aria-hidden
            className="ks-recovered-notice__icon"
          />
          <span className="ks-recovered-notice__summary">
            {t('thread.turnFailedRecovered.summary')}
          </span>
          {preview && (
            <>
              <span aria-hidden className="ks-recovered-notice__sep">
                ·
              </span>
              <span className="ks-recovered-notice__preview" title={preview} data-search-body="">
                {preview}
              </span>
            </>
          )}
          <span className="ks-recovered-notice__toggle">
            <span>
              {expanded
                ? t('thread.turnFailedRecovered.collapse')
                : t('thread.turnFailedRecovered.expand')}
            </span>
            <HugeiconsIcon
              icon={ArrowRight01Icon}
              size={12}
              strokeWidth={1.9}
              aria-hidden
              className="ks-recovered-notice__caret"
            />
          </span>
        </button>
        <button
          type="button"
          className="ks-recovered-notice__dismiss"
          aria-label={t('thread.turnFailedRecovered.dismiss')}
          title={t('thread.turnFailedRecovered.dismiss')}
          disabled={dismissing}
          onClick={dismiss}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} aria-hidden />
        </button>
      </div>
      {expanded && (
        <div className="ks-recovered-notice__detail" data-selectable="">
          <div className="ks-recovered-notice__detail-head">
            <span className="ks-recovered-notice__detail-title" data-search-body="">
              {title}
            </span>
            <CopyButton
              text={fullError}
              label={t('thread.turnFailedRecovered.copy')}
              className="shrink-0"
            />
          </div>
          {description && (
            <p className="ks-recovered-notice__detail-body" data-search-body="">
              {splitLinks(description).map((part, i) =>
                part.type === 'link' ? <ConfirmedLink key={i} url={part.url} /> : part.text,
              )}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
