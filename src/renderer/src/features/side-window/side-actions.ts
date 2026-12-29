// What the user does with side chats: opening floats or side-panel tabs, swapping homes,
// asking in a specific chat, bringing answers back to the main conversation, and promoting one.

import type { SessionSummary } from '@shared/agent-host'
import { splitLeadingThinking } from '@shared/leading-thinking'
import type { SideQuote } from '@shared/prompt-stash'
import type { SideAccess, SidePassage } from '@shared/side-sessions'
import type { ThreadState } from '@shared/thread'
import { deleteSession, renameSession } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { toast, undoToast } from '@renderer/components/ui/toast'
import {
  addDraftQuote,
  hydrateDraftQuotes,
  quoteToken,
  type DraftQuoteInput,
} from '@renderer/features/session/composer/draft-quotes'
import { readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { userText } from '@renderer/features/session/entries/user-text'
import { liveFallbackExcludingKey } from '@renderer/features/shell/open-surfaces'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  panelSideIdsOf,
  randomPendingToken,
  SIDE_MAX_FLOATS,
  sideAsked,
  sideWindowOf,
  topFloatId,
  updateSideWindow,
  useSidesStore,
  type SessionSides,
  type SideHome,
  type SidePlace,
  type SideSetup,
} from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { docKey, openDoc, openSession, popDocTab } from '@renderer/stores/view'
import type { SidePlaceKind } from './side-context'

/** A passage of the main conversation, as its selection gives it. */
export type AskedPassage = DraftQuoteInput & SidePassage

/** How long a deleted side chat can be brought back. */
const UNDO_MS = 6_000
/** The most of a whole side chat that its chip carries. */
const WHOLE_CHARS = 60_000

export const sideName = (side: SessionSummary | undefined): string =>
  side?.title || i18n.t('session:side.new')

/** Whether a session of this way is asked in a side chat itself. */
export const asksHere = (setup: SideSetup | null): boolean =>
  setup?.way === 'cached' || setup?.way === 'uncached'

const loading = new Map<string, Promise<SideSetup | null>>()
const panelOpenSeq = new Map<string, number>()

function nextPanelOpenSeq(sessionId: string): number {
  const seq = (panelOpenSeq.get(sessionId) ?? 0) + 1
  panelOpenSeq.set(sessionId, seq)
  return seq
}

/** Reads a session's side chats and how a new one would answer; null when its host did not say. */
export function loadSides(sessionId: string): Promise<SideSetup | null> {
  const running = loading.get(sessionId)
  if (running) return running
  const read = async (): Promise<SideSetup | null> => {
    try {
      const { sides, ...setup } = await host('sessions.sides', { sessionId })
      useSessionsStore.getState().upsertMany(sides)
      updateSideWindow(sessionId, (win) => ({ ...win, setup }))
      return setup
    } catch (error) {
      if (errorCode(error) !== 'unknown_method') throw error
      const setup: SideSetup = { way: 'old', readOnly: false, rereads: null }
      updateSideWindow(sessionId, (win) => ({ ...win, setup }))
      return setup
    }
  }
  const promise = read().finally(() => loading.delete(sessionId))
  loading.set(sessionId, promise)
  return promise
}

async function openBlank(sessionId: string): Promise<string> {
  const side = await host('sessions.sideOpen', { sessionId })
  useSessionsStore.getState().upsert(side)
  return side.id
}

/** Passages of sessions whose agent cannot answer beside them, held for opening a separate chat. */
const heldPassages = new Map<string, AskedPassage>()

export const heldPassage = (sessionId: string): AskedPassage | undefined =>
  heldPassages.get(sessionId)

/** Puts a quote after what a draft holds, and notifies its composer if mounted. */
function quoteInto(draft: string, quote: DraftQuoteInput, emit = true, focus = true): void {
  hydrateDraftQuotes(draft)
  const text = readDraft(draft)
  const added = addDraftQuote(draft, text, quote)
  if (!added) return
  const before = text === '' || /\s$/.test(text) ? text : `${text} `
  writeDraft(draft, `${before}${quoteToken(added.id)} `)
  if (emit) emitAppEvent({ kind: 'draft-written', draft, ...(focus ? { focus: true } : {}) })
}

