import { create } from 'zustand'
import { showOwnWindow } from './session-windows'
import { openInSessionPanel } from './tab-windows'
import { useViewStore } from './view'

/** A message of a session that Search or a session report opened it for, until its thread has gone there. */
export interface RevealTarget {
  sessionId: string
  entryId: string
  pos: number | null
  pendingFolder?: true
}

/** A target nobody took within this long is dropped, so a session that never opened is not jumped in later. */
export const REVEAL_TTL_MS = 10_000

type PendingReveal = RevealTarget & { at: number; signal?: AbortSignal }

export const useRevealStore = create<{ target: PendingReveal | null }>()(() => ({ target: null }))

let cancelFolderReveal: (() => void) | undefined

export function revealMessage(target: RevealTarget): void {
  cancelFolderReveal?.()
  const { sessionId, entryId, pendingFolder } = target
  if (openInSessionPanel({ kind: 'message', entryId }, sessionId)) return
  if (showOwnWindow(sessionId, pendingFolder ? { entryId, pendingFolder } : { entryId })) {
    return
  }
  const next: PendingReveal = { ...target, at: Date.now() }
  if (pendingFolder) {
    // A kept thread can still finish loading after the reader leaves and comes back.
    const controller = new AbortController()
    next.signal = controller.signal
    const cancel = () => {
      controller.abort()
      stop()
      clearTimeout(timer)
      cancelFolderReveal = undefined
      if (useRevealStore.getState().target === next) useRevealStore.setState({ target: null })
    }
    const stop = useViewStore.subscribe(({ main, settings }) => {
      if (main.kind !== 'session' || main.sessionId !== target.sessionId || settings.open) cancel()
    })
    const timer = setTimeout(cancel, REVEAL_TTL_MS)
    window.addEventListener('blur', cancel, { signal: controller.signal })
    cancelFolderReveal = cancel
  }
  useRevealStore.setState({ target: next })
}
