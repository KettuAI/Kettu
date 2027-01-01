import { create } from 'zustand'
import type { IconSvgElement } from '@hugeicons/react'
import {
  BOARD_SECTION_IDS,
  normalizeBoardSectionOrder,
  type BoardSectionId,
  type BoardStatusTone,
} from '@shared/board'
import type { SessionSummary } from '@shared/agent-host'
import { githubReferenceOf } from '@shared/git'
import { sessionLinkKey, sessionLinkReferenceOf } from '@shared/session-links'
import { host } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'
import { invalidateSessionOutputs } from '@renderer/features/sidebar/use-outputs'
import { useSessionsStore } from './sessions'
import { hasSessionSidePanel, openSession, toggleBoard } from './view'

const ORDER_KEY = 'board.sectionOrder'
const OPEN_KEY = 'board.sectionOpen'

export interface BoardFocusRequest {
  sessionId: string
  section: BoardSectionId
  expandDrawer?: boolean
  /** A running task or sub-agent of that section to bring into view, a task with its details. */
  itemId?: string
  seq: number
}

export interface BoardDraggedReference {
  sessionId: string
  url: string
  label: string
  title: string
  kind: 'pull' | 'issue' | 'stack'
  icon: IconSvgElement
  markTone: BoardStatusTone
  statusLabel: string
  labelTone: BoardStatusTone
  x: number
  y: number
}

export type BoardMobileDrag = BoardDraggedReference

// Live cursor coordinates shared with the RAF sway physics loop without triggering store re-renders.
const dragPointer = { x: 0, y: 0 }
let suppressClickUntil = 0

export function setBoardDragPointer(x: number, y: number): void {
  dragPointer.x = x
  dragPointer.y = y
}

export function readBoardDragPointer(): Readonly<{ x: number; y: number }> {
  return dragPointer
}

export function clearBoardClickSuppression(): void {
  suppressClickUntil = 0
}

export function isBoardClickSuppressed(): boolean {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  return now < suppressClickUntil
}

interface BoardStore {
  /** By session id: the live items the board's button has counted as seen. */
  seen: Record<string, readonly string[]>
  /** User-ordered sequence of the four flat board sections. */
  sectionOrder: BoardSectionId[]
  /** Whether each section is expanded (persisted across sessions). */
  sectionOpen: Record<BoardSectionId, boolean>
  /** Per-session, per-section `+N` history/overflow drawer expansion state. */
  historyOpen: Record<string, Partial<Record<BoardSectionId, boolean>>>
  /** One-shot request from sidebar overflow links to reveal and focus a board section. */
  focusRequest: BoardFocusRequest | null
  /** The session whose Link issue or pull request dialog is open, or null. */
  linkDialog: string | null
  /** Active desktop HTML5 drag of a status reference (shows the external Trash drop zone). */
  desktopDrag: BoardDraggedReference | null
  /** Active mobile touch long-press drag of a status reference (shows 3-zone overlay). */
  mobileDrag: BoardMobileDrag | null
}

function defaultOpen(): Record<BoardSectionId, boolean> {
  return { git: true, agents: true, terminals: true, status: true, artifacts: true }
}

function readSectionOrder(): BoardSectionId[] {
  return normalizeBoardSectionOrder(readJson<unknown>(ORDER_KEY, BOARD_SECTION_IDS))
}

function readSectionOpen(): Record<BoardSectionId, boolean> {
  const raw = readJson<unknown>(OPEN_KEY, null)
  const base = defaultOpen()
  if (!raw || typeof raw !== 'object') return base
  const record = raw as Record<string, unknown>
  for (const id of BOARD_SECTION_IDS) {
    if (typeof record[id] === 'boolean') base[id] = record[id]
  }
  return base
}

let focusSeq = 0

export const useBoardStore = create<BoardStore>(() => ({
  seen: {},
  sectionOrder: readSectionOrder(),
  sectionOpen: readSectionOpen(),
  historyOpen: {},
  focusRequest: null,
  linkDialog: null,
  desktopDrag: null,
  mobileDrag: null,
}))

export function setBoardSectionOrder(order: readonly BoardSectionId[]): void {
  const normalized = normalizeBoardSectionOrder(order)
  writeJson(ORDER_KEY, normalized)
  useBoardStore.setState({ sectionOrder: normalized })
}

/** Moves a section; `current` is the order it was dragged in, where a theme gave its own. */
export function moveBoardSection(
  from: number,
  to: number,
  current: readonly BoardSectionId[] = useBoardStore.getState().sectionOrder,
): void {
  if (from < 0 || to < 0 || from >= current.length || to >= current.length || from === to) return
  const next = [...current]
  const [moved] = next.splice(from, 1)
  if (!moved) return
  next.splice(to, 0, moved)
  setBoardSectionOrder(next)
}

