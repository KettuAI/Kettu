import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@renderer/components/ui/toast'
import { dismissStaleRequest } from '@renderer/features/inbox/use-requests'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useWebHostStore } from '@renderer/stores/web-host'
import { answeredBy } from './helpers'

/**
 * The state of answering a waiting card: what is on its way, what failed, and whether the host is
 * out of reach, since an answer cannot reach a host that is not connected.
 */
export function useAnswering(sessionId: string, respondSessionId?: string) {
  const { t } = useTranslation('session')
  const targetSessionId = respondSessionId ?? sessionId
  const hostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const respondHostId = useSessionsStore((s) =>
    hostOfPath(s.byId[targetSessionId]?.projectPath ?? ''),
  )
  const other = useOtherHost(hostId)
  const respondOther = useOtherHost(respondHostId)
  const away = isAway(other?.connection ?? null) || isAway(respondOther?.connection ?? null)
  const served = useWebHostStore((s) => s.host?.name ?? null)
  const [answering, setAnswering] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  // If a request already resolved (waiting for the thread patch to fold the card) and the remote
  // host disconnects or resyncs while the card is still mounted, unlock so it never stays stuck.
  useEffect(() => {
    if (answering === null || (hostId === null && respondHostId === null)) return
    return window.kettu?.hosts?.onSession((eventHostId, change) => {
      if (eventHostId !== hostId && eventHostId !== respondHostId) return
      if (
        (change.kind === 'closed' || change.kind === 'open' || change.kind === 'resync') &&
        !inFlightRef.current
      ) {
        setAnswering(null)
      }
    })
  }, [answering, hostId, respondHostId])

  useEffect(() => {
    if (away && answering !== null && !inFlightRef.current) {
      setAnswering(null)
    }
  }, [away, answering])

  /** Sends the answer under `key`; false when it did not go, after saying why. */
  const send = async (key: string, request: () => Promise<void>): Promise<boolean> => {
    if (inFlightRef.current) return false
    inFlightRef.current = true
    setAnswering(key)
    setError(null)
    try {
      await request()
      inFlightRef.current = false
      return true
    } catch (e) {
      inFlightRef.current = false
      const by = answeredBy(e)
      if (by !== undefined) {
        // The card turns into the first answer as its patch lands, so the note goes in a toast.
        const host = respondHostId !== null ? (respondOther?.name ?? null) : served
        toast(
          by
            ? t('permission.answeredOn', { device: by.name })
            : host
              ? t('permission.answeredOn', { device: host })
              : t('permission.answeredInWindow'),
        )
      } else if (errorCode(e) === 'not_found') {
        dismissStaleRequest(sessionId)
        if (respondSessionId && respondSessionId !== sessionId) {
          dismissStaleRequest(respondSessionId)
        }
        toast(errorMessage(e))
      } else {
        setError(errorMessage(e))
      }
      setAnswering(null)
      return false
    }
  }

  return { answering, error, away, send }
}
