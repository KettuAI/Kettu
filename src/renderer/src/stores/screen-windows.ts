// The windows that each show one computer's screen, and handing a screen over between them and the
// main window. Whichever gets it connects and takes the control over first, and only then does the
// other let go, so the computer never sees its last viewer leave, which may lock it.

import type { ScreenHandover, ScreenWindowState } from '@shared/screen-window'
import { toast } from '@renderer/components/ui/toast'
import {
  disconnectRemoteDesktopSession,
  remoteDesktopSessionKey,
  useRemoteDesktopSessionsStore,
  type RemoteDesktopAttachOptions,
  type RemoteDesktopSessionSnapshot,
} from './remote-desktop-sessions'
import { useScreenWindowsStore } from './screen-window-list'
import { openRemoteDesktop, openRemoteDesktopHub, useViewStore } from './view'

/** Whether this client can show a screen in a window of its own. */
export const hasScreenWindows = window.kettu.screenWindows !== undefined

function endReturn(hostId: string): void {
  useScreenWindowsStore.setState((s) => {
    const returning = { ...s.returning }
    delete returning[hostId]
    return { returning }
  })
}

function sessionOf(hostId: string): RemoteDesktopSessionSnapshot | undefined {
  return useRemoteDesktopSessionsStore.getState().byKey[remoteDesktopSessionKey(hostId)]
}

function receive(windows: readonly ScreenWindowState[]): void {
  const { windows: before, returning } = useScreenWindowsStore.getState()
  useScreenWindowsStore.setState({ windows })
  const taken = (list: readonly ScreenWindowState[], hostId: string): boolean =>
    list.some((w) => w.hostId === hostId && w.taken)
  for (const { hostId } of windows) {
    if (taken(windows, hostId) && !taken(before, hostId)) {
      disconnectRemoteDesktopSession(hostId, 'moved')
    }
  }
  for (const { hostId } of before) {
    if (windows.some((w) => w.hostId === hostId)) continue
    if (returning[hostId]) {
      endReturn(hostId)
      continue
    }
    // Its page said where the screen is; the viewer in its place would connect again unasked.
    const { main } = useViewStore.getState()
    if (taken(before, hostId) && main.kind === 'remote-desktop' && main.hostId === hostId) {
      openRemoteDesktopHub({ forceList: true })
    }
  }
}

/** Follows the windows that show a screen. */
export function initScreenWindows(): void {
  const api = window.kettu.screenWindows
  if (!api) return
  let changed = false
  api.onChanged((windows) => {
    changed = true
    receive(windows)
  })
  api.list().then(
    (windows) => {
      if (!changed) receive(windows)
    },
    (error: unknown) => console.error('Could not read the windows that show a screen', error),
  )
}

/** Moves the screen the main window shows to a window of its own. */
export function moveScreenOut(hostId: string): void {
  const session = sessionOf(hostId)
  if (!session) return
  window.kettu.screenWindows?.open({
    hostId,
    hostName: session.hostName,
    mode: session.mode,
    quality: session.quality,
    routeKind: session.routeKind,
  })
}

/** Brings the computer's window to the front. */
export function showScreenWindow(hostId: string): void {
  window.kettu.screenWindows?.focus(hostId)
}

/** Has the computer's window hand its screen back, as its own button does. */
export function bringScreenBack(hostId: string): void {
  window.kettu.screenWindows?.askBack(hostId)
}

/** Goes on in the main window with the screen a window of its own hands back. */
export function takeScreenBack(handover: ScreenHandover): void {
  const { hostId, hostName, mode, quality } = handover
  const attach: RemoteDesktopAttachOptions = { initialMode: mode, quality, takeOver: true }
  useScreenWindowsStore.setState((s) => ({ returning: { ...s.returning, [hostId]: attach } }))
  let connecting = false
  const stop = useRemoteDesktopSessionsStore.subscribe(() => {
    const session = sessionOf(hostId)
    if (!session) return
    if (session.phase === 'live') {
      stop()
      window.kettu.screenWindows?.close(hostId)
    } else if (session.phase === 'error' || session.phase === 'closed') {
      // Closed is also what it was before it connects.
      if (!connecting) return
      stop()
      endReturn(hostId)
      if (session.viewerError) {
        toast(session.viewerError.message, undefined, { tone: 'warning' })
      }
    } else {
      connecting = true
    }
  })
  openRemoteDesktop(hostId, hostName)
}
