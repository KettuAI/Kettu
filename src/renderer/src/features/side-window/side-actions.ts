// Core startup actions for side chats: opening floats or side-panel tabs, toggling floats,
// quoting passages, and bringing answers back to the main conversation.
// Window-only and menu-only actions live in `./side-window-actions` to keep startup lean.

import type { SessionSummary } from '@shared/agent-host'
import type { SideQuote } from '@shared/prompt-stash'
import type { SideAccess, SidePassage } from '@shared/side-sessions'
import { renameSession } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import {
  addDraftQuote,
  hydrateDraftQuotes,
  quoteToken,
  type DraftQuoteInput,
} from '@renderer/features/session/composer/draft-quotes'
import { readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { liveFallbackExcludingKey } from '@renderer/features/shell/open-surfaces'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { ownTab } from '@renderer/lib/window-role'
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
  type AwayFloats,
  type SessionSides,
  type SideHome,
  type SidePlace,
  type SideSetup,
} from '@renderer/stores/sides'
import { composeInSession } from '@renderer/stores/tab-session'
import { showTabWindow, tabWindowOf } from '@renderer/stores/tab-windows'
import {
  closeSideNotice,
  docKey,
  isDocKind,
  openDoc,
  openSession,
  openSideNotice,
  popDocTab,
  selectedTabKey,
  SIDE_NOTICE_KEY,
  useViewStore,
  type SidePane,
} from '@renderer/stores/view'
import type { SidePlaceKind } from './side-context'

/** A passage of the main conversation, as its selection gives it. */
export type AskedPassage = DraftQuoteInput & SidePassage

/** Optional initial content passed when opening or focusing a side chat. */
export interface SideOpenPayload {
  passage?: AskedPassage
  question?: string
}

export interface OpenSideOptions extends SideOpenPayload {
  home?: SideHome
}

export const sideName = (side: SessionSummary | undefined): string =>
  side?.title || i18n.t('session:side.new')

/** Whether a session of this way is asked in a side chat itself. */
export const asksHere = (setup: SideSetup | null): boolean =>
  setup?.way === 'cached' || setup?.way === 'uncached'

export const tell = (error: unknown): void =>
  toast(errorMessage(error), undefined, { tone: 'warning' })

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
export function quoteInto(draft: string, quote: DraftQuoteInput, emit = true, focus = true): void {
  hydrateDraftQuotes(draft)
  const text = readDraft(draft)
  const added = addDraftQuote(draft, text, quote)
  if (!added) return
  const before = text === '' || /\s$/.test(text) ? text : `${text} `
  writeDraft(draft, `${before}${quoteToken(added.id)} `)
  if (emit) emitAppEvent({ kind: 'draft-written', draft, ...(focus ? { focus: true } : {}) })
}

const hasPayload = (payload: SideOpenPayload): boolean =>
  Boolean(payload.passage || payload.question)

