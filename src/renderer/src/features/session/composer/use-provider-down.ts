import { useEffect, useState } from 'react'
import { isProviderUnreachable, type ProviderDownNoticeState } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { hostAt } from '@renderer/lib/host'
import { reloadHostProvidersList } from '@renderer/stores/agent-providers'
import { watchProvider } from './provider-checks'

/**
 * The notice that the session's provider on its own computer is not running. A failed send shows it
 * at once. The provider's stored status may be from before this start, so by itself it shows only
 * after a check has failed. While the provider is down it is checked again now and then, and the
 * notice leaves when it answers.
 */
export function useProviderDown({
  sessionId,
  hostId,
  provider,
}: {
  sessionId: string
  hostId: string | null
  /** The provider the next message goes to; null while none is to be reported. */
  provider: ModelProvider | null
}) {
  const [shownSession, setShownSession] = useState(sessionId)
  // What a failed send said.
  const [reported, setReported] = useState<ProviderDownNoticeState | null>(null)
  const [dismissedId, setDismissedId] = useState<string | null>(null)
  const [confirmedId, setConfirmedId] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  if (shownSession !== sessionId) {
    setShownSession(sessionId)
    setReported(null)
    setDismissedId(null)
    setConfirmedId(null)
  }

  const observed =
    provider?.isLocal && isProviderUnreachable(provider) && provider.id !== dismissedId
      ? provider
      : null
  const down: ProviderDownNoticeState | null =
    reported ??
    (observed && observed.id === confirmedId
      ? { kind: 'local-proxy', providerId: observed.id, providerName: observed.name }
      : null)

  const watchedId = reported?.providerId ?? observed?.id ?? null
  useEffect(() => {
    if (watchedId === null) return
    const stop = watchProvider(hostId, watchedId, (running) => {
      setConfirmedId(running ? null : watchedId)
      if (running) setReported(null)
    })
    return () => {
      stop()
      setConfirmedId(null)
    }
  }, [hostId, sessionId, watchedId])

  return {
    down,
    retrying,
    report: setReported,
    clear: () => setReported(null),
    dismiss: (shown: ProviderDownNoticeState) => {
      setReported(null)
      setDismissedId(shown.providerId)
    },
    /** Rejects when the check could not be made. */
    retry: async (): Promise<void> => {
      if (!down || retrying) return
      setRetrying(true)
      try {
        const { providerId } = down
        const { outcome } = await hostAt(hostId, 'providers.test', { providerId })
        await reloadHostProvidersList(hostId)
        setConfirmedId(outcome === 'unreachable' ? providerId : null)
        setReported(null)
      } finally {
        setRetrying(false)
      }
    },
  }
}
