// The windows that each show one computer's screen, and handing a screen over between them and the
// main window. Whichever gets it connects and takes the control over first, and only then does the
// other let go, so the computer never sees its last viewer leave, which may lock it.

import type { RemoteDesktopRouteKind } from '@shared/remote-desktop'
import type { ScreenHandover, ScreenWindowError, ScreenWindowState } from '@shared/screen-window'
import { toast } from '@renderer/components/ui/toast'
import {
  connectRemoteDesktopSession,
  disconnectRemoteDesktopSession,
  isRemoteDesktopSessionAlive,
  recordRemoteDesktopConnectError,
  recordRemoteDesktopWindowClosed,
  remoteDesktopSessionKey,
  setRemoteDesktopLastFrame,
  useRemoteDesktopSessionsStore,
  type RemoteDesktopAttachOptions,
  type RemoteDesktopSessionSnapshot,
} from './remote-desktop-sessions'
import { useScreenWindowsStore } from './screen-window-list'
import { openRemoteDesktop, openRemoteDesktopHub, useViewStore } from './view'

/** Whether this client can show a screen in a window of its own. */
export const hasScreenWindows =
  typeof window !== 'undefined' && window.kettu?.screenWindows !== undefined

const NO_LANE_ERROR: ScreenWindowError = {
  code: 'unavailable',
  message: 'This computer can only show its screen in the main window.',
}

interface PendingWindowOpen {
  hostName: string
  /** True when the main-window connection was started solely to open this window. */
  ownedConnect: boolean
  stopSub: (() => void) | null
}

const pendingOpens = new Map<string, PendingWindowOpen>()
const takenMeta = new Map<
  string,
  { hostName: string; startedAt: number; routeKind: RemoteDesktopRouteKind | null }
>()

function setOpening(hostId: string, opening: boolean): void {
  useScreenWindowsStore.setState((s) => {
    const next = { ...s.opening }
    if (opening) next[hostId] = true
    else delete next[hostId]
    return { opening: next }
  })
}

function clearPendingOpen(hostId: string): PendingWindowOpen | null {
  const pending = pendingOpens.get(hostId) ?? null
  if (pending) {
    pending.stopSub?.()
    pendingOpens.delete(hostId)
  }
  setOpening(hostId, false)
  return pending
}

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

export function receiveScreenWindows(windows: readonly ScreenWindowState[]): void {
  const { windows: before, returning } = useScreenWindowsStore.getState()
  useScreenWindowsStore.setState({ windows })
  const taken = (list: readonly ScreenWindowState[], hostId: string): boolean =>
    list.some((w) => w.hostId === hostId && w.taken)
  for (const w of windows) {
    if (taken(windows, w.hostId) && !taken(before, w.hostId)) {
      const prevSession = sessionOf(w.hostId)
      takenMeta.set(w.hostId, {
        hostName: w.hostName,
        startedAt: prevSession?.connectedAt ?? Date.now(),
        routeKind: prevSession?.routeKind ?? null,
      })
      clearPendingOpen(w.hostId)
      disconnectRemoteDesktopSession(w.hostId, 'moved')
    }
  }
  for (const prev of before) {
    if (windows.some((w) => w.hostId === prev.hostId)) continue
    if (returning[prev.hostId]) {
      takenMeta.delete(prev.hostId)
      endReturn(prev.hostId)
      continue
    }
    const meta = takenMeta.get(prev.hostId)
    takenMeta.delete(prev.hostId)
    if (taken(before, prev.hostId)) {
      recordRemoteDesktopWindowClosed(
        prev.hostId,
        meta?.hostName ?? prev.hostName,
        meta?.startedAt ?? null,
        meta?.routeKind ?? null,
      )
    } else {
      // Closed before taking over (e.g. cancelled or failed).
      const pending = clearPendingOpen(prev.hostId)
      if (pending?.ownedConnect) {
        disconnectRemoteDesktopSession(prev.hostId, 'user')
      }
    }
    // Its page said where the screen is; the viewer in its place would connect again unasked.
    const { main } = useViewStore.getState()
    if (
      taken(before, prev.hostId) &&
      main.kind === 'remote-desktop' &&
      main.hostId === prev.hostId
    ) {
      openRemoteDesktopHub({ forceList: true })
    }
  }
}

export function receiveScreenWindowOpenFailed(hostId: string, error: ScreenWindowError): void {
  const pending = clearPendingOpen(hostId)
  const session = sessionOf(hostId)
  if (pending?.ownedConnect) {
    disconnectRemoteDesktopSession(hostId, 'user')
    recordRemoteDesktopConnectError(hostId, pending.hostName, error)
    return
  }
  if (session && isRemoteDesktopSessionAlive(session.phase)) {
    // Keep the still-alive live or paused session intact (countdown, Disconnect, Resume stay).
    toast(error.message, undefined, { tone: 'warning' })
    return
  }
  recordRemoteDesktopConnectError(hostId, pending?.hostName ?? session?.hostName ?? '', error)
}

export function receiveScreenWindowLastFrame(hostId: string, dataUrl: string): void {
  const win = useScreenWindowsStore.getState().windows.find((w) => w.hostId === hostId)
  const name = win?.hostName ?? takenMeta.get(hostId)?.hostName ?? sessionOf(hostId)?.hostName ?? ''
  setRemoteDesktopLastFrame(hostId, name, dataUrl)
}

