import { useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import {
  isSummaryBotWorkReadOnly,
  resolveShownBotChatSession,
  useBotsStore,
} from '@renderer/stores/bots'
import { resolveBotHomeHostId } from '@shared/bot-memory-access'
import { IDLE_CONTROL, type ActiveControl } from '@shared/control'
import type { PortConnectionState } from '@shared/port-rpc'
import {
  isAgentPasswordWaiting,
  type TerminalCommand,
  type TerminalEvent,
  type TerminalInfo,
  type TerminalOwner,
} from '@shared/terminal-host'
import { findLocalUrl } from '@shared/terminal-text'
import { emitAppEvent } from '@renderer/app/events'
import {
  errorCode,
  errorMessage,
  notifyTerminal,
  terminalHost,
  terminals,
  terminalsAt,
} from '@renderer/lib/host'
import {
  estimatePanelTerminalSize,
  type TerminalSize,
} from '@renderer/features/terminal/terminal-size'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { ownTab } from '@renderer/lib/window-role'
import {
  replyRunClosed,
  replyRunData,
  replyRunInfo,
  replyRunTerminal,
} from '@renderer/stores/reply-runs'
import { useSessionsStore } from '@renderer/stores/sessions'
import { foldSurface } from '@renderer/stores/surface-tabs'
import { awayTabs, showTabWindow, tabWindowOf, useAwayTabs } from '@renderer/stores/tab-windows'
import {
  agentOpenedTerminals,
  clearTerminalOpenRequest,
  closeAgentOpenedPanel,
  consumeTerminalOpenRequest,
  keepSidePanelOpen,
  newSessionPanel,
  openAgentTerminal,
  panelSession,
  shownLayoutSessions,
  toggleTerminal,
  useViewStore,
} from '@renderer/stores/view'

// The terminals the renderer knows, this computer's and other hosts' alike, each in the side panel
// of its session or of its project's New session. Output goes straight to the xterm.js instances
// through `sinks`, never through this store, so a flood of output re-renders nothing.

export type { TerminalOwner } from '@shared/terminal-host'

export interface TerminalState extends TerminalInfo {
  activity: boolean // printed while its tab was not shown
  stale: boolean // the terminal host restarted without it; its output stays, with Restart
  localUrl: string | null // the last local address with a port it printed
}

export type TerminalSide = 'left' | 'right'

interface TerminalsStore {
  byId: Record<string, TerminalState>
  active: Record<string, string> // panel → shown terminal, the left one while split
  order: Record<string, string[]> // panel → tab order the user dragged into
  split: Record<string, string | null> // panel → terminal shown on the right
  focusedSide: Record<string, TerminalSide> // panel → side a selected tab shows in
  // The terminal that takes the keyboard once it shows, as one the user opened, started or picked
  // does; one that shows on its own, such as on switching sessions, leaves the focus where it is.
  focusing: string | null
  connection: PortConnectionState
  errors: Record<string, string> // panel -> its last failure, until a terminal starts there
  // Who has each terminal an agent's running turn uses, as its host says: the agent, or the user
  // who took it over.
  controls: Record<string, ActiveControl>
}

export const useTerminalsStore = create<TerminalsStore>()(() => ({
  byId: {},
  active: {},
  order: {},
  split: {},
  focusedSide: {},
  focusing: null,
  connection: 'connected',
  errors: {},
  controls: {},
}))

// A terminal an agent started is the agent's while its turn runs: the user's typing is held back,
// Ctrl+C aside, until they take it over. Its host keeps who has it, for every window and device.

/** Whether the user's typing into the terminal is held back now. */
export function holdsTerminalInput(id: string): boolean {
  const state = useTerminalsStore.getState()
  if (state.controls[id]?.kind !== 'agent') return false
  return state.byId[id]?.waiting !== 'password'
}

/** The user's Take over: reveals the terminal and holds it until they hand it back or the turn ends. */
export function takeOverTerminal(id: string): void {
  revealTerminal(id)
  void terminals('terminals.takeOver', { id }).catch((error: unknown) =>
    setError(panelsOf([id]), error),
  )
}

/** The user's Hand back: the agent's turn has the terminal again. */
export function handBackTerminal(id: string): void {
  void terminals('terminals.handBack', { id }).catch((error: unknown) =>
    setError(panelsOf([id]), error),
  )
}

/** Records a failure in the side panels it happened in, or clears theirs with null. */
function setError(panels: Iterable<string>, error: unknown): void {
  const message = error === null ? null : errorMessage(error)
  useTerminalsStore.setState((s) => {
    const errors = { ...s.errors }
    let changed = false
    for (const panel of panels) {
      if ((errors[panel] ?? null) === message) continue
      if (message === null) delete errors[panel]
      else errors[panel] = message
      changed = true
    }
    return changed ? { errors } : s
  })
}

/** The panel a terminal shows in, as its store last heard, for its failures. */
function panelsOf(ids: Iterable<string>): string[] {
  const { byId } = useTerminalsStore.getState()
  const panels = new Set<string>()
  for (const id of ids) {
    const t = byId[id]
    if (t) panels.add(terminalPanel(t))
  }
  return [...panels]
}

type Sink = (data: string) => void
const sinks = new Map<string, Sink>()
/** Starts a drawn terminal's screen over from a replay of its recent output. */
const replays = new Map<string, Sink>()

interface SignInWatch {
  agentId: string
  hostId: string | null
  sawBusy: boolean
  /** The dialog's shell stays after its command, so another try in it is followed too. */
  keep: boolean
  /** Its last command was reported, so closing the terminal has nothing to add. */
  reported: boolean
}

/** Terminals started to sign in an agent; when their command returns, the session retries. */
const signIns = new Map<string, SignInWatch>()

function signInReturned(id: string, watch: SignInWatch): void {
  if (watch.keep) {
    watch.sawBusy = false
    watch.reported = true
  } else signIns.delete(id)
  emitAppEvent({ kind: 'sign-in-finished', agentId: watch.agentId, hostId: watch.hostId })
}

/** The terminal is gone: a sign-in cut short may still have changed the account. */
function signInGone(id: string): void {
  const watch = signIns.get(id)
  if (!watch) return
  signIns.delete(id)
  if (watch.reported) return
  emitAppEvent({ kind: 'sign-in-finished', agentId: watch.agentId, hostId: watch.hostId })
}

/** The end of each terminal's last output, so an address split across two chunks is found. */
const urlTails = new Map<string, string>()
const URL_TAIL = 200

export function setSink(id: string, sink: Sink | null, replay: Sink | null = null): void {
  if (sink) sinks.set(id, sink)
  else sinks.delete(id)
  if (replay) replays.set(id, replay)
  else replays.delete(id)
}

/** The terminals in tab order: those the order names first, then the rest by creation. */
export function orderTerminals<T extends { id: string; createdAt: number }>(
  list: readonly T[],
  order: readonly string[] = [],
): T[] {
  const rank = new Map(order.map((id, index) => [id, index]))
  return [...list].sort((a, b) => {
    const ra = rank.get(a.id)
    const rb = rank.get(b.id)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.createdAt - b.createdAt
  })
}

/**
 * The side panel a terminal shows in: its session's, or its project's New session's. A home folder
 * sign-in shows in none, only in the sign-in dialog, so its key names no project.
 */
export function terminalPanel(
  t: Pick<TerminalInfo, 'projectPath' | 'sessionId' | 'signIn'>,
): string {
  if (t.signIn) return newSessionPanel('\0sign-in')
  return t.sessionId ?? newSessionPanel(t.projectPath)
}

export function terminalsOf(
  byId: Record<string, TerminalState>,
  panel: string,
  order?: readonly string[],
): TerminalState[] {
  return orderTerminals(
    Object.values(byId).filter((t) => terminalPanel(t) === panel),
    order,
  )
}

/**
 * Whether the terminal can show here by itself: not in a window of its own, and not in such a
 * window, which shows its own terminals and no other of their panel.
 */
function isDocked(id: string): boolean {
  return ownTab() === null && tabWindowOf('terminal', id) === null
}

/** The panel's terminals that show in this window, in tab order. */
export function dockedTerminals(panel: string): TerminalState[] {
  const { byId, order } = useTerminalsStore.getState()
  return terminalsOf(byId, panel, order[panel]).filter((t) => isDocked(t.id))
}

/** `dockedTerminals` as a hook; in a terminal's own window, that one and what it is split with. */
export function useDockedTerminals(panel: string): TerminalState[] {
  const away = useAwayTabs('terminal')
  return useTerminalsStore(
    useShallow((s) =>
      terminalsOf(s.byId, panel, s.order[panel]).filter((t) =>
        ownTab() ? t.id === s.active[panel] || t.id === s.split[panel] : !away.has(t.id),
      ),
    ),
  )
}

/** Adds or updates a terminal as its host describes it. */
function upsert(info: TerminalInfo, announceArrival = true): void {
  // A host before terminals had sessions, owners, control or password prompts sends none of them.
  info = {
    ...info,
    sessionId: info.sessionId ?? null,
    owner: info.owner ?? null,
    agentAllowed: info.agentAllowed ?? false,
    control: info.control ?? IDLE_CONTROL,
    waiting: info.waiting ?? null,
  }
  const panel = terminalPanel(info)
  const before = useTerminalsStore.getState().byId[info.id]
  const known = before !== undefined
  if (info.owner?.fromReply) replyRunTerminal(info.id)
  useTerminalsStore.setState((s) => {
    const previous = s.byId[info.id]
    return {
      byId: {
        ...s.byId,
        [info.id]: {
          ...info,
          activity: previous?.activity ?? false,
          stale: false,
          // A host from before tab names sends none, so the name given in this window stays.
          name: info.name !== undefined ? info.name : (previous?.name ?? null),
          namedBy: info.namedBy !== undefined ? info.namedBy : (previous?.namedBy ?? null),
          localUrl: info.localUrl !== undefined ? info.localUrl : (previous?.localUrl ?? null),
        },
      },
      active: s.active[panel] || !isDocked(info.id) ? s.active : { ...s.active, [panel]: info.id },
      controls: withControl(s.controls, info.id, info.control),
    }
  })
  if (!known && showOnArrival.delete(panel)) showTerminal(panel, info.id)
  else if (!known && info.owner && (announceArrival || info.control.kind !== 'idle')) {
    agentTerminalArrived(panel, info.id, info.owner)
  }
  if (isAgentPasswordWaiting(info) && (!before || !isAgentPasswordWaiting(before))) {
    passwordAsked(panel, info)
  }
  // Its shell asks something before the command can go in, which only the user can answer.
  if (info.owner && info.commandHeld && before && !before.commandHeld) {
    agentTerminalArrived(panel, info.id, info.owner)
  }
  replyRunInfo(
    info.id,
    info.busy,
    info.exitCode,
    info.commandHeld === true,
    info.commandCompleted === true,
  )
  const signIn = signIns.get(info.id)
  if (signIn) {
    if (info.busy) {
      signIn.sawBusy = true
      signIn.reported = false
    } else if (signIn.sawBusy || (info.exitCode !== null && !signIn.reported)) {
      signInReturned(info.id, signIn)
    }
  }
}

function withControl(
  controls: Record<string, ActiveControl>,
  id: string,
  control: TerminalInfo['control'],
): Record<string, ActiveControl> {
  if (control.kind === 'idle') {
    if (!(id in controls)) return controls
    const next = { ...controls }
    delete next[id]
    return next
  }
  return controls[id] === control ? controls : { ...controls, [id]: control }
}

/**
 * Whether `sessionId` is currently visible on screen, either in a visible session layout pane or
 * as the active chat of the front Bot workbench.
 */
function isSessionShownOnScreen(sessionId: string): boolean {
  const view = useViewStore.getState()
  if (view.settings.open) return false
  if (shownLayoutSessions(view).includes(sessionId)) return true
  if (view.main.kind !== 'bot') return false
  const { botId } = view.main
  if (view.botManage?.botId === botId) return false
  const botsState = useBotsStore.getState()
  const bot = botsState.byId[botId]
  if (bot) return resolveShownBotChatSession(bot, botsState.chatShown) === sessionId
  const page = view.botPagePanel
  return page !== null && page.botId === botId && panelSession(page.panel) === sessionId
}

/**
 * An agent's new terminal: in a session on screen the pane opens on its tab, without taking the
 * keyboard; elsewhere it only joins the tabs.
 */
function agentTerminalArrived(panel: string, id: string, owner: TerminalOwner): void {
  if (!isSessionShownOnScreen(owner.sessionId) || calledAway(id)) return
  useTerminalsStore.setState((s) =>
    s.split[panel] === id ? s : { active: { ...s.active, [panel]: id } },
  )
  if (!owner.fromReply) return openAgentTerminal(panel)
  // A code block of a reply is the user's to run.
  keepSidePanelOpen(panel)
  toggleTerminal(panel, true, { explicit: false })
}

/**
 * Whether the terminal that needs the user is in a window of its own. It comes forward while the
 * user is here, and never over another app.
 */
function calledAway(id: string): boolean {
  if (tabWindowOf('terminal', id) === null) return false
  if (document.hasFocus()) showTabWindow('terminal', id)
  return true
}

/**
 * A terminal of a session on screen asks for a password an agent waits on: the pane opens on it
 * and the keyboard goes to it, for the user to type it there.
 */
function passwordAsked(panel: string, info: TerminalInfo): void {
  const sessionId = info.owner?.sessionId ?? info.sessionId
  if (!sessionId || !isSessionShownOnScreen(sessionId) || calledAway(info.id)) return
  openAgentTerminal(panel)
  showTerminal(panel, info.id)
}

/** A terminal as an `@` mention names it: its id and the name its tab shows. */
export interface MentionTerminal {
  id: string
  name: string
}

/** The terminals of a panel that a message to its session can reference. */
export function mentionTerminalsOf(
  byId: Record<string, TerminalState>,
  panel: string | null,
): MentionTerminal[] {
  if (!panel) return []
  return terminalsOf(byId, panel).map((t) => ({ id: t.id, name: t.name ?? (t.title || t.shell) }))
}

/** `mentionTerminalsOf` as a hook, which changes only when a terminal comes, goes or is renamed. */
export function useMentionTerminals(panel: string | null): MentionTerminal[] {
  const key = useTerminalsStore((s) => JSON.stringify(mentionTerminalsOf(s.byId, panel)))
  return useMemo(() => JSON.parse(key) as MentionTerminal[], [key])
}

/** Opens a terminal's pane on it and gives it the keyboard, such as from a code block's run. */
export function revealTerminal(id: string): void {
  const t = useTerminalsStore.getState().byId[id]
  if (!t || showTabWindow('terminal', id)) return
  const panel = terminalPanel(t)
  if (!ownTab()) {
    keepSidePanelOpen(panel)
    toggleTerminal(panel, true, { explicit: false })
  }
  showTerminal(panel, id)
}

/**
 * Panels whose New terminal is waiting on the host. The host announces the terminal before it
 * answers, so it is shown as it arrives rather than a moment after its tab.
 */
const showOnArrival = new Set<string>()

/** A create still waiting on the host. Closing then would hide the tab it is about to show. */
const createsInFlight = new Map<string, number>()

function beginCreate(panel: string): void {
  createsInFlight.set(panel, (createsInFlight.get(panel) ?? 0) + 1)
}

function endCreate(panel: string): void {
  const left = (createsInFlight.get(panel) ?? 1) - 1
  if (left > 0) createsInFlight.set(panel, left)
  else createsInFlight.delete(panel)
}

export function isTerminalCreating(panel: string): boolean {
  return (createsInFlight.get(panel) ?? 0) > 0
}

function createInFlight(panel: string): boolean {
  return isTerminalCreating(panel)
}

export interface TerminalOpenState {
  panel: string
  open: boolean
}

/**
 * Whether this open of the pane was the user's, which moves the keyboard to it; an agent's terminal
 * that opened it never does. Consumes any explicit open request bound to
 * `now.panel` (so switching off a retained split side panel preserves the user's open intent),
 * keeps `opening` set for a second run of the same open, and clears when the panel changes
 * passively or the pane closes so a restored or switched session is not taken for one just opened.
 */
export function trackTerminalOpen(
  before: TerminalOpenState,
  now: TerminalOpenState,
  opening: boolean,
): { opening: boolean; explicitOpen: boolean } {
  if (!now.open) return { opening: false, explicitOpen: false }
  const requested = consumeTerminalOpenRequest(now.panel)
  const nextOpening =
    requested ||
    (before.panel === now.panel && !agentOpenedTerminals(now.panel) && (opening || !before.open))
  return { opening: nextOpening, explicitOpen: nextOpening }
}

/**
 * A project's terminal list has come back for a panel in it. An explicit open with no tabs starts
 * one. A pane that was already open gives way to the row's other tabs when the panel has none. A failed or stale list, or a
 * create still in flight, changes nothing.
 */
export function finishTerminalLoad(
  projectPath: string,
  panel: string,
  options: { explicitOpen: boolean; stale: boolean; loaded: boolean },
): void {
  if (!options.loaded || options.stale || createInFlight(panel)) return
  if (dockedTerminals(panel).length > 0) {
    if (options.explicitOpen) {
      useTerminalsStore.setState((s) => ({
        focusing:
          (s.focusedSide[panel] === 'right' ? s.split[panel] : s.active[panel]) ?? s.focusing,
      }))
    }
    return
  }
  if (options.explicitOpen) {
    const sid = panelSession(panel)
    if (sid && isSummaryBotWorkReadOnly(useSessionsStore.getState().byId[sid])) return
    void createTerminal(projectPath, panel)
    return
  }
  foldSurface(panel, 'terminal')
}

/** Drops a terminal from the renderer, such as a stale tab the user restarts or closes. */
export function forgetTerminal(id: string): void {
  replyRunClosed(id)
  sinks.delete(id)
  replays.delete(id)
  signInGone(id)
  urlTails.delete(id)
  const known = useTerminalsStore.getState().byId[id]
  const removedFrom = known ? terminalPanel(known) : null
  useTerminalsStore.setState((s) => {
    const gone = s.byId[id]
    if (!gone) return s
    const panel = terminalPanel(gone)
    const byId = { ...s.byId }
    delete byId[id]
    const controls = withControl(s.controls, id, IDLE_CONTROL)
    const order = { ...s.order }
    const kept = order[panel]?.filter((other) => other !== id)
    if (kept?.length) order[panel] = kept
    else delete order[panel]
    const active = { ...s.active }
    const right = s.split[panel] ?? null
    // Either side going ends the split; the one that stays shows alone.
    if (right === id || (right && active[panel] === id)) {
      if (right !== id) active[panel] = right
      return { byId, active, order, controls, ...unsplit(s, panel) }
    }
    if (active[panel] === id) {
      const next = terminalsOf(byId, panel, order[panel]).findLast((t) => isDocked(t.id))
      if (next) active[panel] = next.id
      else delete active[panel]
    }
    return { byId, active, order, controls }
  })
  if (!removedFrom || createInFlight(removedFrom)) return
  const left = dockedTerminals(removedFrom)
  const agents = left.some((t) => t.owner && !t.owner.fromReply)
  if (!agents && closeAgentOpenedPanel(removedFrom)) return
  if (left.length === 0) foldSurface(removedFrom, 'terminal')
}

/** Panels here go on with the terminals they have left once others are in windows of their own. */
export function leaveAwayTerminals(): void {
  const away = new Set(awayTabs('terminal'))
  if (away.size === 0) return
  const { active, split } = useTerminalsStore.getState()
  for (const panel of new Set([...Object.keys(active), ...Object.keys(split)])) {
    const shown = [active[panel], split[panel]].filter((id) => !!id)
    if (!shown.some((id) => away.has(id!))) continue
    const left = shown.find((id) => !away.has(id!)) ?? dockedTerminals(panel).at(-1)?.id
    useTerminalsStore.setState((s) => {
      const active = { ...s.active }
      if (left) active[panel] = left
      else delete active[panel]
      return { active, ...unsplit(s, panel) }
    })
  }
}

function unsplit(s: TerminalsStore, panel: string): Pick<TerminalsStore, 'split' | 'focusedSide'> {
  const split = { ...s.split }
  const focusedSide = { ...s.focusedSide }
  delete split[panel]
  delete focusedSide[panel]
  return { split, focusedSide }
}

export { findLocalUrl }

/**
 * Fallback URL scan for older remote hosts that do not report `localUrl` in `TerminalInfo`.
 * Local terminals scan in the terminal host off the renderer main thread.
 */
function scanForLocalUrl(id: string, data: string): void {
  if (terminalHost(id) === null) return
  const tail = urlTails.get(id) ?? ''
  urlTails.set(id, data.length >= URL_TAIL ? data.slice(-URL_TAIL) : (tail + data).slice(-URL_TAIL))
  const seam = tail.slice(-2) + data.slice(0, 2)
  if (!data.includes('://') && !tail.includes('://') && !seam.includes('://')) return
  const url = findLocalUrl(tail + data)
  if (!url) return
  useTerminalsStore.setState((s) => {
    const t = s.byId[id]
    if (!t || t.localUrl === url) return s
    return { byId: { ...s.byId, [id]: { ...t, localUrl: url } } }
  })
}

/** A terminal event, from this computer's terminal host or, its folders named, another host's. */
export function takeTerminalEvent(event: TerminalEvent): void {
  switch (event.type) {
    case 'terminal.data': {
      scanForLocalUrl(event.id, event.data)
      replyRunData(event.id, event.data)
      const sink = sinks.get(event.id)
      if (sink) {
        sink(event.data)
        return
      }
      // Nobody draws it: acknowledge at once so the process keeps running, and mark the tab.
      notifyTerminal('terminals.ack', { id: event.id, chars: event.data.length })
      const t = useTerminalsStore.getState().byId[event.id]
      if (t && !t.activity && tabWindowOf('terminal', event.id) === null) {
        useTerminalsStore.setState((s) => ({
          byId: { ...s.byId, [event.id]: { ...t, activity: true } },
        }))
      }
      return
    }
    case 'terminal.info':
      upsert(event.info)
      return
    // Another host's, after this computer fell behind on it and missed output.
    case 'terminal.replay':
      urlTails.delete(event.id)
      scanForLocalUrl(event.id, event.replay)
      replays.get(event.id)?.(event.replay)
      return
    case 'terminal.removed':
      forgetTerminal(event.id)
  }
}

export function initTerminals(): void {
  const api = window.kettu.terminals
  api.onEvent(takeTerminalEvent)
  api.onConnection((connection) => {
    const was = useTerminalsStore.getState().connection
    useTerminalsStore.setState({ connection })
    // This computer's terminal host gave up or window IPC was revoked; other hosts' terminals go on.
    if (connection === 'failed' || connection === 'revoked') {
      markStale((id) => terminalHost(id) === null)
    }
    if (connection === 'connected' && was !== 'resuming' && (!isWeb || was !== 'connected')) {
      void reconcileTerminals()
    }
  })
}

/**
 * Lists a project's terminals, for example after a reload of the window. False when the list
 * fails, which the side panel that asked, if any, shows. When `onlyIfRunning` is set, skips
 * querying this computer's terminal host if it has not started yet so opening non-terminal panels
 * never spawns `terminal-host`.
 */
export async function loadTerminals(
  projectPath: string,
  panel?: string,
  options?: { onlyIfRunning?: boolean },
): Promise<boolean> {
  if (
    options?.onlyIfRunning &&
    hostOfPath(projectPath) === null &&
    typeof window.kettu?.terminals?.running === 'function' &&
    !(await window.kettu.terminals.running())
  ) {
    return true
  }
  try {
    const list = await terminals('terminals.list', { projectPath })
    if (!Array.isArray(list)) return false
    for (const info of list) upsert(info)
    return true
  } catch (error) {
    if (panel !== undefined) setError([panel], error)
    return false
  }
}

/**
 * Lists all live terminals on `hostId` (local when null, or a remote host). For remote hosts this
 * also opens the paired device's terminal port on the host so subsequent `terminal.info` broadcasts
 * (such as Bot `terminal_run` or sudo password prompts) stream to this client in real time.
 */
export async function syncHostTerminals(
  hostId: string | null,
  options?: { onlyIfRunning?: boolean; panel?: string },
): Promise<boolean> {
  if (
    options?.onlyIfRunning &&
    hostId === null &&
    typeof window.kettu?.terminals?.running === 'function' &&
    !(await window.kettu.terminals.running())
  ) {
    return true
  }
  try {
    const list = await terminalsAt(hostId, 'terminals.list', {})
    if (!Array.isArray(list)) return false
    for (const info of list) upsert(info)
    return true
  } catch (error) {
    if (options?.panel !== undefined) setError([options.panel], error)
    return false
  }
}

export interface CreateTerminalOptions extends Partial<TerminalCommand> {
  signInAgent?: string
  /** Where the shell starts, a folder of the project relative to it. */
  folder?: string
}

type Size = TerminalSize

/**
 * Starts a terminal in a project's folder for a session's panel, or New session's, and shows it,
 * in the focused side while the panel is split.
 */
export async function createTerminal(
  projectPath: string,
  panel: string,
  size?: Size,
  options?: CreateTerminalOptions,
): Promise<TerminalInfo | null> {
  showOnArrival.add(panel)
  const info = await startTerminal(projectPath, panel, size, options)
  showOnArrival.delete(panel)
  if (info) showTerminal(panel, info.id)
  return info
}

async function startTerminal(
  projectPath: string,
  panel: string,
  size?: Size,
  options?: CreateTerminalOptions & { split?: boolean },
): Promise<TerminalInfo | null> {
  clearTerminalOpenRequest(panel)
  keepSidePanelOpen(panel)
  beginCreate(panel)
  setError([panel], null)
  const sessionId = panelSession(panel)
  try {
    const initialSize = size ?? (await estimatePanelTerminalSize(panel, { split: options?.split }))
    const info = await terminals('terminals.create', {
      projectPath,
      ...(options?.folder ? { folder: options.folder } : {}),
      ...(sessionId ? { sessionId } : {}),
      cols: initialSize.cols,
      rows: initialSize.rows,
      ...(options?.text !== undefined
        ? { command: { text: options.text, run: options.run ?? false } }
        : {}),
    })
    if (options?.signInAgent) {
      signIns.set(info.id, {
        agentId: options.signInAgent,
        hostId: hostOfPath(projectPath),
        sawBusy: false,
        keep: false,
        reported: false,
      })
    }
    upsert(info)
    return info
  } catch (error) {
    setError([panel], error)
    return null
  } finally {
    endCreate(panel)
  }
}

/** About what the dialog fits, so a long command is not wrapped twice. */
const SIGN_IN_SIZE = { cols: 80, rows: 15 }

/**
 * Runs an agent's sign-in command in the home folder of the host it is on, for the sign-in dialog.
 * Throws when that host cannot open the terminal.
 */
export async function createSignInTerminal(
  hostId: string | null,
  agentId: string,
  command: string,
): Promise<TerminalInfo> {
  const info = await terminalsAt(hostId, 'terminals.signIn', { command, ...SIGN_IN_SIZE })
  signIns.set(info.id, { agentId, hostId, sawBusy: false, keep: true, reported: false })
  upsert(info, false)
  useTerminalsStore.setState({ focusing: info.id })
  return info
}

/** Gives the terminals New session started in a project to the session it created. */
export async function assignTerminals(projectPath: string, sessionId: string): Promise<void> {
  const from = newSessionPanel(projectPath)
  useTerminalsStore.setState((s) => {
    const moving = terminalsOf(s.byId, from)
    if (moving.length === 0) return s
    const byId = { ...s.byId }
    for (const t of moving) byId[t.id] = { ...t, sessionId }
    const move = <T>(record: Record<string, T>): Record<string, T> => {
      const { [from]: moved, ...rest } = record
      return moved === undefined ? rest : { ...rest, [sessionId]: moved }
    }
    return {
      byId,
      active: move(s.active),
      order: move(s.order),
      split: move(s.split),
      focusedSide: move(s.focusedSide),
    }
  })
  try {
    await terminals('terminals.assign', { projectPath, sessionId })
  } catch (error) {
    setError([sessionId], error)
  }
}

/** Whether the terminal belongs to a session the user can only look at. */
export function isTerminalReadOnly(id: string): boolean {
  const terminal = useTerminalsStore.getState().byId[id]
  const sessionId = terminal?.sessionId ?? terminal?.owner?.sessionId
  if (!sessionId) return false
  return isSummaryBotWorkReadOnly(useSessionsStore.getState().byId[sessionId])
}

/** Whether closing `t` would stop a command that is still running or not yet confirmed idle. */
export function isRunningTerminal(
  t: Pick<TerminalState, 'busy' | 'commandPending' | 'exitCode' | 'stale'>,
): boolean {
  return !t.stale && (t.busy || t.commandPending === true) && t.exitCode === null
}

/** The terminals of these sessions with a command running, as their store last heard. */
export function busyTerminalsOf(sessionIds: readonly string[]): TerminalState[] {
  const sessions = new Set(sessionIds)
  return Object.values(useTerminalsStore.getState().byId).filter((t) => {
    const sid = t.sessionId ?? t.owner?.sessionId ?? null
    return sid !== null && sessions.has(sid) && isRunningTerminal(t)
  })
}

/**
 * Shows a terminal the user picked or started, which takes the keyboard. While split, a tab already
 * on one side focuses that side, and any other takes the place of the focused side's.
 */
export function showTerminal(panel: string, id: string): void {
  useTerminalsStore.setState((s) => {
    const t = s.byId[id]
    const byId = t?.activity ? { ...s.byId, [id]: { ...t, activity: false } } : s.byId
    const right = s.split[panel]
    if (!right) return { active: { ...s.active, [panel]: id }, byId, focusing: id }
    const side: TerminalSide =
      id === right ? 'right' : id === s.active[panel] ? 'left' : (s.focusedSide[panel] ?? 'left')
    return {
      byId,
      focusing: id,
      focusedSide: { ...s.focusedSide, [panel]: side },
      ...(side === 'right'
        ? { split: { ...s.split, [panel]: id } }
        : { active: { ...s.active, [panel]: id } }),
    }
  })
}

/** Shows two terminals of the panel side by side, as the window they shared did. */
export function showTerminalPair(panel: string, left: string, right: string): void {
  useTerminalsStore.setState((s) => {
    if (!s.byId[left] || !s.byId[right]) return s
    return {
      active: { ...s.active, [panel]: left },
      split: { ...s.split, [panel]: right },
      focusedSide: { ...s.focusedSide, [panel]: 'left' },
      focusing: left,
    }
  })
}

/**
 * The Split button: unsplit, it starts a terminal and shows it on the right, focused; split, it
 * leaves the left one shown and the right one a tab.
 */
export async function toggleSplit(projectPath: string, panel: string): Promise<void> {
  if (useTerminalsStore.getState().split[panel]) {
    useTerminalsStore.setState((s) => unsplit(s, panel))
    return
  }
  const hasExisting = Boolean(useTerminalsStore.getState().active[panel])
  const info = await startTerminal(projectPath, panel, undefined, { split: hasExisting })
  if (!info) return
  useTerminalsStore.setState((s) => {
    const left = s.active[panel]
    if (!s.byId[info.id] || s.split[panel]) return s
    // Nothing was shown to split from: the new terminal shows alone.
    if (!left || left === info.id || !s.byId[left]) {
      return { active: { ...s.active, [panel]: info.id }, focusing: info.id }
    }
    return {
      split: { ...s.split, [panel]: info.id },
      focusedSide: { ...s.focusedSide, [panel]: 'right' },
      focusing: info.id,
    }
  })
}

/** Where a selected tab shows while split: a click into a side's terminal focuses that side. */
export function focusTerminalSide(panel: string, side: TerminalSide): void {
  useTerminalsStore.setState((s) => {
    if (!s.split[panel] || (s.focusedSide[panel] ?? 'left') === side) return s
    return { focusedSide: { ...s.focusedSide, [panel]: side } }
  })
}

/** Ctrl+C to the terminal's foreground process, as the user would type it. */
export async function interruptTerminal(id: string): Promise<void> {
  try {
    await terminals('terminals.input', { id, data: '\x03' })
  } catch (error) {
    setError(panelsOf([id]), error)
  }
}

/**
 * Names a tab on its host, which every window and device then shows; a blank name returns it to
 * its title. The name shows at once, and goes back if the host refuses it.
 */
export async function renameTerminal(id: string, name: string): Promise<void> {
  const next = name.trim() || null
  const before = useTerminalsStore.getState().byId[id]
  if (!before || before.name === next) return
  const set = (value: string | null, namedBy: TerminalState['namedBy']) =>
    useTerminalsStore.setState((s) => {
      const t = s.byId[id]
      return t ? { byId: { ...s.byId, [id]: { ...t, name: value, namedBy } } } : s
    })
  set(next, next ? 'user' : null)
  try {
    upsert(await terminals('terminals.rename', { id, name: next ?? '' }), false)
  } catch (error) {
    // A host from before tab names keeps none: the name stays in this window, as it did then.
    if (errorCode(error) === 'unknown_method') return
    set(before.name, before.namedBy)
    setError(panelsOf([id]), error)
  }
}

/** Moves a tab to a place in its panel's row, which the order keeps from then on. */
export function moveTerminal(panel: string, id: string, toIndex: number): void {
  useTerminalsStore.setState((s) => {
    const ids = terminalsOf(s.byId, panel, s.order[panel]).map((t) => t.id)
    const from = ids.indexOf(id)
    const to = Math.min(Math.max(toIndex, 0), ids.length - 1)
    if (from === -1 || from === to) return s
    ids.splice(to, 0, ...ids.splice(from, 1))
    return { order: { ...s.order, [panel]: ids } }
  })
}

/** Replaces stored terminal tab order for one or more panels (e.g. when docking to the bottom). */
export function setTerminalOrders(orders: Record<string, readonly string[]>): void {
  const entries = Object.entries(orders)
  if (entries.length === 0) return
  useTerminalsStore.setState((s) => {
    let nextOrder: Record<string, string[]> | null = null
    for (const [panel, rawIds] of entries) {
      const ids = [...new Set(rawIds)]
      const before = s.order[panel] ?? []
      if (ids.length === before.length && ids.every((id, index) => id === before[index])) {
        continue
      }
      nextOrder ??= { ...s.order }
      if (ids.length > 0) nextOrder[panel] = ids
      else delete nextOrder[panel]
    }
    return nextOrder ? { order: nextOrder } : s
  })
}

export async function killTerminal(id: string): Promise<void> {
  try {
    await terminals('terminals.kill', { id })
  } catch (error) {
    setError(panelsOf([id]), error)
  }
}

/**
 * Closes every terminal belonging to `panel` (or the given snapshot of `ids`): drops stale tabs
 * locally and kills live ones on their host via `terminals.kill`, so both local and remote hosts
 * (including older ones) work without a new RPC method.
 */
export async function closeAllTerminals(
  panel: string,
  ids?: readonly string[],
): Promise<{ closed: number; errors: unknown[] }> {
  const { byId } = useTerminalsStore.getState()
  const targets =
    ids !== undefined
      ? ids.flatMap((id) => {
          const terminal = byId[id]
          return terminal && terminalPanel(terminal) === panel ? [terminal] : []
        })
      : terminalsOf(byId, panel)
  if (targets.length === 0) return { closed: 0, errors: [] }

  let closed = 0
  const live: TerminalState[] = []
  for (const terminal of targets) {
    if (terminal.stale) {
      forgetTerminal(terminal.id)
      closed += 1
    } else {
      live.push(terminal)
    }
  }

  const results = await Promise.allSettled(
    live.map((terminal) => terminals('terminals.kill', { id: terminal.id })),
  )
  const errors: unknown[] = []
  results.forEach((result, index) => {
    const terminal = live[index]!
    if (result.status === 'fulfilled') {
      closed += 1
    } else if (errorCode(result.reason) === 'not_found') {
      // Already gone on the host; drop any lingering local tab silently.
      forgetTerminal(terminal.id)
      closed += 1
    } else {
      errors.push(result.reason)
    }
  })
  if (errors.length > 0) setError([panel], errors[0])
  return { closed, errors }
}

export async function restartTerminal(id: string): Promise<void> {
  setError(panelsOf([id]), null)
  try {
    const info = await terminals('terminals.restart', { id })
    // A new shell the user started: no agent's, with none of the old one's output.
    urlTails.delete(id)
    useTerminalsStore.setState((s) => {
      const t = s.byId[id]
      return t ? { byId: { ...s.byId, [id]: { ...t, localUrl: null } } } : s
    })
    upsert(info)
  } catch (error) {
    setError(panelsOf([id]), error)
  }
}

function markStale(test: (id: string) => boolean): void {
  const ended: string[] = []
  useTerminalsStore.setState((s) => {
    let byId = s.byId
    let controls = s.controls
    for (const [id, t] of Object.entries(s.byId)) {
      if (t.stale || !test(id)) continue
      byId = {
        ...byId,
        [id]: {
          ...t,
          stale: true,
          busy: false,
          commandPending: undefined,
          waiting: null,
          waitingSource: null,
          control: IDLE_CONTROL,
        },
      }
      controls = withControl(controls, id, IDLE_CONTROL)
      ended.push(id)
    }
    return byId === s.byId ? s : { byId, controls }
  })
  for (const id of ended) {
    replyRunClosed(id)
    signInGone(id)
  }
}

/** Another host's terminal host stopped or restarted: these terminals ended with it. */
export function endTerminals(ids: readonly string[]): void {
  const ended = new Set(ids)
  markStale((id) => ended.has(id))
}

function isHostShownInBot(hostId: string): boolean {
  const view = useViewStore.getState()
  if (view.main.kind !== 'bot') return false
  return (
    resolveBotHomeHostId({ botId: view.main.botId, homes: useBotsStore.getState().homes }) ===
    hostId
  )
}

/**
 * A new connection to another host opened, or the host allows the terminal again: its terminals
 * still running there attach again, those drawn here starting their screens over from the replay,
 * and the ones it no longer has end.
 */
export async function reattachTerminals(
  hostId: string,
  options?: { allowSync?: boolean },
): Promise<void> {
  const known = Object.values(useTerminalsStore.getState().byId).filter(
    (t) => !t.stale && terminalHost(t.id) === hostId,
  )
  if (known.length === 0) {
    if (options?.allowSync !== false && isHostShownInBot(hostId)) {
      await syncHostTerminals(hostId)
    }
    return
  }
  try {
    const list = await terminalsAt(hostId, 'terminals.list', {})
    const alive = new Set(list.map((t) => t.id))
    // Only those known before the request: the list may predate a terminal started meanwhile.
    const asked = new Set(known.map((t) => t.id))
    markStale((id) => asked.has(id) && !alive.has(id))
    for (const info of list) upsert(info)
    await Promise.all(
      known.map(async ({ id }) => {
        const before = useTerminalsStore.getState().byId[id]
        const replay = replays.get(id)
        if (!alive.has(id) || !before || before.stale || !replay) return
        const { replay: data } = await terminals('terminals.attach', { id })
        const current = useTerminalsStore.getState().byId[id]
        if (!current || current.stale || replays.get(id) !== replay) return
        replay(data)
      }),
    )
  } catch (error) {
    setError(panelsOf(known.map((t) => t.id)), error)
  }
}

/** After connecting to the terminal host, marks the terminals it no longer has as stale. */
async function reconcileTerminals(): Promise<void> {
  // Only those known before the request: the list may predate a terminal started meanwhile.
  const asked = new Set(
    Object.values(useTerminalsStore.getState().byId)
      .filter((t) => !t.stale && terminalHost(t.id) === null)
      .map((t) => t.id),
  )
  try {
    const list = await terminals('terminals.list', {})
    const alive = new Set(list.map((t) => t.id))
    markStale((id) => asked.has(id) && !alive.has(id))
    for (const info of list) upsert(info, false)
  } catch (error) {
    setError(
      panelsOf(
        Object.keys(useTerminalsStore.getState().byId).filter((id) => terminalHost(id) === null),
      ),
      error,
    )
  }
}

/** A stale tab's Restart: a new shell in the same folder and panel, in the old tab's place. */
export async function replaceStale(id: string): Promise<void> {
  const { byId, connection } = useTerminalsStore.getState()
  const old = byId[id]
  if (!old) return
  // This computer's host that crashed too often stays down until asked to start again.
  if (connection === 'failed' && terminalHost(id) === null) {
    try {
      await window.kettu.terminals.restart()
    } catch (error) {
      setError([terminalPanel(old)], error)
      return
    }
  }
  const created = await startTerminal(old.projectPath, terminalPanel(old))
  if (!created) return
  inheritTab(id, created.id)
  forgetTerminal(id)
  // The new shell's host keeps the old tab's name too, for every window and device.
  if (old.name) {
    void terminals('terminals.rename', { id: created.id, name: old.name }).catch(() => {})
  }
}

/**
 * Gives a replacement terminal the name and the place of the one it replaces: its tab, and the
 * right side when it was shown there, or else the shown terminal.
 */
function inheritTab(oldId: string, newId: string): void {
  useTerminalsStore.setState((s) => {
    const old = s.byId[oldId]
    const created = s.byId[newId]
    if (!old || !created) return s
    const panel = terminalPanel(old)
    const ids = terminalsOf(s.byId, panel, s.order[panel])
      .map((t) => t.id)
      .filter((other) => other !== newId)
      .map((other) => (other === oldId ? newId : other))
    const right = s.split[panel] === oldId
    return {
      byId: { ...s.byId, [newId]: { ...created, name: old.name, namedBy: old.namedBy } },
      order: { ...s.order, [panel]: ids },
      focusing: newId,
      ...(right
        ? { split: { ...s.split, [panel]: newId } }
        : { active: { ...s.active, [panel]: newId } }),
    }
  })
}

/**
 * The terminal an agent of the session started that its running turn uses, for the status line:
 * the one the user holds first; null when none is used.
 */
export function terminalInUse(
  s: Pick<TerminalsStore, 'byId' | 'controls'>,
  sessionId: string,
): { id: string; name: string; control: ActiveControl } | null {
  let found: { id: string; name: string; control: ActiveControl } | null = null
  for (const [id, control] of Object.entries(s.controls)) {
    const t = s.byId[id]
    if (!t || (t.owner?.sessionId ?? t.sessionId) !== sessionId) continue
    if (found && found.control.kind === 'you') continue
    found = { id, name: t.name ?? (t.title || t.shell), control }
  }
  return found
}
