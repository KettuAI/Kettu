// A click on a GitHub issue or pull request opens its conversation in a tab beside the session it
// belongs to. A modified or middle click, a stack, a page under one (its files, checks, commits),
// or a place without a side panel opens the link as any other link opens.

import type { MouseEvent } from 'react'
import { isDraftBrowserSession } from '@shared/browser'
import { githubReferenceOf } from '@shared/git'
import { MAX_REFERENCE_NUMBER } from '@shared/git-thread'
import { isMod } from '@renderer/lib/platform'
import { isSummaryBotWorkReadOnly } from '@renderer/stores/bots'
import { threadKeyOf } from '@renderer/stores/reference-threads'
import { useSessionsStore } from '@renderer/stores/sessions'
import { hasSessionSidePanel, openDoc, openSession, useViewStore } from '@renderer/stores/view'
import { openSessionLink } from '@renderer/features/session/open-link'

const ROOT_PATH = /^\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)\/?$/

/**
 * The address of the issue or pull request `link` shows, when it is the conversation itself and no
 * one comment of it, or null.
 */
export function referenceTabUrl(link: string): string | null {
  const parsed = URL.parse(link)
  if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null
  if (parsed.username || parsed.password || parsed.port) return null
  // A link to one comment goes where it can be scrolled to, which the tab cannot yet.
  if (parsed.hash.length > 1) return null
  const match = ROOT_PATH.exec(parsed.pathname)
  if (!match) return null
  const ref = githubReferenceOf(
    `https://github.com/${match[1]}/${match[2]}/${match[3]}/${match[4]}`,
  )
  return ref && ref.kind !== 'stack' && ref.number <= MAX_REFERENCE_NUMBER ? ref.url : null
}

/** The session panel a tab can open in for `sessionId`, or null. */
function referencePanel(sessionId: string | null | undefined): string | null {
  if (!sessionId || isDraftBrowserSession(sessionId) || !hasSessionSidePanel(sessionId)) {
    return null
  }
  const summary = useSessionsStore.getState().byId[sessionId]
  if (summary?.origin === 'bot_main' || isSummaryBotWorkReadOnly(summary)) return null
  if (summary) return sessionId
  const { main } = useViewStore.getState()
  return main.kind === 'session' && main.sessionId === sessionId ? sessionId : null
}

/** Whether `link` would open in a tab beside `sessionId` rather than as a link. */
export function canOpenReferenceTab(link: string, sessionId: string | null | undefined): boolean {
  return referenceTabUrl(link) !== null && referencePanel(sessionId) !== null
}

/**
 * Opens the conversation at `link` in a tab of the session's side panel, showing the session first
 * when another one is in view. Returns false when it cannot, leaving the link to the caller.
 */
export function openReferenceTab(
  link: string,
  sessionId: string | null | undefined,
  options: { fromPanel?: boolean } = {},
): boolean {
  const url = referenceTabUrl(link)
  const panel = referencePanel(sessionId)
  if (!url || !panel) return false
  const { main } = useViewStore.getState()
  const summary = useSessionsStore.getState().byId[panel]
  if (summary && (main.kind !== 'session' || main.sessionId !== panel)) {
    openSession(panel, summary.projectPath)
  }
  // `/issues/12` and `/pull/12` are one conversation, so a tab open on either is the one shown.
  const key = threadKeyOf(null, url)
  const open = useViewStore
    .getState()
    .sideDocs[panel]?.find((tab) => tab.kind === 'ref' && threadKeyOf(null, tab.id) === key)
  openDoc(panel, { kind: 'ref', id: open?.id ?? url }, { fromPanel: options.fromPanel ?? false })
  return true
}

type ClickEvent = Pick<
  MouseEvent<HTMLElement>,
  | 'button'
  | 'metaKey'
  | 'ctrlKey'
  | 'shiftKey'
  | 'altKey'
  | 'defaultPrevented'
  | 'preventDefault'
  | 'stopPropagation'
>

/** Whether the click asks for the link itself rather than the tab. */
export function wantsLinkItself(event: Omit<ClickEvent, 'preventDefault' | 'stopPropagation'>) {
  return event.button === 1 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
}

/**
 * Handles a click on a link to an issue or pull request: a plain click opens its tab, any other
 * opens the link where links open. Returns whether it took the click.
 */
export function handleReferenceClick(
  event: ClickEvent,
  link: string,
  sessionId: string | null | undefined,
  options: {
    fromPanel?: boolean
    onOpen?: () => void
    /** The app wrote the link, not an agent, so the browser is not told it came from a session. */
    fromApp?: boolean
  } = {},
): boolean {
  if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return false
  const tab = canOpenReferenceTab(link, sessionId)
  if (tab && !wantsLinkItself(event) && openReferenceTab(link, sessionId, options)) {
    event.preventDefault()
    event.stopPropagation()
    options.onOpen?.()
    return true
  }
  // Where the tab takes the plain click, a modified or middle one opens the browser; elsewhere a
  // link keeps the usual pair of places.
  const writer = options.fromApp ? null : sessionId
  const opened = tab
    ? openSessionLink(link, writer, { destination: 'browser' })
    : openSessionLink(link, writer, { other: event.button === 0 && isMod(event) })
  if (!opened) return false
  event.preventDefault()
  event.stopPropagation()
  options.onOpen?.()
  return true
}