export function setBoardSectionOpen(section: BoardSectionId, open: boolean): void {
  useBoardStore.setState((s) => {
    if (s.sectionOpen[section] === open) return s
    const next = { ...s.sectionOpen, [section]: open }
    writeJson(OPEN_KEY, next)
    return { sectionOpen: next }
  })
}

export function toggleBoardSection(section: BoardSectionId): void {
  const open = useBoardStore.getState().sectionOpen[section]
  setBoardSectionOpen(section, !open)
}

export function setBoardHistoryOpen(
  sessionId: string,
  section: BoardSectionId,
  open: boolean,
): void {
  useBoardStore.setState((s) => {
    const current = s.historyOpen[sessionId]
    if (current?.[section] === open) return s
    return {
      historyOpen: {
        ...s.historyOpen,
        [sessionId]: { ...current, [section]: open },
      },
    }
  })
}

/**
 * Focuses `sessionId`, opens its Board tab, expands `section` (and optionally its `+N` drawer),
 * and signals the mounted BoardPane to scroll that section into view.
 */
export function openBoardSection(
  sessionId: string,
  projectPath: string,
  section: BoardSectionId,
  options?: { expandDrawer?: boolean },
): void {
  const isBotMain = useSessionsStore.getState().byId[sessionId]?.origin === 'bot_main'
  if (isBotMain || !hasSessionSidePanel(sessionId)) return
  openSession(sessionId, projectPath)
  toggleBoard(sessionId, true)
  if (options?.expandDrawer) {
    setBoardHistoryOpen(sessionId, section, true)
  }
  focusBoardSection(sessionId, section, options)
}

/** Expands `section` and has the session's open board bring it, or one item of it, into view. */
export function focusBoardSection(
  sessionId: string,
  section: BoardSectionId,
  options?: { expandDrawer?: boolean; itemId?: string },
): void {
  setBoardSectionOpen(section, true)
  focusSeq += 1
  useBoardStore.setState({
    focusRequest: {
      sessionId,
      section,
      expandDrawer: options?.expandDrawer,
      itemId: options?.itemId,
      seq: focusSeq,
    },
  })
}

/** Opens the dialog that links an issue or pull request to `sessionId`, or closes it with null. */
export function setLinkDialog(sessionId: string | null): void {
  useBoardStore.setState({ linkDialog: sessionId })
}

export function clearBoardFocusRequest(seq: number): void {
  useBoardStore.setState((s) => (s.focusRequest?.seq === seq ? { focusRequest: null } : s))
}

export function setBoardDesktopDrag(drag: BoardDraggedReference | null): void {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (drag) {
    suppressClickUntil = Number.POSITIVE_INFINITY
  } else if (useBoardStore.getState().desktopDrag !== null) {
    suppressClickUntil = now + 350
  }
  useBoardStore.setState({ desktopDrag: drag })
}

export function setBoardMobileDrag(drag: BoardMobileDrag | null): void {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (drag) {
    suppressClickUntil = Number.POSITIVE_INFINITY
  } else if (useBoardStore.getState().mobileDrag !== null) {
    suppressClickUntil = now + 350
  }
  useBoardStore.setState({ mobileDrag: drag })
}

export function updateBoardMobileDragPosition(x: number, y: number): void {
  useBoardStore.setState((s) => (s.mobileDrag ? { mobileDrag: { ...s.mobileDrag, x, y } } : s))
}