/** Attaches a passage and/or initial question into a side chat's draft. */
function applyPayload(
  sessionId: string,
  sideId: string,
  payload: { passage?: AskedPassage; question?: string },
  alreadyMounted: boolean,
): void {
  if (payload.passage) {
    quoteInto(sideId, { ...payload.passage, sessionId }, alreadyMounted, true)
    const { entryId, start, end } = payload.passage
    host('sessions.sideMark', { sessionId: sideId, passage: { entryId, start, end } }).catch(
      () => {},
    )
  }
  if (payload.question) {
    const draft = readDraft(sideId).trimEnd()
    writeDraft(sideId, draft ? `${draft}\n\n${payload.question}` : payload.question)
    if (alreadyMounted) emitAppEvent({ kind: 'draft-written', draft: sideId })
  }
}

/** Removes a side chat tab from the session's side panel, collapsing the panel if it was the last tab. */
function removeFromPanel(sessionId: string, sideId: string): boolean {
  if (!panelSideIdsOf(sessionId).includes(sideId)) return false
  const key = docKey({ kind: 'side', id: sideId })
  popDocTab(sessionId, key, liveFallbackExcludingKey(sessionId, { key }))
  return true
}

/** Strips a float key (sideId or pending token) from all per-float fields of `win`. */
function stripKey(win: SessionSides, key: string): SessionSides {
  const floats = win.floats.filter((id) => id !== key)
  const pending = win.pending.filter((item) => item.token !== key)
  const away = win.away.filter((id) => id !== key)
  const zOrder = win.zOrder.filter((id) => id !== key)
  let free = win.free
  if (key in win.free) {
    const nextFree = { ...win.free }
    delete nextFree[key]
    free = nextFree
  }
  let front = win.front
  if (win.front[0] === key || win.front[1] === key) {
    const nextFront: Partial<Record<0 | 1, string>> = { ...win.front }
    if (nextFront[0] === key) delete nextFront[0]
    if (nextFront[1] === key) delete nextFront[1]
    front = nextFront
  }
  return { ...win, floats, pending, away, zOrder, free, front }
}

/** Moves `key` to the top of `zOrder`. */
function raiseZ(zOrder: readonly string[], key: string): string[] {
  return [...zOrder.filter((id) => id !== key), key]
}

/** Number of currently open floating slots (real floats + pending opens). */
export function floatCountOf(sessionId: string): number {
  const win = sideWindowOf(sessionId)
  return win.floats.length + win.pending.length
}

/** Whether another floating window can be opened for `sessionId` right now. */
export function canAddFloat(sessionId: string, existingSideId?: string): boolean {
  const win = sideWindowOf(sessionId)
  if (existingSideId && win.floats.includes(existingSideId)) return true
  return win.floats.length + win.pending.length < SIDE_MAX_FLOATS
}

/** Shows the 4-float limit toast and returns false. */
export function notifyMaxFloats(): false {
  toast(i18n.t('session:side.maxFloatsToast'), undefined, { tone: 'info' })
  return false
}

/** Checks whether opening a new side chat in the default home fits; notifies if floats are full. */
export function canOpenNewSide(sessionId: string): boolean {
  if (useSidesStore.getState().defaultHome === 'float' && !canAddFloat(sessionId)) {
    return notifyMaxFloats()
  }
  return true
}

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

/**
 * Opens an existing side chat as a floating window (or focuses it if already floating).
 * Enforces single-home: if it currently lives in the side panel, its panel tab is removed first.
 * Returns false (showing a toast) when 4 floats are already open.
 */
export function openInFloat(
  sessionId: string,
  sideId: string,
  payload?: { passage?: AskedPassage; question?: string },
): boolean {
  const win = sideWindowOf(sessionId)
  if (win.floats.includes(sideId)) {
    if (payload) applyPayload(sessionId, sideId, payload, true)
    updateSideWindow(sessionId, (current) => ({
      ...current,
      zOrder: raiseZ(current.zOrder, sideId),
      front: clearColumnFrontContaining(current.front, sideId),
    }))
    useSidesStore.setState({
      active: sideId,
      arriving: { id: sideId, send: Boolean(payload?.question) },
    })
    return true
  }
  if (!canAddFloat(sessionId)) return notifyMaxFloats()
  // Single-home invariant: remove from side panel before mounting in a float.
  removeFromPanel(sessionId, sideId)
  if (payload) applyPayload(sessionId, sideId, payload, false)
  updateSideWindow(sessionId, (current) => {
    const cleaned = stripKey(current, sideId)
    return {
      ...cleaned,
      floats: [...cleaned.floats, sideId],
      zOrder: raiseZ(cleaned.zOrder, sideId),
      front: {},
      cannotAskOpen: false,
    }
  })
  useSidesStore.setState({
    active: sideId,
    arriving: { id: sideId, send: Boolean(payload?.question) },
  })
  if (!useSessionsStore.getState().byId[sideId]) {
    void loadSides(sessionId).catch(() => {})
  }
  return true
}

