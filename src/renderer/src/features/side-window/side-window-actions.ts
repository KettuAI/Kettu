// Actions invoked only from open floating side chats, side-panel tabs, or the side-chat menu.
// Kept out of the startup bundle so the main window loads them only when side-chat UI mounts.

import { splitLeadingThinking } from '@shared/leading-thinking'
import type { ThreadState } from '@shared/thread'
import { deleteSession } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { undoToast } from '@renderer/components/ui/toast'
import { readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { userText } from '@renderer/features/session/entries/user-text'
import { host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  panelSideIdsOf,
  sideWindowOf,
  updateSideWindow,
  useSidesStore,
  type SidePlace,
} from '@renderer/stores/sides'
import { openInSessionPanel, showTabWindow } from '@renderer/stores/tab-windows'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession } from '@renderer/stores/view'
import {
  closeCannotAsk,
  finishPendingFloat,
  heldPassage,
  loadSides,
  openInFloat,
  openSideInPanel,
  pickSide,
  putIntoMain,
  quoteInto,
  raiseZ,
  refocusAfterFloatHide,
  removeFromPanel,
  sideName,
  sideQuoteOf,
  stripFromAway,
  stripKey,
  tell,
} from './side-actions'
import type { SidePlaceKind } from './side-context'

/** How long a deleted side chat can be brought back. */
const UNDO_MS = 6_000
/** The most of a whole side chat that its chip carries. */
const WHOLE_CHARS = 60_000

/** Brings an already-open floating window to the front of its column and raises its z-order. */
export function bringFloatToFront(
  sessionId: string,
  key: string,
  column?: 0 | 1,
  focusComposer = true,
): void {
  updateSideWindow(sessionId, (win) => {
    const nextFront = column !== undefined ? { ...win.front, [column]: key } : win.front
    return {
      ...win,
      front: nextFront,
      zOrder: raiseZ(win.zOrder, key),
    }
  })
  if (focusComposer) {
    useSidesStore.setState({ active: key, arriving: { id: key, send: false } })
  }
}

/** Raises a float in z-order (e.g., on pointer down / focus) without changing auto columns. */
export function focusFloat(sessionId: string, key: string): void {
  updateSideWindow(sessionId, (win) => {
    if (win.zOrder.at(-1) === key) return win
    return { ...win, zOrder: raiseZ(win.zOrder, key) }
  })
}

/** Commits a dragged or resized position for one floating window, opting it out of auto-layout. */
export function setFloatFree(sessionId: string, key: string, place: SidePlace): void {
  updateSideWindow(sessionId, (win) => ({
    ...win,
    free: { ...win.free, [key]: place },
    zOrder: raiseZ(win.zOrder, key),
  }))
}

/** Returns one free floating window back into automatic layout. */
export function resetFloatFree(sessionId: string, key: string): void {
  updateSideWindow(sessionId, (win) => {
    if (!(key in win.free)) return win
    const free = { ...win.free }
    delete free[key]
    return { ...win, free }
  })
}

/** Returns all floating windows of `sessionId` into neat automatic column/stack layout. */
export function tidyFloats(sessionId: string): void {
  updateSideWindow(sessionId, (win) => ({
    ...win,
    free: {},
    front: {},
    zOrder: [...win.floats, ...win.pending.map((p) => p.token)],
  }))
}

/** Retries a failed pending float slot. */
export function retryPendingFloat(sessionId: string, token: string): void {
  updateSideWindow(sessionId, (current) => ({
    ...current,
    pending: current.pending.map((p) => (p.token === token ? { ...p, error: null } : p)),
  }))
  void finishPendingFloat(sessionId, token, { home: 'float' })
}

/** Dismisses a pending (loading or errored) float slot. */
export function dismissPendingFloat(sessionId: string, token: string): void {
  const wasActive = useSidesStore.getState().active === token
  updateSideWindow(sessionId, (current) => stripKey(current, token))
  if (wasActive) refocusAfterFloatHide(sessionId)
}

/**
 * Switches one floating window slot (`fromKey`, a sideId or pending token) to `toSideId`:
 * if `toSideId` is already open in a float or panel tab, jumps there instead; otherwise replaces
 * `fromKey` in place (preserving column/free geometry).
 */
export function switchFloatSide(sessionId: string, fromKey: string, toSideId: string): void {
  if (fromKey === toSideId || showTabWindow('side', toSideId)) return
  const win = sideWindowOf(sessionId)
  if (win.floats.includes(toSideId)) {
    openInFloat(sessionId, toSideId)
    return
  }
  if (panelSideIdsOf(sessionId).includes(toSideId)) {
    openSideInPanel(sessionId, toSideId)
    return
  }
  updateSideWindow(sessionId, (current) => {
    const floatIndex = current.floats.indexOf(fromKey)
    const pendingIndex = current.pending.findIndex((p) => p.token === fromKey)
    if (floatIndex < 0 && pendingIndex < 0) return current
    const floats =
      floatIndex >= 0
        ? current.floats.map((id, i) => (i === floatIndex ? toSideId : id))
        : [...current.floats, toSideId]
    const pending =
      pendingIndex >= 0 ? current.pending.filter((p) => p.token !== fromKey) : current.pending
    const free = { ...current.free }
    if (fromKey in free) {
      free[toSideId] = free[fromKey]!
      delete free[fromKey]
    }
    const front: Partial<Record<0 | 1, string>> = { ...current.front }
    if (front[0] === fromKey) front[0] = toSideId
    if (front[1] === fromKey) front[1] = toSideId
    const zOrder = raiseZ(
      current.zOrder.filter((id) => id !== fromKey),
      toSideId,
    )
    const away = stripFromAway(current.away, toSideId)
    return { ...current, floats, pending, free, front, zOrder, away }
  })
  useSidesStore.setState({ active: toSideId, arriving: { id: toSideId, send: false } })
  if (!useSessionsStore.getState().byId[toSideId]) {
    void loadSides(sessionId).catch(() => {})
  }
}

