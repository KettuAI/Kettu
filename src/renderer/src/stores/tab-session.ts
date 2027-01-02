import { create } from 'zustand'
import type { ComposerContent } from '@shared/composer-content'
import type { TabWindowTarget } from '@shared/tab-window'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { ownTab } from '@renderer/lib/window-role'
import { useBrowserStore } from './browser'
import { sessionTitle, useSessionsStore } from './sessions'

// What the window of a tab hands to its session, whose composer takes it in whichever window has
// the session. The user stays in the tab's window, which says what came of it.

const PICKED = 'kettu-picked-elements'

/** What came of an element the user picked in a page: why it was refused, or null once taken. */
export interface PickedAnswer {
  tabId: string
  refused: { text: string; tone: 'warning' | 'info' } | null
}

/** The elements picked since annotating began in this window's page, and the session they went to. */
export const usePicks = create<{ count: number; title: string }>()(() => ({ count: 0, title: '' }))

let answers: BroadcastChannel | null = null

/** Tells the window of a page what its session's composer did with the element picked there. */
export function answerPicked(answer: PickedAnswer): void {
  answers ??= new BroadcastChannel(PICKED)
  answers.postMessage(answer)
}

function titleOf(sessionId: string): string {
  const session = useSessionsStore.getState().byId[sessionId]
  return session ? sessionTitle(session) : ''
}

function sayComposed(sessionId: string): void {
  toast(
    i18n.t('shell:tabWindow.composed', { title: titleOf(sessionId) }),
    {
      label: i18n.t('shell:tabWindow.showSession'),
      onClick: () => window.kettu.tabWindows?.showSession(),
    },
    { tone: 'success' },
  )
}

/**
 * Puts `content`, or this window's tab itself without one, into its session's composer. False where
 * the window is no tab's, or its tab is no session's.
 */
export function composeInSession(content: ComposerContent | null): boolean {
  const sessionId = ownTab()?.sessionId
  if (!sessionId) return false
  window.kettu.tabWindows?.compose(content)
  sayComposed(sessionId)
  return true
}

/** In the window of a page: follows that page, and what became of the elements picked in it. */
export function initTabBrowser({ kind, id, sessionId }: TabWindowTarget): void {
  if (kind !== 'browser' || sessionId === null) return
  const { browser } = window.kettu
  browser.onState((state) => {
    if (state.sessionId !== sessionId) return
    useBrowserStore.getState().receive(state)
    if (!state.annotating) usePicks.setState({ count: 0 })
  })
  browser.onConsoleErrors((event) => {
    if (event.sessionId !== sessionId) return
    useBrowserStore.getState().setConsoleErrors(sessionId, event.tabId, event.errors)
  })
  new BroadcastChannel(PICKED).onmessage = ({ data }: MessageEvent<PickedAnswer>) => {
    if (data.tabId !== id) return
    if (data.refused) toast(data.refused.text, undefined, { tone: data.refused.tone })
    else usePicks.setState((s) => ({ count: s.count + 1, title: titleOf(sessionId) }))
  }
}
