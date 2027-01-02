import { create } from 'zustand'
import { host } from '@renderer/lib/host'
import { ownSession } from '@renderer/lib/window-role'
import { useSessionsStore } from './sessions'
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
  const { sessionId, entryId } = target
  if (openInSessionPanel({ kind: 'message', entryId }, sessionId)) return
  if (showOwnWindow(sessionId, { entryId })) return
  useRevealStore.setState({ target: { ...target, at: Date.now() } })
}

/** Look up the card in the window showing the session so bringing it forward never waits on I/O. */
export function revealPendingFolder(sessionId: string): void {
  cancelFolderReveal?.()
  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => {
    controller.abort()
    stop()
    clearTimeout(timer)
    cancelFolderReveal = undefined
    if (useRevealStore.getState().target?.signal === signal) {
      useRevealStore.setState({ target: null })
    }
  }
  const stop = useViewStore.subscribe(({ main, settings }, previous) => {
    if (main !== previous.main || settings.open !== previous.settings.open) checkView()
  })
  const timer = setTimeout(cancel, REVEAL_TTL_MS)
  window.addEventListener('blur', cancel, { signal })
  cancelFolderReveal = cancel

  let requested = false
  checkView()

  function checkView(): void {
    const { main, settings } = useViewStore.getState()
    if (main.kind === 'launch' && ownSession()?.sessionId === sessionId) return
    if (main.kind !== 'session' || main.sessionId !== sessionId || settings.open) return cancel()
    if (requested) return
    requested = true
    void host('sessions.requests', { sessionId })
      .catch(() => null)
      .then((result) => {
        if (signal.aborted) return
        const card = result?.entries.find(
          (entry) => entry.kind === 'project_mcp' && entry.decision === null,
        )
        if (!card || useSessionsStore.getState().byId[sessionId]?.folderAsk !== 'here') {
          return cancel()
        }
        const target: RevealTarget = { sessionId, entryId: card.id, pos: null, pendingFolder: true }
        useRevealStore.setState({ target: { ...target, at: Date.now(), signal } })
      })
  }
}