/** Hides one floating side chat window without affecting other floats or side-panel tabs. */
export function hideFloat(sessionId: string, sideId: string): void {
  const win = sideWindowOf(sessionId)
  if (win.pending.some((p) => p.token === sideId)) {
    dismissPendingFloat(sessionId, sideId)
    return
  }
  if (!win.floats.includes(sideId)) return
  const wasActive = useSidesStore.getState().active === sideId
  updateSideWindow(sessionId, (current) => stripKey(current, sideId))
  if (wasActive) refocusAfterFloatHide(sessionId)
}

/** Moves a floating side chat into a tab in the session's side panel. */
export function dockSideToPanel(sessionId: string, sideId: string): void {
  openSideInPanel(sessionId, sideId)
}

/** Sends a suggested question directly into a specific side chat. */
export function askInSide(_sessionId: string, sideId: string, question: string): void {
  const draft = readDraft(sideId).trimEnd()
  writeDraft(sideId, draft ? `${draft}\n\n${question}` : question)
  emitAppEvent({ kind: 'draft-written', draft: sideId })
  useSidesStore.setState({ arriving: { id: sideId, send: true } })
}

/** Opens a session given the conversation as text, for an agent that cannot answer beside it. */
export async function openApart(sessionId: string): Promise<void> {
  const passage = heldPassage(sessionId)
  const apart = await host('sessions.sideApart', { sessionId })
  useSessionsStore.getState().upsert(apart)
  if (passage) quoteInto(apart.id, { ...passage, sessionId })
  closeCannotAsk(sessionId, false)
  openSession(apart.id, apart.projectPath)
}

/** Deletes a side chat once it can no longer be brought back, remembering its home for Undo. */
export function deleteSide(sessionId: string, sideId: string): void {
  if (openInSessionPanel({ kind: 'deleted-side', id: sideId })) return window.close()
  const { byId } = useSessionsStore.getState()
  const wasInPanel = panelSideIdsOf(sessionId).includes(sideId)
  const wasInFloat = sideWindowOf(sessionId).floats.includes(sideId)
  const back = (): void =>
    useSidesStore.setState((s) => ({ leaving: s.leaving.filter((id) => id !== sideId) }))
  useSidesStore.setState((s) => ({ leaving: [...s.leaving, sideId] }))
  if (wasInPanel) removeFromPanel(sessionId, sideId)
  if (wasInFloat) hideFloat(sessionId, sideId)
  else updateSideWindow(sessionId, (current) => stripKey(current, sideId))
  let kept = false
  undoToast(
    { title: i18n.t('session:side.deleted', { name: sideName(byId[sideId]) }) },
    {
      label: i18n.t('common:actions.undo'),
      onClick: () => {
        kept = true
        back()
        if (wasInPanel) openSideInPanel(sessionId, sideId)
        else if (wasInFloat) openInFloat(sessionId, sideId)
        else pickSide(sessionId, sideId)
      },
    },
    {
      duration: UNDO_MS,
      onDismiss: () => {
        if (kept) return
        deleteSession(sideId).catch(tell).finally(back)
      },
    },
  )
}

/** What was said in a side chat, each question marked as one. */
function wholeOf(state: ThreadState): string {
  const parts = state.order.flatMap((id) => {
    const entry = state.byId[id]
    if (entry?.kind === 'user') {
      const text = userText(entry.content).trim()
      return text ? [`${i18n.t('session:side.asked')} ${text}`] : []
    }
    const text = entry?.kind === 'agent' ? splitLeadingThinking(entry.markdown).body.trim() : ''
    return text ? [text] : []
  })
  return parts.join('\n\n').slice(0, WHOLE_CHARS)
}

/** Has a side chat summed up, and puts that into the main conversation's composer. */
export async function sumUpSide(
  sessionId: string,
  sideId: string,
  place: SidePlaceKind = 'float',
): Promise<void> {
  if (sideWindowOf(sessionId).digesting.includes(sideId)) return
  updateSideWindow(sessionId, (current) => ({
    ...current,
    digesting: [...current.digesting, sideId],
  }))
  try {
    const { text } = await host('sessions.sideDigest', {
      sessionId: sideId,
      ...(i18n.language ? { language: i18n.language } : {}),
    })
    const state = useThreadsStore.getState().replicas[sideId]?.state
    const whole = state ? wholeOf(state) : ''
    // Race guard (#12451): if the user switched focus to a different side chat while waiting,
    // still add the summary chip to the main draft without hiding or stealing focus from them.
    const activeNow = useSidesStore.getState().active
    const winNow = sideWindowOf(sessionId)
    const stillHere =
      place !== 'float'
        ? activeNow === null || activeNow === sideId
        : winNow.floats.includes(sideId) && (activeNow === null || activeNow === sideId)
    putIntoMain(
      sideId,
      {
        text,
        side: sideQuoteOf(sideId, { what: 'summary', ...(whole ? { other: whole } : {}) }),
      },
      place,
      stillHere,
    )
  } catch (error) {
    tell(error)
  } finally {
    updateSideWindow(sessionId, (current) => ({
      ...current,
      digesting: current.digesting.filter((id) => id !== sideId),
    }))
  }
}