function clearColumnFrontContaining(
  front: Readonly<Partial<Record<0 | 1, string>>>,
  sideId: string,
): Readonly<Partial<Record<0 | 1, string>>> {
  if (front[0] === sideId || front[1] === sideId) return front
  return {}
}

/**
 * Opens an existing side chat as a tab in the session's side panel, or starts a new blank side
 * chat tab when `sideId` is omitted. Enforces single-home by removing any matching float first.
 */
export function openSideInPanel(
  sessionId: string,
  sideId?: string,
  payload?: { passage?: AskedPassage; question?: string },
): boolean {
  if (sideId) {
    nextPanelOpenSeq(sessionId)
    const alreadyInPanel = panelSideIdsOf(sessionId).includes(sideId)
    // Single-home invariant: unmount float before opening in panel.
    updateSideWindow(sessionId, (current) => stripKey(current, sideId))
    if (payload) applyPayload(sessionId, sideId, payload, alreadyInPanel)
    openDoc(sessionId, { kind: 'side', id: sideId }, { preview: false })
    useSidesStore.setState({
      active: sideId,
      arriving: { id: sideId, send: Boolean(payload?.question) },
    })
    if (!useSessionsStore.getState().byId[sideId]) {
      void loadSides(sessionId).catch(() => {})
    }
    return true
  }
  return openNewSide(sessionId, { home: 'panel', ...payload })
}

export interface OpenSideOptions {
  home?: SideHome
  /** Kept for compatibility; `openNewSide` always opens a new side chat. */
  fresh?: boolean
  passage?: AskedPassage
  question?: string
}

/**
 * Opens a brand-new side chat in `options.home` (or the user's saved default home).
 * Checks the 4-float limit synchronously and returns false (with toast) before touching anything.
 * Guards against late async `sessions.sideOpen` responses (#12451).
 */
export function openNewSide(sessionId: string, options: OpenSideOptions = {}): boolean {
  const home = options.home ?? useSidesStore.getState().defaultHome
  if (home === 'float') {
    if (!canAddFloat(sessionId)) return notifyMaxFloats()
    const token = randomPendingToken()
    updateSideWindow(sessionId, (current) => ({
      ...current,
      pending: [...current.pending, { token, error: null }],
      zOrder: raiseZ(current.zOrder, token),
      front: {},
      cannotAskOpen: false,
    }))
    void finishPendingFloat(sessionId, token, options)
    return true
  }
  const seq = nextPanelOpenSeq(sessionId)
  void finishNewPanelSide(sessionId, seq, options)
  return true
}

async function finishPendingFloat(
  sessionId: string,
  token: string,
  options: OpenSideOptions,
): Promise<void> {
  try {
    const setup = sideWindowOf(sessionId).setup ?? (await loadSides(sessionId))
    if (!sideWindowOf(sessionId).pending.some((p) => p.token === token)) return
    if (!asksHere(setup)) {
      if (options.passage) heldPassages.set(sessionId, options.passage)
      updateSideWindow(sessionId, (current) => ({
        ...stripKey(current, token),
        cannotAskOpen: true,
      }))
      return
    }
    const sideId = await openBlank(sessionId)
    // Race guard (#12451): if the user closed or switched this slot while waiting, do not hijack UI.
    const latest = sideWindowOf(sessionId)
    if (!latest.pending.some((p) => p.token === token)) return
    // Host may reuse an existing unasked blank side chat: uphold single-home strictly.
    const alreadyFloating = latest.floats.includes(sideId)
    if (!alreadyFloating) removeFromPanel(sessionId, sideId)
    applyPayload(sessionId, sideId, options, alreadyFloating)
    updateSideWindow(sessionId, (current) => {
      if (!current.pending.some((p) => p.token === token)) return current
      const pending = current.pending.filter((p) => p.token !== token)
      const free = { ...current.free }
      if (token in free) {
        if (!alreadyFloating) free[sideId] = free[token]!
        delete free[token]
      }
      const floats = alreadyFloating ? current.floats : [...current.floats, sideId]
      const zOrder = raiseZ(
        current.zOrder.filter((id) => id !== token),
        sideId,
      )
      return {
        ...current,
        floats,
        pending,
        free,
        front: {},
        zOrder,
        cannotAskOpen: false,
      }
    })
    useSidesStore.setState({
      active: sideId,
      arriving: { id: sideId, send: Boolean(options.question) },
    })
  } catch (error) {
    updateSideWindow(sessionId, (current) => {
      if (!current.pending.some((p) => p.token === token)) return current
      return {
        ...current,
        pending: current.pending.map((p) =>
          p.token === token ? { ...p, error: errorMessage(error) } : p,
        ),
      }
    })
  }
}

