// What the user does with side chats: opening the window of a session, on a passage or not, asking
// in it, taking an answer back to the main conversation, and turning one into a session.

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
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { sideChatsOf, useSessionsStore } from '@renderer/stores/sessions'
import {
  askedAmong,
  setSideWindow,
  sideWindowOf,
  useSidesStore,
  type SideSetup,
} from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { docKey, openDoc, openSession, popDocTab } from '@renderer/stores/view'
import { liveFallbackExcludingKey } from '@renderer/features/shell/open-surfaces'

/** A passage of the main conversation, as its selection gives it. */
export type AskedPassage = DraftQuoteInput & SidePassage

/** How long a deleted side chat can be brought back. */
const UNDO_MS = 6_000
/** The most of a whole side chat that its chip carries. */
const WHOLE_CHARS = 60_000

export const sideName = (side: SessionSummary | undefined): string =>
  side?.title || i18n.t('session:side.new')

/** Whether a session of this way is asked in the window itself. */
export const asksHere = (setup: SideSetup | null): boolean =>
  setup?.way === 'cached' || setup?.way === 'uncached'

const loading = new Map<string, Promise<SideSetup | null>>()
const openSeq = new Map<string, number>()

function nextOpenSeq(sessionId: string): number {
  const seq = (openSeq.get(sessionId) ?? 0) + 1
  openSeq.set(sessionId, seq)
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
      setSideWindow(sessionId, { setup })
      return setup
    } catch (error) {
      if (errorCode(error) !== 'unknown_method') throw error
      const setup: SideSetup = { way: 'old', readOnly: false, rereads: null }
      setSideWindow(sessionId, { setup })
      return setup
    }
  }
  const promise = read().finally(() => loading.delete(sessionId))
  loading.set(sessionId, promise)
  return promise
}

/** The side chat the window comes back to: the one it showed, or else the one asked last. */
function lastShown(sessionId: string): string | null {
  const { byId } = useSessionsStore.getState()
  const { shown } = sideWindowOf(sessionId)
  const { leaving } = useSidesStore.getState()
  if (shown !== null && byId[shown]?.side && !leaving.includes(shown)) return shown
  return askedAmong(sideChatsOf(byId, sessionId), leaving)[0]?.id ?? null
}

async function openBlank(sessionId: string): Promise<string> {
  const side = await host('sessions.sideOpen', { sessionId })
  useSessionsStore.getState().upsert(side)
  return side.id
}

interface OpenOptions {
  /** A side chat of its own, even when the window shows one. */
  fresh?: boolean
  passage?: AskedPassage
  /** Asked at once. */
  question?: string
}

/**
 * Opens a session's window. A passage selected while the window is closed starts a side chat of
 * its own; while it is open, the passage goes into the side chat it shows.
 */
export function openSide(sessionId: string, options: OpenOptions = {}): void {
  const { open } = sideWindowOf(sessionId)
  const fresh = options.fresh ?? (!open && options.passage !== undefined)
  const seq = nextOpenSeq(sessionId)
  setSideWindow(sessionId, { open: true, openingFresh: fresh, error: null })
  void show(sessionId, { ...options, fresh }, seq).catch((error: unknown) => {
    if (openSeq.get(sessionId) !== seq) return
    setSideWindow(sessionId, { openingFresh: false, error: errorMessage(error) })
  })
}

async function show(sessionId: string, options: OpenOptions, seq: number): Promise<void> {
  const setup = sideWindowOf(sessionId).setup ?? (await loadSides(sessionId))
  if (openSeq.get(sessionId) !== seq) return
  const { passage, question } = options
  if (!asksHere(setup)) {
    // One asked before its session was given to this agent stays readable.
    setSideWindow(sessionId, { shown: lastShown(sessionId), openingFresh: false })
    if (passage) heldPassages.set(sessionId, passage)
    return
  }
  const side = (options.fresh ? null : lastShown(sessionId)) ?? (await openBlank(sessionId))
  if (openSeq.get(sessionId) !== seq) return
  const before = sideWindowOf(sessionId)
  const alreadyMounted = before.shown === side && !before.openingFresh
  if (passage) {
    quoteInto(side, { ...passage, sessionId }, alreadyMounted)
    const { entryId, start, end } = passage
    // Its mark is a way back to the side chat and nothing the question waits for.
    host('sessions.sideMark', { sessionId: side, passage: { entryId, start, end } }).catch(() => {})
  }
  if (question) {
    const draft = readDraft(side).trimEnd()
    writeDraft(side, draft ? `${draft}\n\n${question}` : question)
    if (alreadyMounted) emitAppEvent({ kind: 'draft-written', draft: side })
  }
  setSideWindow(sessionId, { shown: side, openingFresh: false })
  useSidesStore.setState({ arriving: { id: side, send: Boolean(question) } })
}

/** The passages of sessions whose agent cannot answer beside them, for a session of its own. */
const heldPassages = new Map<string, AskedPassage>()

export const heldPassage = (sessionId: string): AskedPassage | undefined =>
  heldPassages.get(sessionId)

/** Puts a quote after what a draft holds, in the composer too when it is on screen. */
function quoteInto(draft: string, quote: DraftQuoteInput, emit = true): void {
  hydrateDraftQuotes(draft)
  const text = readDraft(draft)
  const added = addDraftQuote(draft, text, quote)
  if (!added) return
  const before = text === '' || /\s$/.test(text) ? text : `${text} `
  writeDraft(draft, `${before}${quoteToken(added.id)} `)
  if (emit) emitAppEvent({ kind: 'draft-written', draft, focus: true })
}

