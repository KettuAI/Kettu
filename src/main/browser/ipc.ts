// What pages ask of the built-in browser. A call names a session; from the window of one of its
// tabs it is about that tab alone.

import { shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  isDraftBrowserSession,
  PANE_PAGE_SIZE_MODES,
  type BrowserOpenLinkResult,
  type PanePageSizeMode,
} from '@shared/browser'
import { isControlOutcome } from '@shared/control'
import type { IpcInvokeChannel, IpcInvokeResult } from '@shared/ipc'
import { tabWindows } from '../tab-windows'
import type { ExternalBrowserManager } from './external'
import {
  browserBounds,
  browserCertErrorId,
  browserDevToolsMode,
  browserDialogId,
  browserDialogPromptText,
  browserFindOptions,
  browserFindText,
  browserOrigin,
  browserTabId,
  browserUrl,
  controlAgent,
  originDecision,
  originRequestId,
  sessionId,
} from './ipc-args'
import { browserPaneKey } from './pane'
import type { BrowserViews } from './views'

/**
 * Routes a session link open across built-in views, external desktop browsers (Desktop extension
 * or Chrome direct), and the system browser fallback when the external browser is unavailable.
 */
export async function openSessionBrowserLink(
  id: unknown,
  url: unknown,
  deps: {
    browserViews: Pick<BrowserViews, 'isReadOnly' | 'openLink'>
    externalBrowser: Pick<ExternalBrowserManager, 'engineOf' | 'openLink'>
    openExternal?: (targetUrl: string) => Promise<void>
  },
): Promise<BrowserOpenLinkResult> {
  const page = sessionId(id)
  const address = browserUrl(url)
  if (deps.browserViews.isReadOnly(page)) return 'ignored'
  if (deps.externalBrowser.engineOf(page) !== 'builtin') {
    const opened = await deps.externalBrowser.openLink(page, address)
    if (opened) return 'external'
    await (deps.openExternal ?? ((targetUrl) => shell.openExternal(targetUrl)))(address)
    return 'system'
  }
  return deps.browserViews.openLink(page, address) ? 'window' : 'builtin'
}