function referenceKey(url: string): string | null {
  const ref = githubReferenceOf(url)
  if (!ref) return null
  return `${ref.kind === 'stack' ? 'stack:' : ''}${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
}

/** `list` with its entry for one reference as `before` had it, at the place it had there. */
function putBack<T>(
  list: readonly T[] | undefined,
  before: readonly T[] | undefined,
  mine: (item: T) => boolean,
): T[] | undefined {
  const kept = (list ?? []).filter((item) => !mine(item))
  const index = before?.findIndex(mine) ?? -1
  if (index >= 0) kept.splice(Math.min(index, kept.length), 0, before![index]!)
  return kept.length > 0 ? kept : undefined
}

// The latest change asked for each reference of a session, so a refused one puts back only what
// no later change has replaced.
const referenceChanges = new Map<string, number>()
let referenceChangeSeq = 0

function beginReferenceChange(sessionId: string, key: string): () => boolean {
  const id = `${sessionId}\0${key}`
  const seq = ++referenceChangeSeq
  referenceChanges.set(id, seq)
  return () => {
    const latest = referenceChanges.get(id) === seq
    if (latest) referenceChanges.delete(id)
    return latest
  }
}

/**
 * Puts back what a refused change did to one reference, from the summary as it was before it, and
 * leaves every other reference as it is now: another window or the agent may have changed those
 * meanwhile.
 */
function restoreReference(sessionId: string, key: string, before: SessionSummary): void {
  const store = useSessionsStore.getState()
  const now = store.byId[sessionId]
  if (!now) return
  const mine = (url: string) => referenceKey(url) === key
  const prs =
    !now.prs?.some((item) => mine(item.url)) && before.prs?.some((item) => mine(item.url))
      ? putBack(now.prs, before.prs, (item) => mine(item.url))
      : now.prs
  const pr = !now.pr && before.pr && mine(before.pr.url) ? before.pr : now.pr
  store.upsert({
    ...now,
    links: putBack(now.links, before.links, (item) => mine(item.url)),
    dismissedReferences: putBack(now.dismissedReferences, before.dismissedReferences, mine),
    pr,
    prs: prs ?? (now.prs ? [] : undefined),
  })
}

/**
 * Detaches a GitHub reference from `sessionId` immediately via an optimistic summary update and
 * persists the change on the host, rolling back if the host request fails.
 */
export async function dismissSessionReference(sessionId: string, url: string): Promise<void> {
  const ref = githubReferenceOf(url)
  const canonicalUrl = ref?.url ?? url
  const key = referenceKey(canonicalUrl)
  const store = useSessionsStore.getState()
  const prev = store.byId[sessionId]
  const latest = key ? beginReferenceChange(sessionId, key) : () => false

  if (prev && key) {
    const existing = prev.dismissedReferences ?? []
    const nextDismissed = existing.some((item) => referenceKey(item) === key)
      ? existing
      : [...existing, canonicalUrl]
    const dropMainPr = prev.pr ? referenceKey(prev.pr.url) === key : false
    const nextPrs = prev.prs?.filter((item) => referenceKey(item.url) !== key)
    const nextLinks = prev.links?.filter((link) => referenceKey(link.url) !== key)
    store.upsert({
      ...prev,
      dismissedReferences: nextDismissed,
      pr: dropMainPr ? null : prev.pr,
      ...(nextPrs ? { prs: nextPrs } : {}),
      ...(nextLinks ? { links: nextLinks } : {}),
    })
    invalidateSessionOutputs(sessionId)
  }

  try {
    await host('sessions.dismissReference', { sessionId, url: canonicalUrl })
    latest()
    invalidateSessionOutputs(sessionId)
  } catch (error) {
    if (latest() && prev && key) restoreReference(sessionId, key, prev)
    invalidateSessionOutputs(sessionId)
    throw error
  }
}

/**
 * Links an issue or pull request to `sessionId`, or unlinks it, at once on its summary, and asks
 * the host to keep it, putting the summary back if the host refuses. Unlinking also hides it from
 * what the session finds by itself, as the host does.
 */
export async function setSessionReferenceLink(
  sessionId: string,
  url: string,
  linked: boolean,
): Promise<void> {
  const ref = sessionLinkReferenceOf(url)
  if (!ref) throw new Error('Not a GitHub issue or pull request')
  const key = sessionLinkKey(ref)
  const store = useSessionsStore.getState()
  const prev = store.byId[sessionId]
  const latest = beginReferenceChange(sessionId, key)
  if (prev) {
    const links = (prev.links ?? []).filter((link) => referenceKey(link.url) !== key)
    const was = links.length !== (prev.links ?? []).length
    const dismissed = (prev.dismissedReferences ?? []).filter((item) => referenceKey(item) !== key)
    if (linked) {
      // A link of the other kind for the same number is corrected, as the host does.
      const kept = was
        ? prev.links!.map((link) =>
            referenceKey(link.url) === key ? { ...link, url: ref.url } : link,
          )
        : [...links, { url: ref.url, at: Date.now(), by: 'user' as const }]
      store.upsert({ ...prev, links: kept, dismissedReferences: dismissed })
    } else if (was) {
      const prs = prev.prs?.filter((item) => referenceKey(item.url) !== key)
      store.upsert({
        ...prev,
        pr: prev.pr && referenceKey(prev.pr.url) === key ? null : prev.pr,
        links,
        dismissedReferences: [...dismissed, ref.url],
        ...(prs ? { prs } : {}),
      })
    }
    invalidateSessionOutputs(sessionId)
  }
  try {
    await host('sessions.linkReference', { sessionId, url: ref.url, linked })
    latest()
  } catch (error) {
    if (latest() && prev) restoreReference(sessionId, key, prev)
    throw error
  } finally {
    invalidateSessionOutputs(sessionId)
  }
}