async function finishNewPanelSide(
  sessionId: string,
  seq: number,
  options: OpenSideOptions,
): Promise<void> {
  try {
    const setup = sideWindowOf(sessionId).setup ?? (await loadSides(sessionId))
    if (panelOpenSeq.get(sessionId) !== seq) return
    if (!asksHere(setup)) {
      if (options.passage) heldPassages.set(sessionId, options.passage)
      updateSideWindow(sessionId, (current) => ({ ...current, cannotAskOpen: true }))
      return
    }
    const sideId = await openBlank(sessionId)
    // Race guard (#12451): ignore if the user started another action while waiting.
    if (panelOpenSeq.get(sessionId) !== seq) return
    const alreadyInPanel = panelSideIdsOf(sessionId).includes(sideId)
    // Single-home invariant: if host returned a blank chat currently open as a float, move it.
    updateSideWindow(sessionId, (current) => stripKey(current, sideId))
    applyPayload(sessionId, sideId, options, alreadyInPanel)
    openDoc(sessionId, { kind: 'side', id: sideId }, { preview: false })
    useSidesStore.setState({
      active: sideId,
      arriving: { id: sideId, send: Boolean(options.question) },
    })
  } catch (error) {
    if (panelOpenSeq.get(sessionId) !== seq) return
    tell(error)
  }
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

/** Dismisses the CannotAsk notice float. */
export function closeCannotAsk(sessionId: string): void {
  heldPassages.delete(sessionId)
  updateSideWindow(sessionId, (current) => ({ ...current, cannotAskOpen: false }))
  if (useSidesStore.getState().active === sessionId) {
    useSidesStore.setState({ active: null })
    emitAppEvent({ kind: 'focus-composer', sessionId })
  }
}

/**
 * Compatibility entry point used by `/btw`, selection pills and tests.
 * Opens a new side chat in `options.home` (defaulting to the user's saved default home).
 */
export function openSide(sessionId: string, options: OpenSideOptions = {}): boolean {
  return openNewSide(sessionId, options)
}

export function newSide(sessionId: string): boolean {
  return openNewSide(sessionId, { home: 'float' })
}

/**
 * Opens or focuses an existing side chat: if it is already open (as a float or a side-panel tab),
 * jumps to it where it lives; otherwise opens it in the user's default home.
 */
export function pickSide(sessionId: string, sideId: string): boolean {
  const win = sideWindowOf(sessionId)
  if (win.floats.includes(sideId)) {
    return openInFloat(sessionId, sideId)
  }
  if (panelSideIdsOf(sessionId).includes(sideId)) {
    return openSideInPanel(sessionId, sideId)
  }
  return useSidesStore.getState().defaultHome === 'panel'
    ? openSideInPanel(sessionId, sideId)
    : openInFloat(sessionId, sideId)
}

/**
 * Switches one floating window slot (`fromKey`, a sideId or pending token) to `toSideId`:
 * if `toSideId` is already open in a float or panel tab, jumps there instead; otherwise replaces
 * `fromKey` in place (preserving column/free geometry).
 */
export function switchFloatSide(sessionId: string, fromKey: string, toSideId: string): void {
  if (fromKey === toSideId) return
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
    const away = current.away.filter((id) => id !== toSideId)
    return { ...current, floats, pending, free, front, zOrder, away }
  })
  useSidesStore.setState({ active: toSideId, arriving: { id: toSideId, send: false } })
  if (!useSessionsStore.getState().byId[toSideId]) {
    void loadSides(sessionId).catch(() => {})
  }
}

