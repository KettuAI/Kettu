// Signing in to an account at another service, for a new Bot or for one that lost its sign-in.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ExternalColor,
  ExternalConnectOptions,
  ExternalConnectPhase,
  ExternalConnectRequest,
  ExternalProvider,
} from '@shared/external-bots'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import {
  cancelExternalConnect,
  isUnderWay,
  startExternalConnect,
  useExternalConnect,
} from '@renderer/stores/external-connects'

/** What the page can say about a service before the sign-in, null until the host answered. */
export function useExternalOptions(
  hostId: string | null,
  provider: ExternalProvider,
): { options: ExternalConnectOptions | null; error: string | null } {
  const { t } = useTranslation('bots')
  const [state, setState] = useState<{
    options: ExternalConnectOptions | null
    error: string | null
  }>({ options: null, error: null })
  useEffect(() => {
    let left = false
    hostAt(hostId, 'bots.externalOptions', { provider }).then(
      (options) => {
        if (!left) setState({ options, error: null })
      },
      (error: unknown) => {
        if (left) return
        setState({
          options: null,
          error:
            errorCode(error) === 'unknown_method'
              ? t('external.connect.olderHost')
              : errorMessage(error),
        })
      },
    )
    return () => {
      left = true
    }
  }, [hostId, provider, t])
  return state
}

export interface SignIn {
  phase: ExternalConnectPhase | null
  busy: boolean
  /** Why it could not be started; a sign-in that failed says so in its phase. */
  error: string | null
  apiKey: string
  setApiKey: (key: string) => void
  /** Whether the key or the computer's Codex sign-in it goes by is there. */
  ready: boolean
  /** dots signs in on a page of its own, for want of a Codex sign-in or for another account. */
  ownPage: boolean
  start: (again?: { ownPage: boolean }) => void
  cancel: () => void
}

/** One sign-in to a service, for a new account or for the Bot that lost its own. */
export function useSignIn({
  hostId,
  provider,
  botId,
  options,
  details,
  otherAccount = false,
  onConnected,
}: {
  hostId: string | null
  provider: ExternalProvider
  /** The Bot to sign in again, by the id it has on its host. */
  botId: string | null
  options: ExternalConnectOptions | null
  details?: { name?: string; color?: ExternalColor | null }
  /** The computer's own sign-in already has its Bot, so another one is asked for. */
  otherAccount?: boolean
  onConnected: (botId: string) => void
}): SignIn {
  const [apiKey, setApiKey] = useState('')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const phase = useExternalConnect(hostId, provider, botId, onConnected)
  const { dots } = options ?? {}
  const ownPage = dots !== undefined && (otherAccount || dots.codex === 'signed_out')
  const start = (again?: { ownPage: boolean }): void => {
    if (starting) return
    setStarting(true)
    setError(null)
    const { name, color } = details ?? {}
    const request: ExternalConnectRequest = {
      provider,
      ...(botId ? { botId } : {}),
      ...(name ? { name } : {}),
      ...(color ? { color } : {}),
      ...(provider === 'cue' ? { apiKey: apiKey.trim() } : {}),
      ...(provider === 'dots' && (again?.ownPage ?? ownPage) ? { ownSignIn: true as const } : {}),
    }
    startExternalConnect(hostId, request, botId)
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setStarting(false))
  }
  return {
    phase,
    busy: starting || (phase !== null && isUnderWay(phase)),
    error,
    apiKey,
    setApiKey,
    ready:
      provider === 'cue'
        ? apiKey.trim() !== ''
        : options !== null &&
          options.muse?.available !== false &&
          options.dots?.codex !== 'missing',
    ownPage,
    start,
    cancel: () => cancelExternalConnect(hostId),
  }
}