/** Closes the window and gives the keyboard back to the main conversation; what runs goes on. */
export function hideSide(sessionId: string): void {
  if (!sideWindowOf(sessionId).open) return
  nextOpenSeq(sessionId)
  heldPassages.delete(sessionId)
  const { active } = useSidesStore.getState()
  setSideWindow(sessionId, { open: false, openingFresh: false, error: null })
  if (active === null) return
  useSidesStore.setState({ active: null })
  emitAppEvent({ kind: 'focus-composer', sessionId })
}

export function toggleSide(sessionId: string): void {
  if (sideWindowOf(sessionId).open) hideSide(sessionId)
  else openSide(sessionId)
}

export function newSide(sessionId: string): void {
  openSide(sessionId, { fresh: true })
}

export function pickSide(sessionId: string, sideId: string): void {
  nextOpenSeq(sessionId)
  setSideWindow(sessionId, { open: true, shown: sideId, openingFresh: false, error: null })
  useSidesStore.setState({ arriving: { id: sideId, send: false } })
  if (!useSessionsStore.getState().byId[sideId]) {
    void loadSides(sessionId).catch(() => {})
  }
}

/** Sends a suggested question directly into a specific side chat. */
export function askInSide(_sessionId: string, sideId: string, question: string): void {
  const draft = readDraft(sideId).trimEnd()
  writeDraft(sideId, draft ? `${draft}\n\n${question}` : question)
  emitAppEvent({ kind: 'draft-written', draft: sideId })
  useSidesStore.setState({ arriving: { id: sideId, send: true } })
}

/** Moves a side chat tab out of the side panel into a floating window. */
export function popSideToFloat(sessionId: string, sideId: string): void {
  const key = docKey({ kind: 'side', id: sideId })
  const projectPath = useSessionsStore.getState().byId[sessionId]?.projectPath ?? null
  popDocTab(sessionId, key, liveFallbackExcludingKey(sessionId, projectPath, key))
  pickSide(sessionId, sideId)
}

/** Opens an existing side chat or starts a new blank one as a tab in the session's side panel. */
export function openSideInPanel(sessionId: string, sideId?: string): void {
  if (sideId) {
    openDoc(sessionId, { kind: 'side', id: sideId }, { preview: false })
    useSidesStore.setState({ arriving: { id: sideId, send: false } })
    return
  }
  const seq = nextOpenSeq(sessionId)
  void (async () => {
    try {
      const setup = sideWindowOf(sessionId).setup ?? (await loadSides(sessionId))
      if (openSeq.get(sessionId) !== seq) return
      if (!asksHere(setup)) {
        openSide(sessionId, { fresh: true })
        return
      }
      const id = await openBlank(sessionId)
      if (openSeq.get(sessionId) !== seq) return
      openDoc(sessionId, { kind: 'side', id }, { preview: false })
      useSidesStore.setState({ arriving: { id, send: false } })
    } catch (error) {
      tell(error)
    }
  })()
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
    nextOpenSeq(sessionId)
    setSideWindow(sessionId, { open: false, shown: null, openingFresh: false })
    useSidesStore.setState({ active: null })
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
  nextOpenSeq(sessionId)
  setSideWindow(sessionId, { open: false, openingFresh: false })
  openSession(apart.id, apart.projectPath)
}

/** Deletes a side chat once it can no longer be brought back. */
export function deleteSide(sessionId: string, sideId: string): void {
  const { byId } = useSessionsStore.getState()
  const back = (): void =>
    useSidesStore.setState((s) => ({ leaving: s.leaving.filter((id) => id !== sideId) }))
  useSidesStore.setState((s) => ({ leaving: [...s.leaving, sideId] }))
  const [next] = askedAmong(sideChatsOf(byId, sessionId), useSidesStore.getState().leaving)
  if (next) pickSide(sessionId, next.id)
  else newSide(sessionId)
  let kept = false
  undoToast(
    { title: i18n.t('session:side.deleted', { name: sideName(byId[sideId]) }) },
    {
      label: i18n.t('common:actions.undo'),
      onClick: () => {
        kept = true
        back()
        pickSide(sessionId, sideId)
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
 * itself; when triggered from a floating window, hides it so it does not cover the composer.
 */
export function bringBack(
  sideId: string,
  text: string,
  what: 'passage' | 'answer',
  place: 'float' | 'panel' = 'float',
): void {
  putIntoMain(sideId, { text, side: side(sideId, { what }) }, place)
}

function putIntoMain(sideId: string, quote: DraftQuoteInput, place: 'float' | 'panel'): void {
  const mainId = useSessionsStore.getState().byId[sideId]?.parentId
  if (!mainId) return
  if (place === 'float') hideSide(mainId)
  quoteInto(mainId, quote)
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
  place: 'float' | 'panel' = 'float',
): Promise<void> {
  if (sideWindowOf(sessionId).digesting !== null) return
  setSideWindow(sessionId, { digesting: sideId })
  try {
    const { text } = await host('sessions.sideDigest', {
      sessionId: sideId,
      ...(i18n.language ? { language: i18n.language } : {}),
    })
    const state = useThreadsStore.getState().replicas[sideId]?.state
    const whole = state ? wholeOf(state) : ''
    putIntoMain(
      sideId,
      {
        text,
        side: side(sideId, { what: 'summary', ...(whole ? { other: whole } : {}) }),
      },
      place,
    )
  } catch (error) {
    tell(error)
  } finally {
    setSideWindow(sessionId, { digesting: null })
  }
}