/** Appends a selected passage to an existing open side chat and brings it into focus. */
export function appendPassageToSide(
  sessionId: string,
  sideId: string,
  passage: AskedPassage,
): boolean {
  const win = sideWindowOf(sessionId)
  if (win.floats.includes(sideId)) {
    return openInFloat(sessionId, sideId, { passage })
  }
  if (panelSideIdsOf(sessionId).includes(sideId)) {
    return openSideInPanel(sessionId, sideId, { passage })
  }
  return pickSide(sessionId, sideId)
}

/** Moves focus to the next remaining float, or back to the main session composer if none remain. */
function refocusAfterFloatHide(sessionId: string): void {
  const next = topFloatId(sideWindowOf(sessionId))
  if (next) {
    useSidesStore.setState({ active: next, arriving: { id: next, send: false } })
  } else {
    useSidesStore.setState({ active: null })
    emitAppEvent({ kind: 'focus-composer', sessionId })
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

/** Hides all open floating windows into `away` (so Mod+J can bring them back), returning focus to main. */
function putFloatsAway(sessionId: string, focusMain = true): void {
  const win = sideWindowOf(sessionId)
  const { byId } = useSessionsStore.getState()
  const hadFocusInFloat =
    useSidesStore.getState().active !== null &&
    (win.floats.includes(useSidesStore.getState().active!) ||
      win.pending.some((p) => p.token === useSidesStore.getState().active) ||
      useSidesStore.getState().active === sessionId)
  const savedAway = win.floats.filter((id) => {
    const summary = byId[id]
    return summary !== undefined && sideAsked(summary)
  })
  heldPassages.delete(sessionId)
  updateSideWindow(sessionId, (current) => ({
    ...current,
    floats: [],
    pending: [],
    away: savedAway,
    front: {},
    free: {},
    zOrder: [],
    cannotAskOpen: false,
  }))
  if (hadFocusInFloat || focusMain) {
    if (hadFocusInFloat) useSidesStore.setState({ active: null })
    if (focusMain) emitAppEvent({ kind: 'focus-composer', sessionId })
  }
}

/** Compatibility helper: hides all floats of `sessionId`. */
export function hideSide(sessionId: string): void {
  const win = sideWindowOf(sessionId)
  if (win.floats.length === 0 && win.pending.length === 0 && !win.cannotAskOpen) return
  putFloatsAway(sessionId, true)
}

/**
 * `Mod+J` / Hide all: only manages floating windows, never touching side-panel tabs.
 * If any float is open, hides them all into `away`; if none are open and `away` has chats,
 * restores them; otherwise opens a new floating side chat.
 */
export function toggleAllFloats(sessionId: string): void {
  const win = sideWindowOf(sessionId)
  if (win.floats.length > 0 || win.pending.length > 0 || win.cannotAskOpen) {
    putFloatsAway(sessionId, true)
    return
  }
  if (win.away.length > 0) {
    const { byId } = useSessionsStore.getState()
    const { leaving } = useSidesStore.getState()
    const inPanel = new Set(panelSideIdsOf(sessionId))
    const restored = win.away
      .filter((id) => !leaving.includes(id) && !inPanel.has(id) && Boolean(byId[id]?.side))
      .slice(0, SIDE_MAX_FLOATS)
    updateSideWindow(sessionId, (current) => ({
      ...current,
      floats: restored,
      away: [],
      front: {},
      free: {},
      zOrder: restored,
    }))
    if (restored.length > 0) {
      const top = restored[restored.length - 1]!
      useSidesStore.setState({ active: top, arriving: { id: top, send: false } })
      return
    }
  }
  openNewSide(sessionId, { home: 'float' })
}

/** Compatibility alias for `toggleAllFloats`. */
export function toggleSide(sessionId: string): void {
  toggleAllFloats(sessionId)
}

/** Moves a floating side chat into a tab in the session's side panel. */
export function dockSideToPanel(sessionId: string, sideId: string): void {
  openSideInPanel(sessionId, sideId)
}

/**
 * Moves a side chat tab out of the side panel into a floating window.
 * Checks the 4-float limit first so the panel tab stays untouched if floats are full.
 */
export function popSideToFloat(sessionId: string, sideId: string): boolean {
  if (!canAddFloat(sessionId, sideId)) return notifyMaxFloats()
  return openInFloat(sessionId, sideId)
}

/** Sends a suggested question directly into a specific side chat. */
export function askInSide(_sessionId: string, sideId: string, question: string): void {
  const draft = readDraft(sideId).trimEnd()
  writeDraft(sideId, draft ? `${draft}\n\n${question}` : question)
  emitAppEvent({ kind: 'draft-written', draft: sideId })
  useSidesStore.setState({ arriving: { id: sideId, send: true } })
}

const tell = (error: unknown): void => toast(errorMessage(error), undefined, { tone: 'warning' })

export function nameSide(sideId: string, title: string): void {
  const name = title.trim()
  if (name) renameSession(sideId, name).catch(tell)
}

export async function setSideAccess(sideId: string, access: SideAccess): Promise<void> {
  const { byId, upsert } = useSessionsStore.getState()
  const before = byId[sideId]
  if (!before?.side || before.side.access === access) return
  upsert({ ...before, side: { ...before.side, access } })
  try {
    await host('sessions.sideAccess', { sessionId: sideId, access })
  } catch (error) {
    const now = useSessionsStore.getState().byId[sideId]
    if (now?.side) upsert({ ...now, side: { ...now.side, access: before.side.access } })
    tell(error)
  }
}

/** Makes the side chat a session of its own, which the main area opens. */
export async function keepSide(sessionId: string, sideId: string): Promise<void> {
  try {
    const kept = await host('sessions.sideKeep', { sessionId: sideId })
    removeFromPanel(sessionId, sideId)
    updateSideWindow(sessionId, (current) => stripKey(current, sideId))
    useSidesStore.setState((s) => (s.active === sideId ? { active: null } : s))
    useSessionsStore.getState().upsert(kept)
    openSession(kept.id, kept.projectPath)
  } catch (error) {
    tell(error)
  }
}

/** Opens a session given the conversation as text, for an agent that cannot answer beside it. */
export async function openApart(sessionId: string): Promise<void> {
  const passage = heldPassages.get(sessionId)
  const apart = await host('sessions.sideApart', { sessionId })
  useSessionsStore.getState().upsert(apart)
  if (passage) quoteInto(apart.id, { ...passage, sessionId })
  heldPassages.delete(sessionId)
  updateSideWindow(sessionId, (current) => ({ ...current, cannotAskOpen: false }))
  openSession(apart.id, apart.projectPath)
}

/** Deletes a side chat once it can no longer be brought back, remembering its home for Undo. */
export function deleteSide(sessionId: string, sideId: string): void {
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

// Back to the main conversation.

const side = (sideId: string, rest: Pick<SideQuote, 'what' | 'other'>): SideQuote => ({
  sessionId: sideId,
  name: sideName(useSessionsStore.getState().byId[sideId]),
  ...rest,
})

/**
 * Puts a part of a side chat into the main conversation's composer as a chip, never sent by
 * itself; when triggered from a floating window, hides all floats into `away` so they do not
 * cover the send button. From a panel tab, the side panel stays open.
 */
export function bringBack(
  sideId: string,
  text: string,
  what: 'passage' | 'answer',
  place: SidePlaceKind = 'float',
): void {
  putIntoMain(sideId, { text, side: side(sideId, { what }) }, place, true)
}

function putIntoMain(
  sideId: string,
  quote: DraftQuoteInput,
  place: SidePlaceKind,
  mayHideFloats: boolean,
): void {
  const mainId = useSessionsStore.getState().byId[sideId]?.parentId
  if (!mainId) return
  if (place === 'float' && mayHideFloats) {
    putFloatsAway(mainId, false)
    quoteInto(mainId, quote, true, true)
  } else {
    quoteInto(mainId, quote, true, mayHideFloats)
  }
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
      place === 'panel'
        ? activeNow === null || activeNow === sideId
        : winNow.floats.includes(sideId) && (activeNow === null || activeNow === sideId)
    putIntoMain(
      sideId,
      {
        text,
        side: side(sideId, { what: 'summary', ...(whole ? { other: whole } : {}) }),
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
