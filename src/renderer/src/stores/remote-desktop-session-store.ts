// Lightweight Zustand store for Remote Desktop session snapshots so sidebar availability hooks and
// view navigation can observe active sessions without pulling the WebCodecs/transport engine into
// the initial startup bundle.

import { create } from 'zustand'
import type {
  RemoteDesktopSessionSnapshot,
  RemoteDesktopSessionsState,
} from './remote-desktop-session-model'

export const useRemoteDesktopSessionsStore = create<RemoteDesktopSessionsState>()(() => ({
  byKey: {},
  lastActiveKey: null,
}))

/** Returns the best live/paused session for smart re-entry when clicking the sidebar nav item. */
export function getReenterableRemoteDesktopSession(): RemoteDesktopSessionSnapshot | null {
  const state = useRemoteDesktopSessionsStore.getState()
  if (state.lastActiveKey) {
    const last = state.byKey[state.lastActiveKey]
    if (last && (last.phase === 'live' || last.phase === 'paused')) return last
  }
  for (const session of Object.values(state.byKey)) {
    if (session.phase === 'live' || session.phase === 'paused') return session
  }
  return null
}