type Handle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  handler: (
    caller: { event: IpcMainInvokeEvent; window: BrowserWindow | null },
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

interface BrowserIpcDeps {
  browserViews: BrowserViews
  externalBrowser: ExternalBrowserManager
  onLocalBrowserBound?(sessionId: string): void
  projectPathArg(value: unknown): string
}

export function registerBrowserIpc(
  handle: Handle,
  { browserViews, externalBrowser, onLocalBrowserBound, projectPathArg }: BrowserIpcDeps,
): void {
  /** The pane a call is about: the session's, or that of the tab whose window it comes from. */
  const paneOf = (event: IpcMainInvokeEvent, id: unknown): string => {
    const session = sessionId(id)
    const own = tabWindows.targetOf(event.sender)
    const tab = own?.kind === 'browser' && own.sessionId === session ? own.id : null
    return browserPaneKey(session, tab)
  }

  handle('browser:show', 3, ({ event }, id, agent, readOnly) => {
    if (typeof readOnly !== 'boolean')
      throw new Error('"browser:show" takes a boolean readOnly flag')
    browserViews.show(paneOf(event, id), controlAgent(agent), readOnly)
  })
  handle('browser:hide', 1, ({ event }, id) => browserViews.hide(paneOf(event, id)))
  handle('browser:close', 1, ({ event }, id) => browserViews.close(paneOf(event, id)))
  handle('browser:new-tab', 1, ({ event }, id) => {
    const page = paneOf(event, id)
    if (browserViews.isReadOnly(page)) return null
    return browserViews.newTab(page)
  })
  handle('browser:open-tab', 2, ({ event }, id, url) => {
    const page = paneOf(event, id)
    const address = browserUrl(url)
    if (browserViews.isReadOnly(page)) return null
    return browserViews.newTab(page, address)
  })
  handle('browser:resend', 0, () => browserViews.emitAll())
  handle('browser:restore-tab', 2, ({ event }, id, url) => {
    const page = paneOf(event, id)
    const address = browserUrl(url)
    if (browserViews.isReadOnly(page)) return null
    return browserViews.restoreTab(page, address)
  })
  handle('browser:select-tab', 2, ({ event }, id, tab) =>
    browserViews.selectTab(paneOf(event, id), browserTabId(tab)),
  )
  handle('browser:close-tab', 2, ({ event }, id, tab) => {
    const page = paneOf(event, id)
    if (browserViews.isReadOnly(page)) return
    browserViews.closeTab(page, browserTabId(tab))
  })
  handle('browser:revoke-tab', 2, (_, id, tab) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return
    browserViews.allowTab(page, browserTabId(tab), false)
  })
  handle('browser:bounds', 2, ({ event }, id, bounds) =>
    browserViews.setBounds(paneOf(event, id), bounds === null ? null : browserBounds(bounds)),
  )
  handle('browser:resizing', 1, (_, resizing) => {
    if (typeof resizing !== 'boolean') {
      throw new Error('"browser:resizing" takes whether the page is being resized')
    }
    browserViews.setResizing(resizing)
  })
  // The pane's own controls act for the user, except while the agent has the page: they are held
  // back as a click on it is, and only Take over takes it.
  handle('browser:navigate', 2, ({ event }, id, url) => {
    const page = paneOf(event, id)
    const address = browserUrl(url)
    if (browserViews.paneControl(page)) browserViews.navigate(page, address)
  })
  // Opening a link from the thread selects a matching tab or opens a tab without disturbing the agent's.
  handle('browser:open-link', 2, async (_, id, url) => {
    const page = sessionId(id)
    const outcome = await openSessionBrowserLink(page, url, { browserViews, externalBrowser })
    if (outcome !== 'system' && outcome !== 'ignored') onLocalBrowserBound?.(page)
    return outcome
  })
  handle('browser:back', 1, ({ event }, id) => {
    if (browserViews.paneControl(paneOf(event, id))) browserViews.back(paneOf(event, id))
  })
  handle('browser:forward', 1, ({ event }, id) => {
    if (browserViews.paneControl(paneOf(event, id))) browserViews.forward(paneOf(event, id))
  })
  handle('browser:reload', 1, ({ event }, id) => {
    if (browserViews.paneControl(paneOf(event, id))) browserViews.reload(paneOf(event, id))
  })
  handle('browser:stop', 1, ({ event }, id) => {
    const page = paneOf(event, id)
    if (browserViews.paneControl(page)) browserViews.stop(page)
  })
  handle('browser:open-external', 1, ({ event }, id) =>
    browserViews.openExternal(paneOf(event, id)),
  )
  handle('browser:page-size', 2, async ({ event }, id, size) => {
    if (!(PANE_PAGE_SIZE_MODES as readonly unknown[]).includes(size)) {
      throw new Error('A page size must be fit, desktop, tablet or phone')
    }
    const page = paneOf(event, id)
    if (browserViews.paneControl(page)) {
      await browserViews.setPageSize(page, size as PanePageSizeMode)
    }
  })
  handle('browser:set-annotate', 2, async ({ event }, id, enabled) => {
    if (typeof enabled !== 'boolean') {
      throw new Error('"browser:set-annotate" takes whether annotation mode is enabled')
    }
    const page = paneOf(event, id)
    if (enabled && !browserViews.paneControl(page)) return false
    return browserViews.setAnnotate(page, enabled)
  })
  handle('browser:find', 3, ({ event }, id, text, options) =>
    browserViews.findInPage(paneOf(event, id), browserFindText(text), browserFindOptions(options)),
  )
  handle('browser:stop-find', 1, ({ event }, id) => browserViews.stopFindInPage(paneOf(event, id)))
  handle('browser:focus-page', 1, ({ event }, id) => browserViews.focusPage(paneOf(event, id)))
  handle('browser:set-devtools', 2, ({ event }, id, mode) =>
    browserViews.setDevTools(paneOf(event, id), browserDevToolsMode(mode)),
  )
  handle('browser:devtools-bounds', 2, ({ event }, id, bounds) =>
    browserViews.setDevToolsBounds(
      paneOf(event, id),
      bounds === null ? null : browserBounds(bounds),
    ),
  )
  handle('browser:console-errors', 1, ({ event }, id) =>
    browserViews.consoleErrors(paneOf(event, id)),
  )
  handle('browser:clear-console-errors', 1, ({ event }, id) =>
    browserViews.clearConsoleErrors(paneOf(event, id)),
  )
  handle('browser:freeze', 1, ({ event }, id) => browserViews.freeze(paneOf(event, id)))
  handle('browser:thaw', 1, ({ event }, id) => browserViews.thaw(paneOf(event, id)))
  handle('browser:freeze-devtools', 1, ({ event }, id) =>
    browserViews.freezeDevTools(paneOf(event, id)),
  )
  handle('browser:thaw-devtools', 1, ({ event }, id) =>
    browserViews.thawDevTools(paneOf(event, id)),
  )
  handle('browser:capture', 1, ({ event }, id) => browserViews.capture(paneOf(event, id)))
  handle('browser:take-over', 1, (_, id) =>
    browserViews.controlRequest(sessionId(id), { type: 'take-over' }),
  )
  handle('browser:hand-back', 1, (_, id) =>
    browserViews.controlRequest(sessionId(id), { type: 'hand-back' }),
  )
  handle('browser:release-takeover', 1, (_, id) => browserViews.releaseTakeover(sessionId(id)))
  handle('browser:transfer', 3, (_, from, to, projectPath) => {
    const source = sessionId(from)
    const target = sessionId(to)
    if (!isDraftBrowserSession(source)) {
      throw new Error('"browser:transfer" source must be a draft browser key')
    }
    if (isDraftBrowserSession(target)) {
      throw new Error('"browser:transfer" target must be a persisted session id')
    }
    const resolvedProject = projectPath === null ? null : projectPathArg(projectPath)
    const movedBuiltIn = browserViews.transferSession(source, target, resolvedProject)
    const movedExternal = externalBrowser.transferSession(source, target)
    if (movedBuiltIn || movedExternal) onLocalBrowserBound?.(target)
    return movedBuiltIn || movedExternal
  })
  handle('browser:answer-ask', 2, (_, id, outcome) => {
    if (!isControlOutcome(outcome)) throw new Error('An answer to a step must be done or skipped')
    browserViews.controlRequest(sessionId(id), { type: 'answer', outcome })
  })
  // The pane's bar and the thread's card both answer through main, so the page and the thread agree.
  handle('browser:answer-origin', 3, (_, id, requestId, decision) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return
    browserViews.answerOrigin(page, originRequestId(requestId), originDecision(decision))
  })
  handle('browser:answer-dialog', 4, ({ event }, id, dialogId, accept, promptText) => {
    const page = paneOf(event, id)
    if (typeof accept !== 'boolean') {
      throw new Error('"browser:answer-dialog" takes whether the dialog was accepted')
    }
    const idNum = browserDialogId(dialogId)
    const text = browserDialogPromptText(promptText)
    if (browserViews.isReadOnly(page)) return
    browserViews.answerDialog(page, idNum, accept, text)
  })
  handle('browser:accept-cert-error', 2, ({ event }, id, certErrorId) => {
    const page = paneOf(event, id)
    const errorId = browserCertErrorId(certErrorId)
    if (browserViews.isReadOnly(page)) return false
    return browserViews.acceptCertError(page, errorId)
  })
  handle('browser:revoke-cert-exception', 2, ({ event }, id, origin) => {
    const page = paneOf(event, id)
    const target = browserOrigin(origin)
    if (browserViews.isReadOnly(page)) return false
    return browserViews.revokeCertException(page, target)
  })
}
