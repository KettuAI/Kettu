// What there is to say about the agent host while it is away or does not answer. The sidebar's foot
// says it (host-notice-card.tsx), or a mark in the window's corner while the sidebar is hidden
// (host-notice-corner.tsx); a phone, which has no sidebar beside the page, says it in host-banner.tsx.

import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import { isRunning } from '@renderer/features/sidebar/session-menu-model'
import { isWeb } from '@renderer/lib/platform'
import { useConnectionStore } from '@renderer/stores/connection'
import { useOtherHosts } from '@renderer/stores/hosts'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { useActiveHostId } from '@renderer/stores/window-host'
import { isHostReturning, useHostAwaySaid } from './host-notice'
import { useNarrowWindow, usePhoneWindow } from './narrow'

export type HostNotice =
  /** It runs and has answered nothing since `since`; the user may restart it. */
  | { kind: 'silent'; since: number }
  /** It comes back by itself; `away` names the computer a browser lost. */
  | { kind: 'returning'; resuming: boolean; away: string | null }
  /** It crashed too often and stays down until the user starts it. */
  | { kind: 'stopped' }
  /** The window lost its access until it reloads. */
  | { kind: 'revoked' }

export function useHostNotice(): HostNotice | null {
  const state = useConnectionStore((s) => s.agentHost)
  const since = useConnectionStore((s) => s.silentSince)
  // In a browser it is the connection that went, and to which of several computers matters.
  const away = useWebHostStore((s) =>
    isWeb && s.host && s.host.connection.state !== 'online' ? s.host.name : null,
  )
  // While another one is connected and shows, the sidebar says enough: the page goes on.
  const others = useOtherHosts().some((host) => host.connection.state === 'online')
  const elsewhere = useActiveHostId() !== null
  const said = useHostAwaySaid()
  if (state === 'connected') return since === null ? null : { kind: 'silent', since }
  if (isHostReturning(state)) {
    if (said || (away !== null && others && elsewhere)) return null
    return { kind: 'returning', resuming: state === 'resuming', away }
  }
  return { kind: state === 'revoked' ? 'revoked' : 'stopped' }
}

/** Whether the agent host of this computer runs without answering. */
export function useHostSilent(): boolean {
  return useConnectionStore((s) => s.agentHost === 'connected' && s.silentSince !== null)
}

/** This computer's sessions a restart of its agent host would interrupt, the longest first. */
export function runningHere(byId: Readonly<Record<string, SessionSummary>>): SessionSummary[] {
  return Object.values(byId)
    .filter((s) => s.origin !== 'subagent' && isRunning(s) && hostOfSession(s) === null)
    .sort((a, b) => (a.turnStartedAt ?? Infinity) - (b.turnStartedAt ?? Infinity))
}

export const useAnyRunningHere = (): boolean =>
  useSessionsStore((s) => runningHere(s.byId).length > 0)

/** Whether the card beside the corner's mark shows; each notice opens it anew. */
export const useHostNoticeCorner = create<{ open: boolean }>()(() => ({ open: true }))

/**
 * Where the notice stands while no sidebar shows it: on the icon bar, which stays while its panel
 * is collapsed, or in the window's corner.
 */
export function useHostNoticeSpot(): 'bar' | 'corner' | null {
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const activity = useSettingsStore((s) => s.settings.appearance.sidebarStyle === 'activity')
  const hidden = useViewStore((s) =>
    narrow ? !s.sidebarDrawer : s.sidebarCollapsed && s.sidebarPeek === null,
  )
  // Settings covers the sidebar and says it at the foot of its own.
  const settings = useViewStore((s) => s.settings.open)
  if (!hidden || phone || settings) return null
  return activity && !narrow ? 'bar' : 'corner'
}