/** Attaches a passage and/or initial question into a side chat's draft without overwriting existing text. */
function applyPayload(
  sessionId: string,
  sideId: string,
  payload: SideOpenPayload,
  alreadyMounted: boolean,
  focus = true,
): void {
  if (payload.passage) {
    quoteInto(sideId, { ...payload.passage, sessionId }, alreadyMounted, focus)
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

const HANDED = 'kettu-side-window'
let handing: BroadcastChannel | null = null

interface Handed {
  sideId: string
  payload: SideOpenPayload
}

/** Shows the side chat's own window, with what was to open it. False when it has none. */
function showAwaySide(sideId: string, payload: SideOpenPayload = {}): boolean {
  if (!showTabWindow('side', sideId)) return false
  if (hasPayload(payload)) {
    handing ??= new BroadcastChannel(HANDED)
    handing.postMessage({ sideId, payload } satisfies Handed)
  }
  return true
}

/** In a side chat's own window: takes what other windows put into it. Returns what ends that. */
export function takeHanded(sessionId: string, sideId: string): () => void {
  const channel = new BroadcastChannel(HANDED)
  channel.onmessage = ({ data }: MessageEvent<Handed>) => {
    if (data.sideId !== sideId) return
    applyPayload(sessionId, sideId, data.payload, true)
    useSidesStore.setState({
      active: sideId,
      arriving: { id: sideId, send: Boolean(data.payload.question) },
    })
  }
  return () => channel.close()
}

/** The side chat is in a window of its own, so it floats here no more. */
export function leaveFloat(sessionId: string, sideId: string): void {
  updateSideWindow(sessionId, (current) =>
    current.floats.includes(sideId) ? stripKey(current, sideId) : current,
  )
  useSidesStore.setState((s) => (s.active === sideId ? { active: null } : s))
}

/** Its own window closed: its tab here goes too when the side chat itself has gone. */
export function leftSide(sessionId: string, sideId: string): void {
  if (!useSessionsStore.getState().byId[sideId]?.side) removeFromPanel(sessionId, sideId)
}

/** Saves an abandoned open's question/passage into the blank side chat's draft without sending or focusing. */
function stashInBlankSide(sessionId: string, sideId: string, payload: SideOpenPayload): void {
  const mounted =
    sideWindowOf(sessionId).floats.includes(sideId) || panelSideIdsOf(sessionId).includes(sideId)
  applyPayload(sessionId, sideId, payload, mounted, false)
}

/** Appends a failed/abandoned open's question/passage back to the main draft without overwriting or stealing focus. */
function restoreToMainDraft(sessionId: string, payload: SideOpenPayload): void {
  if (payload.passage) {
    quoteInto(sessionId, { ...payload.passage, sessionId }, true, false)
  }
  if (payload.question) {
    const draft = readDraft(sessionId).trimEnd()
    writeDraft(sessionId, draft ? `${draft}\n\n${payload.question}` : payload.question)
    emitAppEvent({ kind: 'draft-written', draft: sessionId })
  }
}

/** Removes a side chat tab from the session's side panel, collapsing the panel if it was the last tab. */
export function removeFromPanel(sessionId: string, sideId: string): boolean {
  if (!panelSideIdsOf(sessionId).includes(sideId)) return false
  const key = docKey({ kind: 'side', id: sideId })
  popDocTab(sessionId, key, liveFallbackExcludingKey(sessionId, { key }))
  return true
}

/** Removes `key` from a saved `AwayFloats` snapshot, returning null when nothing remains. */
export function stripFromAway(away: AwayFloats | null, key: string): AwayFloats | null {
  if (!away) return null
  const floats = away.floats.filter((id) => id !== key)
  if (floats.length === 0) return null
  const zOrder = away.zOrder.filter((id) => id !== key)
  let free = away.free
  if (key in away.free) {
    const nextFree = { ...away.free }
    delete nextFree[key]
    free = nextFree
  }
  let front = away.front
  if (away.front[0] === key || away.front[1] === key) {
    const nextFront: Partial<Record<0 | 1, string>> = { ...away.front }
    if (nextFront[0] === key) delete nextFront[0]
    if (nextFront[1] === key) delete nextFront[1]
    front = nextFront
  }
  if (
    floats.length === away.floats.length &&
    zOrder.length === away.zOrder.length &&
    free === away.free &&
    front === away.front
  ) {
    return away
  }
  return { floats, front, free, zOrder }
}

/** Strips a float key (sideId or pending token) from all per-float fields of `win`. */
export function stripKey(win: SessionSides, key: string): SessionSides {
  const floats = win.floats.filter((id) => id !== key)
  const pending = win.pending.filter((item) => item.token !== key)
  const away = stripFromAway(win.away, key)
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
export function raiseZ(zOrder: readonly string[], key: string): string[] {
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

/** Whether `pickSide(sessionId, sideId)` can open or focus `sideId` without hitting the float cap. */
export function canPickSide(sessionId: string, sideId: string): boolean {
  const win = sideWindowOf(sessionId)
  if (win.floats.includes(sideId) || panelSideIdsOf(sessionId).includes(sideId)) return true
  if (tabWindowOf('side', sideId) !== null) return true
  if (useSidesStore.getState().defaultHome === 'panel') return true
  return canAddFloat(sessionId, sideId)
}

function clearColumnFrontContaining(
  front: Readonly<Partial<Record<0 | 1, string>>>,
  sideId: string,
): Readonly<Partial<Record<0 | 1, string>>> {
  if (front[0] === sideId || front[1] === sideId) return front
  return {}
}

/**
 * Opens an existing side chat as a floating window (or focuses it if already floating).
 * Enforces single-home: if it currently lives in the side panel, its panel tab is removed first.
 * Returns false (showing a toast) when 4 floats are already open.
 */
export function openInFloat(sessionId: string, sideId: string, payload?: SideOpenPayload): boolean {
  if (showAwaySide(sideId, payload)) return true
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
      cannotAskHome: current.cannotAskHome === 'float' ? null : current.cannotAskHome,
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

/**
 * Opens an existing side chat as a tab in the session's side panel, or starts a new blank side
 * chat tab when `sideId` is omitted. Enforces single-home by removing any matching float first.
 */
export function openSideInPanel(
  sessionId: string,
  sideId?: string,
  payload?: SideOpenPayload,
): boolean {
  if (sideId) {
    if (showAwaySide(sideId, payload)) return true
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
      cannotAskHome: current.cannotAskHome === 'float' ? null : current.cannotAskHome,
    }))
    void finishPendingFloat(sessionId, token, options)
    return true
  }
  const seq = nextPanelOpenSeq(sessionId)
  void finishNewPanelSide(sessionId, seq, options)
  return true
}

export async function finishPendingFloat(
  sessionId: string,
  token: string,
  options: OpenSideOptions,
): Promise<void> {
  const slotGone = (): boolean => !sideWindowOf(sessionId).pending.some((p) => p.token === token)
  try {
    const setup = sideWindowOf(sessionId).setup ?? (await loadSides(sessionId))
    if (slotGone()) {
      if (!hasPayload(options)) return
      if (!asksHere(setup)) {
        restoreToMainDraft(sessionId, options)
        return
      }
    } else if (!asksHere(setup)) {
      if (options.passage) heldPassages.set(sessionId, options.passage)
      if (options.question) restoreToMainDraft(sessionId, { question: options.question })
      updateSideWindow(sessionId, (current) => ({
        ...stripKey(current, token),
        cannotAskHome: 'float',
      }))
      return
    }
    const sideId = await openBlank(sessionId)
    // Race guard (#12451): if the user closed or switched this slot while waiting, do not hijack UI,
    // yet preserve any question or passage in the blank side chat's draft without sending it.
    const latest = sideWindowOf(sessionId)
    if (!latest.pending.some((p) => p.token === token)) {
      if (hasPayload(options)) stashInBlankSide(sessionId, sideId, options)
      return
    }
    if (showAwaySide(sideId, options)) {
      updateSideWindow(sessionId, (current) => stripKey(current, token))
      return
    }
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
        cannotAskHome: current.cannotAskHome === 'float' ? null : current.cannotAskHome,
      }
    })
    useSidesStore.setState({
      active: sideId,
      arriving: { id: sideId, send: Boolean(options.question) },
    })
  } catch (error) {
    if (hasPayload(options)) restoreToMainDraft(sessionId, options)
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

interface PanelOpenState {
  pane: SidePane | undefined
  doc: string | undefined
  selected: string | undefined
}

function readPanelOpenState(sessionId: string): PanelOpenState {
  const view = useViewStore.getState()
  return {
    pane: view.sidePane[sessionId],
    doc: view.sideDoc[sessionId],
    selected: selectedTabKey(sessionId),
  }
}

function panelMovedAway(start: PanelOpenState, now: PanelOpenState): boolean {
  if (now.pane !== start.pane) return true
  if (now.pane && isDocKind(now.pane) && now.doc !== start.doc) return true
  if (
    start.selected !== undefined &&
    now.selected !== undefined &&
    now.selected !== start.selected
  ) {
    return true
  }
  return false
}

async function finishNewPanelSide(
  sessionId: string,
  seq: number,
  options: OpenSideOptions,
): Promise<void> {
  const start = readPanelOpenState(sessionId)
  let movedAway = false
  const unsub = useViewStore.subscribe(() => {
    if (panelMovedAway(start, readPanelOpenState(sessionId))) movedAway = true
  })
  const aborted = (): boolean =>
    panelOpenSeq.get(sessionId) !== seq ||
    movedAway ||
    panelMovedAway(start, readPanelOpenState(sessionId))
  try {
    const setup = sideWindowOf(sessionId).setup ?? (await loadSides(sessionId))
    if (aborted()) {
      if (!hasPayload(options)) return
      if (!asksHere(setup)) {
        restoreToMainDraft(sessionId, options)
        return
      }
    } else if (!asksHere(setup)) {
      if (options.passage) heldPassages.set(sessionId, options.passage)
      if (options.question) restoreToMainDraft(sessionId, { question: options.question })
      updateSideWindow(sessionId, (current) => ({ ...current, cannotAskHome: 'panel' }))
      openSideNotice(sessionId)
      return
    }
    const sideId = await openBlank(sessionId)
    // Race guard (#12451): ignore UI switch if the user moved away, yet keep any question or
    // passage in the blank side chat's draft without sending it.
    if (aborted()) {
      if (hasPayload(options)) stashInBlankSide(sessionId, sideId, options)
      return
    }
    if (showAwaySide(sideId, options)) return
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
    if (hasPayload(options)) restoreToMainDraft(sessionId, options)
    if (aborted()) return
    tell(error)
  } finally {
    unsub()
  }
}

/** Dismisses the CannotAsk notice (float or side-panel tab). */
export function closeCannotAsk(sessionId: string, focusMain = true): void {
  const wasHome = sideWindowOf(sessionId).cannotAskHome
  heldPassages.delete(sessionId)
  updateSideWindow(sessionId, (current) =>
    current.cannotAskHome === null ? current : { ...current, cannotAskHome: null },
  )
  if (wasHome === 'panel') {
    closeSideNotice(sessionId, liveFallbackExcludingKey(sessionId, { key: SIDE_NOTICE_KEY }))
  }
  if (useSidesStore.getState().active === sessionId) {
    useSidesStore.setState({ active: null })
    if (focusMain) emitAppEvent({ kind: 'focus-composer', sessionId })
  }
}

/**
 * Opens or focuses an existing side chat: if it is already open (as a float or a side-panel tab),
 * jumps to it where it lives; otherwise opens it in the user's default home.
 */
export function pickSide(sessionId: string, sideId: string, payload?: SideOpenPayload): boolean {
  const win = sideWindowOf(sessionId)
  if (win.floats.includes(sideId)) {
    return openInFloat(sessionId, sideId, payload)
  }
  if (panelSideIdsOf(sessionId).includes(sideId)) {
    return openSideInPanel(sessionId, sideId, payload)
  }
  return useSidesStore.getState().defaultHome === 'panel'
    ? openSideInPanel(sessionId, sideId, payload)
    : openInFloat(sessionId, sideId, payload)
}

/** Appends a selected passage to an existing side chat and brings it into focus. */
export function appendPassageToSide(
  sessionId: string,
  sideId: string,
  passage: AskedPassage,
): boolean {
  return pickSide(sessionId, sideId, { passage })
}

/** Moves focus to the next remaining float, or back to the main session composer if none remain. */
export function refocusAfterFloatHide(sessionId: string): void {
  const next = topFloatId(sideWindowOf(sessionId))
  if (next) {
    useSidesStore.setState({ active: next, arriving: { id: next, send: false } })
  } else {
    useSidesStore.setState({ active: null })
    emitAppEvent({ kind: 'focus-composer', sessionId })
  }
}

/** Captures asked open floats with their exact free/front/zOrder layout for verbatim Mod+J restore. */
function snapshotAwayFloats(win: SessionSides, askedIds: readonly string[]): AwayFloats | null {
  if (askedIds.length === 0) return null
  const kept = new Set(askedIds)
  const free: Record<string, SidePlace> = {}
  for (const [id, place] of Object.entries(win.free)) {
    if (kept.has(id)) free[id] = place
  }
  const front: Partial<Record<0 | 1, string>> = {}
  if (win.front[0] && kept.has(win.front[0])) front[0] = win.front[0]
  if (win.front[1] && kept.has(win.front[1])) front[1] = win.front[1]
  const zOrder = win.zOrder.filter((id) => kept.has(id))
  for (const id of askedIds) {
    if (!zOrder.includes(id)) zOrder.push(id)
  }
  return { floats: askedIds, front, free, zOrder }
}

/** Hides all open floating windows into `away` (so Mod+J can bring them back), returning focus to main. */
export function putFloatsAway(sessionId: string, focusMain = true): void {
  const win = sideWindowOf(sessionId)
  const { byId } = useSessionsStore.getState()
  const active = useSidesStore.getState().active
  const hadFocusInFloat =
    active !== null &&
    (win.floats.includes(active) ||
      win.pending.some((p) => p.token === active) ||
      active === sessionId)
  const askedIds = win.floats.filter((id) => {
    const summary = byId[id]
    return summary !== undefined && sideAsked(summary)
  })
  const savedAway = snapshotAwayFloats(win, askedIds)
  if (win.cannotAskHome === 'float') heldPassages.delete(sessionId)
  updateSideWindow(sessionId, (current) => ({
    ...current,
    floats: [],
    pending: [],
    away: savedAway,
    front: {},
    free: {},
    zOrder: [],
    cannotAskHome: current.cannotAskHome === 'float' ? null : current.cannotAskHome,
  }))
  if (hadFocusInFloat || focusMain) {
    if (hadFocusInFloat) useSidesStore.setState({ active: null })
    if (focusMain) emitAppEvent({ kind: 'focus-composer', sessionId })
  }
}

/**
 * `Mod+J` / Hide all: only manages floating windows, never touching side-panel tabs.
 * If any float is open, hides them all into `away` (keeping free positions, front choices and
 * z-order); if none are open and `away` has chats, restores them verbatim (dropping any deleted
 * or moved to the side panel); otherwise opens a new floating side chat.
 */
export function toggleAllFloats(sessionId: string): void {
  const win = sideWindowOf(sessionId)
  if (win.floats.length > 0 || win.pending.length > 0 || win.cannotAskHome === 'float') {
    putFloatsAway(sessionId, true)
    return
  }
  if (win.away && win.away.floats.length > 0) {
    const { byId } = useSessionsStore.getState()
    const { leaving } = useSidesStore.getState()
    const inPanel = new Set(panelSideIdsOf(sessionId))
    const restored = win.away.floats
      .filter(
        (id) =>
          !leaving.includes(id) &&
          !inPanel.has(id) &&
          tabWindowOf('side', id) === null &&
          Boolean(byId[id]?.side),
      )
      .slice(0, SIDE_MAX_FLOATS)
    const kept = new Set(restored)
    const free: Record<string, SidePlace> = {}
    for (const [id, place] of Object.entries(win.away.free)) {
      if (kept.has(id)) free[id] = place
    }
    const front: Partial<Record<0 | 1, string>> = {}
    if (win.away.front[0] && kept.has(win.away.front[0])) front[0] = win.away.front[0]
    if (win.away.front[1] && kept.has(win.away.front[1])) front[1] = win.away.front[1]
    const zOrder = win.away.zOrder.filter((id) => kept.has(id))
    for (const id of restored) {
      if (!zOrder.includes(id)) zOrder.push(id)
    }
    updateSideWindow(sessionId, (current) => ({
      ...current,
      floats: restored,
      away: null,
      front,
      free,
      zOrder,
    }))
    if (restored.length > 0) {
      const top = topFloatId({ ...win, floats: restored, zOrder }) ?? restored[restored.length - 1]!
      useSidesStore.setState({ active: top, arriving: { id: top, send: false } })
      return
    }
  }
  openNewSide(sessionId, { home: 'float' })
}

/**
 * Moves a side chat tab out of the side panel into a floating window.
 * Checks the 4-float limit first so the panel tab stays untouched if floats are full.
 */
export function popSideToFloat(sessionId: string, sideId: string): boolean {
  if (showAwaySide(sideId)) return true
  if (!canAddFloat(sessionId, sideId)) return notifyMaxFloats()
  return openInFloat(sessionId, sideId)
}

export function nameSide(sideId: string, title: string): void {
  const name = title.trim()
  if (name) renameSession(sideId, name).catch(tell)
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

export const sideQuoteOf = (
  sideId: string,
  rest: Pick<SideQuote, 'what' | 'other'>,
): SideQuote => ({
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
  putIntoMain(sideId, { text, side: sideQuoteOf(sideId, { what }) }, place, true)
}

export function putIntoMain(
  sideId: string,
  quote: DraftQuoteInput,
  place: SidePlaceKind,
  mayHideFloats: boolean,
): void {
  const mainId = useSessionsStore.getState().byId[sideId]?.parentId
  if (!mainId) return
  if (ownTab() && quote.side && quote.side.what !== 'whole') {
    const { name, what, other } = quote.side
    composeInSession({
      kind: 'side',
      text: quote.text,
      name,
      what,
      ...(other !== undefined && { other }),
    })
    return
  }
  if (place === 'float' && mayHideFloats) {
    putFloatsAway(mainId, false)
    quoteInto(mainId, quote, true, true)
  } else {
    quoteInto(mainId, quote, true, mayHideFloats)
  }
}
