// Sign-ins to accounts at other services that this window started, on whichever host they run. One
// goes on while another page shows, so the page that started it finds it again.

import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import { scopedBotIdForHost } from '@shared/bot-sidebar-dedupe'
import type {
  ExternalConnectPhase,
  ExternalConnectRequest,
  ExternalConnectState,
  ExternalProvider,
} from '@shared/external-bots'
import { hostAt } from '@renderer/lib/host'
import { openSignInPage } from '@renderer/stores/agents'

export interface StartedConnect {
  connectId: string
  provider: ExternalProvider
  /** The Bot that is signed in again; null while a new account is connected. */
  botId: string | null
  phase: ExternalConnectPhase
}

interface ExternalConnects {
  /** By host id, '' being this computer. A host runs one sign-in at a time. */
  started: Record<string, StartedConnect | undefined>
}

export const useExternalConnects = create<ExternalConnects>(() => ({ started: {} }))

const keyOf = (hostId: string | null): string => hostId ?? ''

function setStarted(hostId: string | null, next: StartedConnect | undefined): void {
  useExternalConnects.setState((s) => ({ started: { ...s.started, [keyOf(hostId)]: next } }))
}

export function receiveExternalConnect(
  hostId: string | null,
  { connectId, ...phase }: ExternalConnectState,
): void {
  const current = useExternalConnects.getState().started[keyOf(hostId)]
  if (current?.connectId !== connectId) return
  const page = phase.phase === 'waiting' ? phase.url : null
  const shown = current.phase.phase === 'waiting' ? current.phase.url : null
  setStarted(hostId, { ...current, phase: scoped(hostId, phase) })
  if (page !== null && page !== shown) openPage(page)
}

function openPage(url: string): void {
  if (URL.parse(url)?.protocol === 'https:') openSignInPage(url)
}

function scoped(hostId: string | null, phase: ExternalConnectPhase): ExternalConnectPhase {
  if (phase.phase !== 'connected' && phase.phase !== 'duplicate') return phase
  return { ...phase, botId: scopedBotIdForHost(hostId, phase.botId) }
}

export async function startExternalConnect(
  hostId: string | null,
  request: ExternalConnectRequest,
  botId: string | null = null,
): Promise<void> {
  const { connectId } = await hostAt(hostId, 'bots.externalConnect', request)
  const { provider } = request
  setStarted(hostId, { connectId, provider, botId, phase: { phase: 'preparing', percent: null } })
  // What was told before this window knew the id.
  const state = await hostAt(hostId, 'bots.externalConnectState', { connectId })
  if (state) receiveExternalConnect(hostId, state)
}

export function cancelExternalConnect(hostId: string | null): void {
  const current = useExternalConnects.getState().started[keyOf(hostId)]
  if (!current) return
  setStarted(hostId, undefined)
  if (!isUnderWay(current.phase)) return
  void hostAt(hostId, 'bots.externalConnectCancel', { connectId: current.connectId }).catch(
    () => undefined,
  )
}

export function isUnderWay(phase: ExternalConnectPhase): boolean {
  return phase.phase === 'preparing' || phase.phase === 'waiting' || phase.phase === 'checking'
}

/** The page to sign in on once more, for a window that was closed or never came up. */
export function reopenExternalPage(phase: ExternalConnectPhase): boolean {
  if (phase.phase !== 'waiting' || phase.url === null) return false
  openPage(phase.url)
  return true
}

/**
 * The sign-in under way or just ended for this service, or for this Bot; `onConnected` is called
 * once when it worked.
 */
export function useExternalConnect(
  hostId: string | null,
  provider: ExternalProvider,
  botId: string | null,
  onConnected: (botId: string) => void,
): ExternalConnectPhase | null {
  const phase = useExternalConnects((s) => {
    const one = s.started[keyOf(hostId)]
    return one?.provider === provider && one.botId === botId ? one.phase : null
  })
  const told = useRef(onConnected)
  useEffect(() => {
    told.current = onConnected
  })
  const connected = phase?.phase === 'connected' ? phase.botId : null
  useEffect(() => {
    if (connected === null) return
    setStarted(hostId, undefined)
    told.current(connected)
  }, [connected, hostId])
  // How one ended is told once: not again when the page comes back.
  useEffect(() => {
    return () => {
      const one = useExternalConnects.getState().started[keyOf(hostId)]
      if (one && !isUnderWay(one.phase)) setStarted(hostId, undefined)
    }
  }, [hostId])
  return phase
}