/** Follows the windows that show a screen. */
export function initScreenWindows(): void {
  const api = window.kettu.screenWindows
  if (!api) return
  let changed = false
  api.onChanged((windows) => {
    changed = true
    receiveScreenWindows(windows)
  })
  api.onOpenFailed(({ hostId, error }) => {
    receiveScreenWindowOpenFailed(hostId, error)
  })
  api.onLastFrame(({ hostId, dataUrl }) => {
    receiveScreenWindowLastFrame(hostId, dataUrl)
  })
  api.list().then(
    (windows) => {
      if (!changed) receiveScreenWindows(windows)
    },
    (error: unknown) => console.error('Could not read the windows that show a screen', error),
  )
}

/** Moves the screen the main window shows to a window of its own. */
export function moveScreenOut(hostId: string): void {
  const api = window.kettu.screenWindows
  if (!api) return
  const existingWin = useScreenWindowsStore.getState().windows.find((w) => w.hostId === hostId)
  if (existingWin?.taken) {
    showScreenWindow(hostId)
    return
  }
  if (pendingOpens.has(hostId)) return
  const session = sessionOf(hostId)
  if (!session) return
  pendingOpens.set(hostId, { hostName: session.hostName, ownedConnect: false, stopSub: null })
  setOpening(hostId, true)
  api.open({
    hostId,
    hostName: session.hostName,
    mode: session.mode,
    quality: session.quality,
    routeKind: session.routeKind,
    deferShow: true,
  })
}

/**
 * Opens a computer's screen straight in its own window from a hub card.
 * If the main window already holds a live or paused session, hands it over without breaking the
 * last-viewer-locks order; otherwise connects first so failures show on the card and leave no blank
 * window behind.
 */
export function openScreenInOwnWindow(
  hostId: string,
  hostName: string,
  fallbackRouteKind: RemoteDesktopRouteKind | null = null,
): void {
  const api = window.kettu.screenWindows
  if (!api) return
  const existingWin = useScreenWindowsStore.getState().windows.find((w) => w.hostId === hostId)
  if (existingWin?.taken) {
    showScreenWindow(hostId)
    return
  }
  if (pendingOpens.has(hostId)) return

  const current = sessionOf(hostId)
  if (current && (current.phase === 'live' || current.phase === 'paused')) {
    if (!current.ownLane) {
      toast(NO_LANE_ERROR.message, undefined, { tone: 'warning' })
      return
    }
    pendingOpens.set(hostId, { hostName, ownedConnect: false, stopSub: null })
    setOpening(hostId, true)
    api.open({
      hostId,
      hostName: current.hostName || hostName,
      mode: current.mode,
      quality: current.quality,
      routeKind: current.routeKind ?? fallbackRouteKind,
      deferShow: true,
    })
    return
  }

  const pending: PendingWindowOpen = { hostName, ownedConnect: true, stopSub: null }
  pendingOpens.set(hostId, pending)
  setOpening(hostId, true)

  const check = (): void => {
    if (pendingOpens.get(hostId) !== pending) return
    const session = sessionOf(hostId)
    if (!session) return
    if (session.phase === 'live' || session.phase === 'paused') {
      pending.stopSub?.()
      pending.stopSub = null
      if (!session.ownLane) {
        clearPendingOpen(hostId)
        disconnectRemoteDesktopSession(hostId, 'user')
        recordRemoteDesktopConnectError(hostId, hostName, NO_LANE_ERROR)
        return
      }
      api.open({
        hostId,
        hostName: session.hostName || hostName,
        mode: session.mode,
        quality: session.quality,
        routeKind: session.routeKind ?? fallbackRouteKind,
        deferShow: true,
      })
      return
    }
    if (session.phase === 'error' || session.phase === 'closed') {
      clearPendingOpen(hostId)
    }
  }

  pending.stopSub = useRemoteDesktopSessionsStore.subscribe(check)
  connectRemoteDesktopSession(hostId, hostName, { intent: 'window', bypassP2pBackoff: true })
  check()
}

/** Cancels an in-flight card-to-window connection and closes any hidden pending window. */
export function cancelOpenScreenInOwnWindow(hostId: string): void {
  const pending = clearPendingOpen(hostId)
  const existingWin = useScreenWindowsStore.getState().windows.find((w) => w.hostId === hostId)
  if (existingWin && !existingWin.taken) {
    window.kettu.screenWindows?.close(hostId)
  }
  const session = sessionOf(hostId)
  if (
    pending?.ownedConnect ||
    session?.phase === 'connecting' ||
    session?.phase === 'p2p' ||
    session?.phase === 'reconnecting-p2p'
  ) {
    disconnectRemoteDesktopSession(hostId, 'user')
  }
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

/** Test-only helper to clear module state cleanly between cases. */
export function resetScreenWindowsForTest(): void {
  for (const pending of pendingOpens.values()) pending.stopSub?.()
  pendingOpens.clear()
  takenMeta.clear()
  useScreenWindowsStore.setState({ windows: [], returning: {}, opening: {} })
}
