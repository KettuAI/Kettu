import { flushDraft } from '@renderer/features/session/composer/drafts'
import { showTabWindow, useTabWindows } from '@renderer/stores/tab-windows'

/** Shows another of the session's side chats in this window, or the window that it has itself. */
export function showOtherSide(sideId: string): void {
  const { own } = useTabWindows.getState()
  if (own?.kind !== 'side' || own.id === sideId || showTabWindow('side', sideId)) return
  // What is written in the one that leaves and not sent is there for wherever it opens next.
  flushDraft(own.id)
  useTabWindows.setState({ own: { ...own, id: sideId } })
  window.kettu.tabWindows?.renewed(sideId)
}
