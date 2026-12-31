// Lightweight startup subscriber for separate screen windows. Defers loading the full
// `screen-windows.ts` + `remote-desktop-sessions.ts` client pool until a screen window actually
// exists or emits an event.

import type { ScreenHandover, ScreenWindowError, ScreenWindowState } from '@shared/screen-window'

type ScreenWindowsModule = typeof import('./screen-windows')

let modulePromise: Promise<ScreenWindowsModule> | null = null
let queue: Promise<void> = Promise.resolve()

function loadScreenWindows(): Promise<ScreenWindowsModule> {
  if (modulePromise) return modulePromise
  const pending = Promise.resolve().then(() => import('./screen-windows'))
  pending.catch(() => {
    if (modulePromise === pending) modulePromise = null
  })
  return (modulePromise = pending)
}

function enqueue(run: (mod: ScreenWindowsModule) => void): void {
  queue = queue
    .then(loadScreenWindows)
    .then(run)
    .catch((error: unknown) => console.error('Could not handle screen window update', error))
}

export function queueScreenHandover(handover: ScreenHandover): void {
  enqueue((mod) => mod.takeScreenBack(handover))
}

/** Follows separate screen windows without pulling remote-desktop transport code into startup. */
export function initScreenWindows(): void {
  const api = window.kettu.screenWindows
  if (!api) return
  let changed = false
  api.onChanged((windows: readonly ScreenWindowState[]) => {
    changed = true
    enqueue((mod) => mod.receiveScreenWindows(windows))
  })
  api.onOpenFailed((event: { hostId: string; error: ScreenWindowError }) => {
    enqueue((mod) => mod.receiveScreenWindowOpenFailed(event.hostId, event.error))
  })
  api.onLastFrame((event: { hostId: string; dataUrl: string }) => {
    enqueue((mod) => mod.receiveScreenWindowLastFrame(event.hostId, event.dataUrl))
  })
  api.list().then(
    (windows) => {
      if (!changed && windows.length > 0) {
        enqueue((mod) => mod.receiveScreenWindows(windows))
      }
    },
    (error: unknown) => console.error('Could not read the windows that show a screen', error),
  )
}
