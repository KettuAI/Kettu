import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, type IpcMainEvent, type WebContents } from 'electron'
import { closeBehavior } from '@shared/close-behavior'
import type { BusySession, BusyTerminal } from '@shared/host-control'
import type { QuitRequest, RunningWork, UnsavedFile } from '@shared/ipc'
import type { SettingsFile } from '@shared/settings'
import {
  LOCAL_UPDATE_INITIATOR,
  restartWaitsFor,
  summarizeBusyTerminalDetails,
  updateConfirmationChoices,
  type UpdateBusySummary,
  type UpdateConfirmationAction,
  type UpdateConfirmationRequest,
  type UpdateInitiator,
  type UpdateOutcomeCode,
} from '@shared/updates'
import { sendEvent } from './events'
import { t } from './i18n'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { onPageGone } from './page-cleanup'
import type { BusyQueryResult } from './utility-host-core'
import { appWindows, currentWindow, hideOnClose, hidesOnClose, isHiddenOnClose } from './window'

const log = createLogger('quit')

const BUSY_TIMEOUT_MS = 2000
// Time limit for the renderer page to acknowledge `app:confirm-quit` before falling back to a
// native dialog when the page is unresponsive.
export const CONFIRM_ACK_TIMEOUT_MS = 3000
// Cap waiting for renderer pages to flush pending work (e.g. delayed Inbox answers) before hosts stop.
export const FLUSH_BEFORE_QUIT_TIMEOUT_MS = 1500
// Capturing interrupted sessions right before stopping hosts can run under heavy CPU/IO load.
const UPDATE_RESUME_TIMEOUT_MS = 5000
// If installing an update does not quit the app, quit anyway: the hosts are already stopped.
const INSTALL_FALLBACK_MS = 10_000

export type UpdateRestartPrepareResult = 'proceed' | 'launched' | 'aborted'

export interface QuitRequestOptions {
  initiator?: UpdateInitiator
  requestId?: string
}

export interface QuitDeps {
  settings(): SettingsFile
  busySessions(timeoutMs: number): Promise<BusySession[]>
  busyTerminals(timeoutMs: number): Promise<BusyTerminal[]>
  /** Tri-state busy session query distinguishing confirmed idle from timeouts. */
  queryBusySessions?(timeoutMs: number): Promise<BusyQueryResult<BusySession>>
  /** Tri-state busy terminal query distinguishing confirmed idle from timeouts. */
  queryBusyTerminals?(timeoutMs: number): Promise<BusyQueryResult<BusyTerminal>>
  /** Stops both hosts and flushes every pending write. */
  shutDown(): Promise<void>
  /** Captures running user sessions right before stopping hosts for an immediate update restart. */
  captureUpdateResume?(timeoutMs: number): Promise<void>
  /** Clears any staged update-resume file when an update restart fails, cancels, or is skipped. */
  clearUpdateResume?(): Promise<void>
  /** The user kept a window open that has unsaved edits. */
  keptWindow?(window: BrowserWindow): void
  /** Every window is about to close while the work goes on in the background. */
  leavingWindows?(): void
  /** Runs right before exit hides every window, so main can snapshot final visible window bounds. */
  onBeforeHideWindows?(): void
  /**
   * Runs as soon as quitting becomes irreversible (before `shutDown()` or right when a Windows
   * update installer launches), clearing the running marker early so an OS or installer kill
   * mid-shutdown does not trigger a false unexpected-exit notice.
   */
  onExitCommitted?(): void
  /** Runs once shutdown is finished and quitting is irreversible, before handing off to quit/update. */
  onCleanExit?(reason: QuitReason): void
  installUpdate(): Promise<void>
  /** Update where updates are not installed: moves the app to /Applications; false when it stays. */
  moveApp(): Promise<boolean>
  /** The user chose to restart to update once the working sessions or busy terminals finish. */
  restartWhenIdle(initiator?: UpdateInitiator, requestId?: string, busy?: UpdateBusySummary): void
  /** Current ready/available update version, for confirmation payloads. */
  updateVersion?(): string | null
  /** Reports when an update restart enters or leaves the timing confirmation state. */
  onUpdateConfirmation?(confirmation: UpdateConfirmationRequest | null): void
  /** Reports when a pending update confirmation was cancelled. */
  onUpdateCancelled?(info: {
    requestId: string | null
    by: 'local' | 'remote' | 'host'
    code: UpdateOutcomeCode
  }): void
  /**
   * Runs right before `shutDown()` for an update restart so main can flush final remote status
   * and (on Windows) handle native host confirmation while remote access is still connected.
   */
  onUpdateRestarting?(info: {
    requestId: string | null
    initiator: UpdateInitiator
    onInstallerLaunched?: () => void
  }): Promise<UpdateRestartPrepareResult> | UpdateRestartPrepareResult | void
}

type Phase = 'idle' | 'asking' | 'stopping' | 'done'
export type QuitReason = Exclude<QuitRequest['reason'], 'close'> | 'move'

/**
 * Stop and go on, stay, close the windows and keep the work running in the background, or restart
 * to update once the working sessions finish.
 */
export type QuitAnswer = boolean | 'background' | 'when-idle'

interface AskResolution {
  answer: QuitAnswer
  by: 'local' | 'remote' | 'host'
  cancelCode?: UpdateOutcomeCode
  /** Clears an expired/idle confirmation silently back to `ready` without emitting `cancelled`. */
  silent?: boolean
}

interface PendingAnswer {
  request: QuitRequest
  window: BrowserWindow | null
  contents: WebContents | null
  remoteInitiated: boolean
  updateRequestId: string | null
  acknowledged: boolean
  nativeOpen: boolean
  acknowledge(): void
  fallBack(): void
  resolve(resolution: AskResolution): void
}

interface QueuedQuitRequest {
  reason: QuitReason
  confirmed: boolean
  resumeAfterUpdate: boolean
  options: QuitRequestOptions | undefined
}

/**
 * Every way out of the app, including a restart to update: ask when agents or terminal
 * commands are running or files have unsaved edits, then stop the hosts cleanly and flush state
 * before quitting. On macOS it also asks before a window with unsaved edits closes.
 */
export class QuitFlow {
  private phase: Phase = 'idle'
  private runSeq = 0
  private committed = false
  private nextId = 1
  private pending: PendingAnswer | null = null
  /** True while `confirmClose()` is awaiting an answer for a single window's unsaved files. */
  private askingClose = false
  /** Quit/restart/update request queued while `confirmClose()` was open so it is never dropped. */
  private queuedAfterClose: QueuedQuitRequest | null = null
  /** Local quit request queued while a non-quit confirmation settles so quit is never dropped. */
  private queuedAfterAsk: QueuedQuitRequest | null = null
  /** Windows currently reported unresponsive by Electron, cleared when responsive again. */
  private readonly unresponsiveWindows = new WeakSet<BrowserWindow>()
  /** Tracks an active native `dialog.showMessageBox` so a second box never stacks on top. */
  private nativeDialog: Promise<void> | null = null
  /** Guards each `PendingAnswer` from entering `askNatively()` more than once. */
  private readonly nativeAsked = new WeakSet<PendingAnswer>()
  private systemShuttingDown = false
  /** Each page's files with unsaved edits, as it last said. */
  private readonly unsaved = new Map<number, UnsavedFile[]>()
  /** Each page's dirty unsaved-guard editor names (e.g. Role editor, Bot memory), as it last said. */
  private readonly unsavedGuards = new Map<number, string[]>()
  /** Pages that currently hold pending work to flush before main stops background hosts. */
  private readonly pendingFlush = new Set<number>()
  /** Active `app:flush-before-quit` waiters keyed by `<flushId>:<webContentsId>`. */
  private readonly flushResolvers = new Map<string, () => void>()
  /** A window the user agreed to close with its unsaved edits. */
  private closing: BrowserWindow | null = null
  /** The user chose to keep the work running: the windows close and the app stays. */
  private background = false
  /** How a restart starts the next run, asked for once it goes ahead. */
  private relaunch: (() => Electron.RelaunchOptions) | null = null

  constructor(private readonly deps: QuitDeps) {
    app.on('before-quit', (event) => {
      if (this.phase === 'done') return
      event.preventDefault()
      this.request('quit')
    })
  }

  get quitting(): boolean {
    return this.committed || this.phase === 'done'
  }

  /** Whether the app stays without windows, as the setting or the user's answer to a quit says. */
  get staysInBackground(): boolean {
    return closeBehavior(this.deps.settings(), this.background) !== 'quit'
  }

  /** What a restart would stop now, which the update dialog shows before it asks. */
  async runningWork(): Promise<RunningWork> {
    const [sessions, terminals] = await Promise.all([
      this.deps.busySessions(BUSY_TIMEOUT_MS),
      this.deps.busyTerminals(BUSY_TIMEOUT_MS),
    ])
    return { sessions, terminals }
  }

  /**
   * Live busy summary for re-evaluating an active `awaiting_confirmation` prompt.
   * Returns `null` when a host busy query times out or fails so callers never treat unknown as idle.
   */
  async confirmationBusySummary(timeoutMs = BUSY_TIMEOUT_MS): Promise<UpdateBusySummary | null> {
    try {
      let sessions: BusySession[]
      let terminals: BusyTerminal[]
      if (this.deps.queryBusySessions && this.deps.queryBusyTerminals) {
        const [sessRes, termRes] = await Promise.all([
          this.deps.queryBusySessions(timeoutMs),
          this.deps.queryBusyTerminals(timeoutMs),
        ])
        if (!sessRes.ok || !termRes.ok) return null
        sessions = sessRes.items
        terminals = termRes.items
      } else {
        ;[sessions, terminals] = await Promise.all([
          this.deps.busySessions(timeoutMs),
          this.deps.busyTerminals(timeoutMs),
        ])
      }
      const waitableSessions = sessions.filter(restartWaitsFor).length
      const backgroundTerminals = terminals.filter((terminal) => terminal.background).length
      const terminalDetails = summarizeBusyTerminalDetails(terminals)
      const unsavedFiles = this.unsavedFiles().length + this.unsavedGuardCount()
      return {
        sessions: sessions.length,
        waitableSessions,
        terminals: terminals.length,
        ...(backgroundTerminals > 0 ? { backgroundTerminals } : {}),
        ...(terminalDetails.length > 0 ? { terminalDetails } : {}),
        unsavedFiles,
      }
    } catch {
      return null
    }
  }

  /** Quits and starts Kettu again with `relaunch`'s arguments, asking first as quitting does. */
  restart(relaunch: () => Electron.RelaunchOptions, confirmed = false): boolean {
    if (this.phase !== 'idle' && (!this.askingClose || this.queuedAfterClose !== null)) {
      return false
    }
    this.relaunch = relaunch
    return this.request('restart', confirmed)
  }

  /**
   * Starts quitting, or restarting, unless that is under way already. `confirmed`: the user saw
   * the running work and chose to stop it, so only unsaved files are asked about.
   * `resumeAfterUpdate`: only true for immediate user-initiated update restarts, never for normal
   * quits, wait-for-idle restarts, or system shutdowns.
   */
  request(
    reason: QuitReason,
    confirmed = false,
    resumeAfterUpdate = reason === 'update',
    options?: QuitRequestOptions,
  ): boolean {
    if (this.phase !== 'idle') {
      if (this.askingClose) {
        if (this.queuedAfterClose !== null) return false
        this.queuedAfterClose = { reason, confirmed, resumeAfterUpdate, options }
        const pending = this.pending
        if (pending && pending.request.reason === 'close' && !pending.nativeOpen) {
          this.dismissRendererPrompt(pending)
          pending.resolve({ answer: false, by: 'host' })
        }
        return true
      }
      const pending = this.pending
      if (this.phase === 'asking' && pending !== null) {
        if (this.systemShuttingDown) {
          this.settlePendingForShutdown()
          return true
        }
        const normalizedReason = reason === 'move' ? 'update' : reason
        if (pending.request.reason === normalizedReason && !pending.remoteInitiated) {
          if (pending.nativeOpen) return false
          if (!pending.acknowledged) {
            pending.fallBack()
            return true
          }
          const win = pending.window
          if (win && !win.isDestroyed()) {
            if (win.isMinimized()) win.restore()
            win.show()
            win.focus()
          }
          return false
        }
        if (
          reason === 'quit' &&
          pending.request.reason !== 'quit' &&
          this.queuedAfterAsk === null
        ) {
          this.queuedAfterAsk = { reason, confirmed, resumeAfterUpdate, options }
          if (!pending.nativeOpen) {
            this.dismissRendererPrompt(pending)
            pending.resolve({ answer: false, by: 'local', cancelCode: 'user_cancelled' })
          }
          return true
        }
      }
      return false
    }
    void this.run(reason, confirmed, resumeAfterUpdate, options).catch(async (error: unknown) => {
      log.error('Quit failed; quitting anyway', error)
      if (!this.committed) {
        this.committed = true
        this.deps.onBeforeHideWindows?.()
        this.hideWindowsForExit()
      }
      await this.deps.clearUpdateResume?.().catch(() => {})
      this.relaunch = null
      this.phase = 'done'
      this.deps.onCleanExit?.(reason)
      app.quit()
    })
    return true
  }

  /** The renderer's answer to `app:confirm-quit`. */
  respond(id: number, answer: QuitAnswer): void {
    if (this.pending?.request.id !== id) return
    if (answer === 'background' && !this.pending.request.keepRunning) return
    if (answer === 'when-idle' && !this.pending.request.whenIdle) return
    this.pending.resolve({ answer, by: 'local' })
  }

  /**
   * Resolves a pending update confirmation by its remote `requestId` (from the initiating device
   * or a local caller), dismissing any open desktop confirmation dialog.
   */
  respondUpdate(
    requestId: string,
    action: UpdateConfirmationAction,
    by: 'local' | 'remote' = 'remote',
  ): boolean {
    const pending = this.pending
    if (!pending || pending.updateRequestId !== requestId) return false
    if (action === 'whenIdle' && !pending.request.whenIdle) return false
    const answer: QuitAnswer = action === 'now' ? true : action === 'whenIdle' ? 'when-idle' : false
    this.dismissRendererPrompt(pending)
    pending.resolve({
      answer,
      by,
      ...(action === 'cancel' ? { cancelCode: 'user_cancelled' as const } : {}),
    })
    return true
  }

  /** Cancels a pending update confirmation from the host (for example when device access is revoked). */
  cancelPendingUpdate(requestId: string, code: UpdateOutcomeCode = 'permission_revoked'): boolean {
    const pending = this.pending
    if (!pending || pending.updateRequestId !== requestId) return false
    this.dismissRendererPrompt(pending)
    pending.resolve({ answer: false, by: 'host', cancelCode: code })
    return true
  }

  /**
   * Silently dismisses a pending update confirmation (e.g. host became idle, confirmation TTL
   * expired, or the remote initiator went offline), returning QuitFlow to `idle` without emitting
   * a `cancelled` outcome.
   */
  clearPendingUpdate(requestId: string): boolean {
    const pending = this.pending
    if (!pending || pending.updateRequestId !== requestId) return false
    this.dismissRendererPrompt(pending)
    // Transition back to `idle` synchronously so an immediate follow-up `updates.restart` in the
    // same turn (after stale confirmation expiry) is not rejected as an overlapping restart.
    if (this.phase === 'asking') this.phase = 'idle'
    pending.resolve({ answer: false, by: 'host', silent: true })
    return true
  }

  /** The page had no listener for `app:confirm-quit`; ask natively instead for local prompts. */
  unhandled(id: number, webContents: WebContents): void {
    if (this.pending?.request.id !== id || this.pending.contents !== webContents) return
    this.pending.fallBack()
  }

  /** The page received `app:confirm-quit` and is showing the confirmation dialog. */
  acknowledged(id: number, webContents: WebContents): void {
    if (this.pending?.request.id !== id || this.pending.contents !== webContents) return
    this.pending.acknowledge()
  }

  /** Marks whether `webContents` has pending work that should flush before hosts stop on exit. */
  setPendingFlush(webContents: WebContents, pending: boolean): void {
    if (pending) {
      if (!this.pendingFlush.has(webContents.id)) {
        onPageGone(webContents, () => this.pendingFlush.delete(webContents.id))
      }
      this.pendingFlush.add(webContents.id)
    } else {
      this.pendingFlush.delete(webContents.id)
    }
  }

  /** The page finished flushing pending work requested by `app:flush-before-quit`. */
  flushedBeforeQuit(id: number, webContents: WebContents): void {
    const done = this.flushResolvers.get(`${id}:${webContents.id}`)
    if (done) done()
  }

  /**
   * On Windows and Linux, closing the last window quits, hides or minimizes, as the setting says.
   * Quitting goes through the flow first. Hiding closes the page, so its unsaved edits ask first;
   * minimizing keeps it. On macOS the last window hides instead, unless it has unsaved edits.
   */
  watchWindow(window: BrowserWindow): void {
    // Coming back to a window ends a choice to keep running: closing it goes as the setting says.
    this.background = false
    // A page that lost its process lost its edits with it.
    const contents = window.webContents
    // Kept, since the page may be gone by the time the window closes.
    const contentsId = contents.id
    window.on('unresponsive', () => this.unresponsiveWindows.add(window))
    window.on('responsive', () => this.unresponsiveWindows.delete(window))
    window.once('closed', () => this.unresponsiveWindows.delete(window))
    contents.on('render-process-gone', () => {
      this.unsaved.delete(contentsId)
      this.unsavedGuards.delete(contentsId)
      this.pendingFlush.delete(contentsId)
    })
    const confirmUnsaved = (event: Electron.Event): void => {
      if (this.hasUnsavedForWindow(contentsId)) {
        event.preventDefault()
        void this.confirmClose(window, contentsId)
      }
    }
    if (process.platform === 'darwin') {
      window.on('close', (event) => {
        if (this.phase === 'done' || this.closing === window) return
        // The last window hides with its page as it was, for the Dock icon or the menu to bring
        // back; one with unsaved edits asks and closes as before.
        if (hidesOnClose(window) && !this.hasUnsavedForWindow(contentsId)) {
          event.preventDefault()
          hideOnClose(window)
          return
        }
        confirmUnsaved(event)
      })
      return
    }
    window.on('close', (event) => {
      if (this.phase === 'done' || this.closing === window) return
      if (appWindows().some((other) => other !== window)) {
        confirmUnsaved(event)
        return
      }
      const behavior = closeBehavior(this.deps.settings(), this.background)
      if (behavior === 'hide') {
        confirmUnsaved(event)
        return
      }
      event.preventDefault()
      // A window that stays would hold up the system's shutdown.
      if (behavior === 'minimize' && !this.systemShuttingDown) {
        // While a question is open or the app is quitting, the window stays as it is.
        if (this.phase === 'idle') window.minimize()
        return
      }
      this.request('quit')
    })
  }

  /** A page's files with unsaved edits; they count until it changes them or goes away. */
  setUnsaved(webContents: WebContents, files: UnsavedFile[]): void {
    if (!this.unsaved.has(webContents.id)) {
      onPageGone(webContents, () => this.unsaved.delete(webContents.id))
    }
    this.unsaved.set(webContents.id, files)
  }

  /** A page's dirty shared unsaved-guard editor names; they count until cleared or the page goes away. */
  setUnsavedGuards(webContents: WebContents, names: string[]): void {
    if (!this.unsavedGuards.has(webContents.id)) {
      onPageGone(webContents, () => this.unsavedGuards.delete(webContents.id))
    }
    this.unsavedGuards.set(webContents.id, names)
  }

  private hasUnsavedForWindow(webContentsId: number): boolean {
    return (
      (this.unsaved.get(webContentsId)?.length ?? 0) > 0 ||
      (this.unsavedGuards.get(webContentsId)?.length ?? 0) > 0
    )
  }

  private unsavedFiles(): UnsavedFile[] {
    return [...this.unsaved.values()].flat()
  }

  private unsavedGuardEntries(): { webContentsId: number; names: string[] }[] {
    const result: { webContentsId: number; names: string[] }[] = []
    for (const [webContentsId, names] of this.unsavedGuards.entries()) {
      if (names.length > 0) result.push({ webContentsId, names })
    }
    return result
  }

  private unsavedGuardCount(): number {
    let total = 0
    for (const names of this.unsavedGuards.values()) total += names.length
    return total
  }

  private windowFor(webContentsId: number): BrowserWindow | null {
    for (const window of BrowserWindow.getAllWindows()) {
      if (liveContents(window)?.id === webContentsId) return window
    }
    for (const window of appWindows()) {
      if (liveContents(window)?.id === webContentsId) return window
    }
    const current = currentWindow()
    return liveContents(current)?.id === webContentsId ? current : null
  }

  /** The system is going down: no question would get an answer in time. */
  systemShutdown(): void {
    this.systemShuttingDown = true
    this.settlePendingForShutdown()
  }

  private settlePendingForShutdown(): void {
    if (this.askingClose) {
      this.queuedAfterClose ??= {
        reason: 'quit',
        confirmed: true,
        resumeAfterUpdate: false,
        options: undefined,
      }
      const pending = this.pending
      if (pending) {
        this.dismissRendererPrompt(pending)
        pending.resolve({ answer: false, by: 'host' })
      }
      return
    }
    const pending = this.pending
    if (!pending) return
    this.dismissRendererPrompt(pending)
    pending.resolve({ answer: true, by: 'host' })
  }

  private drainQueuedAfterAsk(): void {
    const queued = this.queuedAfterAsk
    this.queuedAfterAsk = null
    if (queued) {
      this.request(queued.reason, queued.confirmed, queued.resumeAfterUpdate, queued.options)
    }
  }

  private async confirmClose(window: BrowserWindow, contentsId: number): Promise<void> {
    if (this.phase !== 'idle') return
    this.phase = 'asking'
    this.askingClose = true
    let answer: QuitAnswer = true
    try {
      const guardNames = this.unsavedGuards.get(contentsId) ?? []
      if (guardNames.length > 0) {
        ;({ answer } = await this.ask(
          {
            id: this.nextId++,
            reason: 'close',
            sessions: [],
            terminals: [],
            unsaved: [],
            unsavedGuards: [...guardNames],
            keepRunning: false,
            whenIdle: false,
          },
          window,
        ))
      }
      if (answer && !window.isDestroyed()) {
        const unsaved = this.unsaved.get(contentsId) ?? []
        if (unsaved.length > 0) {
          if (this.queuedAfterClose !== null) {
            // An app-wide quit/restart arrived while confirming guards; let it prompt for files.
            answer = false
          } else {
            ;({ answer } = await this.ask(
              {
                id: this.nextId++,
                reason: 'close',
                sessions: [],
                terminals: [],
                unsaved,
                keepRunning: false,
                whenIdle: false,
              },
              window,
            ))
          }
        }
      }
    } finally {
      this.askingClose = false
      this.phase = 'idle'
    }
    const queued = this.queuedAfterClose
    this.queuedAfterClose = null
    if (!answer) this.deps.keptWindow?.(window)
    if (answer && !window.isDestroyed()) {
      this.closing = window
      this.unsaved.delete(contentsId)
      this.unsavedGuards.delete(contentsId)
      window.close()
    }
    if (queued) {
      this.request(queued.reason, queued.confirmed, queued.resumeAfterUpdate, queued.options)
    }
  }

  private async run(
    reason: QuitReason,
    confirmed: boolean,
    resumeAfterUpdate: boolean,
    options?: QuitRequestOptions,
  ): Promise<void> {
    const runId = ++this.runSeq
    this.phase = 'asking'
    const isUpdate = reason === 'update' || reason === 'move'
    const initiator = options?.initiator ?? LOCAL_UPDATE_INITIATOR
    const requestId = options?.requestId ?? (isUpdate ? randomUUID() : null)
    if (!this.systemShuttingDown) {
      // Unsaved edits are lost on quitting, so they ask whatever the setting says.
      const [sessions, terminals] =
        this.deps.settings().general.confirmQuitWhileRunning && !confirmed
          ? await Promise.all([
              this.deps.busySessions(BUSY_TIMEOUT_MS),
              this.deps.busyTerminals(BUSY_TIMEOUT_MS),
            ])
          : [[], []]
      const unsaved = this.unsavedFiles()
      const guardCount = this.unsavedGuardCount()
      if (
        !this.systemShuttingDown &&
        (sessions.length > 0 || terminals.length > 0 || unsaved.length > 0 || guardCount > 0)
      ) {
        const waitableSessions = sessions.filter(restartWaitsFor).length
        const backgroundTerminals = terminals.filter((terminal) => terminal.background).length
        const terminalDetails = summarizeBusyTerminalDetails(terminals)
        const buildBusy = (unsavedCount: number): UpdateBusySummary => ({
          sessions: sessions.length,
          waitableSessions,
          terminals: terminals.length,
          ...(backgroundTerminals > 0 ? { backgroundTerminals } : {}),
          ...(terminalDetails.length > 0 ? { terminalDetails } : {}),
          unsavedFiles: unsavedCount,
        })
        const emitConfirmation = (busySummary: UpdateBusySummary): UpdateConfirmationAction[] => {
          const choices = updateConfirmationChoices(busySummary, reason === 'move')
          if (isUpdate && requestId) {
            this.deps.onUpdateConfirmation?.({
              requestId,
              version: this.deps.updateVersion?.() ?? null,
              initiator,
              busy: busySummary,
              choices,
              requestedAt: Date.now(),
            })
          }
          return choices
        }
        const remoteInitiated = isUpdate && initiator.kind === 'remote'
        const updateRequestId = isUpdate ? requestId : null
        let activeBusy = buildBusy(unsaved.length + guardCount)
        let activeChoices = emitConfirmation(activeBusy)
        let resolution: AskResolution = { answer: true, by: 'local' }
        let decidedByRemote = false
        try {
          for (const entry of this.unsavedGuardEntries()) {
            if (this.systemShuttingDown) break
            const liveNames = this.unsavedGuards.get(entry.webContentsId)
            if (!liveNames || liveNames.length === 0) continue
            const target = this.windowFor(entry.webContentsId)
            resolution = await this.ask(
              {
                id: this.nextId++,
                // Moving the app restarts it to update, so it asks the same question.
                reason: reason === 'move' ? 'update' : reason,
                sessions: [],
                terminals: [],
                unsaved: [],
                unsavedGuards: [...liveNames],
                keepRunning: false,
                whenIdle: false,
              },
              target ?? undefined,
              { remoteInitiated, updateRequestId },
            )
            if (this.systemShuttingDown || !resolution.answer) break
            if (resolution.by === 'remote') {
              decidedByRemote = true
              break
            }
          }
          if (!this.systemShuttingDown && resolution.answer && !decidedByRemote) {
            const remainingUnsaved = this.unsavedFiles()
            const remainingGuardCount = this.unsavedGuardCount()
            if (sessions.length > 0 || terminals.length > 0 || remainingUnsaved.length > 0) {
              const nextUnsavedCount = remainingUnsaved.length + remainingGuardCount
              if (nextUnsavedCount !== activeBusy.unsavedFiles) {
                activeBusy = buildBusy(nextUnsavedCount)
                activeChoices = emitConfirmation(activeBusy)
              }
              const whenIdle = reason === 'update' && activeChoices.includes('whenIdle')
              resolution = await this.ask(
                {
                  id: this.nextId++,
                  // Moving the app restarts it to update, so it asks the same question.
                  reason: reason === 'move' ? 'update' : reason,
                  sessions,
                  terminals,
                  unsaved: remainingUnsaved,
                  // Closing the windows would lose unsaved edits.
                  keepRunning:
                    reason === 'quit' && remainingUnsaved.length === 0 && remainingGuardCount === 0,
                  whenIdle,
                },
                undefined,
                { remoteInitiated, updateRequestId },
              )
            }
          }
        } finally {
          if (isUpdate && !resolution.silent && runId === this.runSeq) {
            this.deps.onUpdateConfirmation?.(null)
          }
        }
        const { answer } = resolution
        if (!this.systemShuttingDown) {
          if (answer === 'when-idle') {
            log.info('Restart to update turned into restarting once the running work finishes')
            if (runId === this.runSeq) {
              this.relaunch = null
              this.phase = 'idle'
            }
            this.deps.restartWhenIdle(
              initiator,
              requestId ?? undefined,
              initiator.kind === 'remote' ? activeBusy : undefined,
            )
            this.drainQueuedAfterAsk()
            return
          }
          if (answer === 'background') {
            log.info('Quit turned into keeping the work running in the background')
            if (runId === this.runSeq) {
              this.relaunch = null
              this.phase = 'idle'
            }
            this.keepRunning()
            this.drainQueuedAfterAsk()
            return
          }
          if (!answer) {
            if (runId === this.runSeq) {
              this.relaunch = null
              this.phase = 'idle'
            }
            if (resolution.silent) {
              this.drainQueuedAfterAsk()
              return
            }
            log.info(`${reason === 'quit' ? 'Quit' : 'Restart'} cancelled`)
            if (isUpdate) {
              this.deps.onUpdateCancelled?.({
                requestId,
                by: resolution.by,
                code: resolution.cancelCode ?? 'user_cancelled',
              })
            }
            this.drainQueuedAfterAsk()
            return
          }
        }
      }
    }
    this.queuedAfterAsk = null
    const effectiveReason: QuitReason = this.systemShuttingDown ? 'quit' : reason
    this.phase = 'stopping'
    // Before the hosts stop, so a failed move leaves the app as it was. The move fires before-quit,
    // which is held while this runs, and opens the copy once this process has exited.
    if (effectiveReason === 'move' && !(await this.deps.moveApp())) {
      this.phase = 'idle'
      return
    }
    let exitCommitted = false
    const commitExit = (): void => {
      if (exitCommitted) return
      exitCommitted = true
      this.committed = true
      this.deps.onBeforeHideWindows?.()
      this.hideWindowsForExit()
      this.deps.onExitCommitted?.()
    }
    const shouldResumeAfterUpdate =
      effectiveReason === 'update' && resumeAfterUpdate && !this.systemShuttingDown
    let capturedUpdateResume = false
    let pendingClearUpdateResume: Promise<void> | null = null
    if (shouldResumeAfterUpdate) {
      try {
        await this.deps.captureUpdateResume?.(UPDATE_RESUME_TIMEOUT_MS)
        capturedUpdateResume = true
      } catch (error) {
        log.warn(`Could not capture sessions to resume after update: ${String(error)}`)
      }
    } else if (
      effectiveReason === 'update' &&
      !this.systemShuttingDown &&
      this.deps.onUpdateRestarting
    ) {
      // Update restarts without resume can still be aborted by native host confirmation (UAC).
      await this.deps.clearUpdateResume?.().catch(() => {})
    } else {
      // Quitting, restarting, moving (already succeeded), or system shutdown is now irreversible:
      // hide windows immediately before disk I/O or host shutdown begins.
      commitExit()
      pendingClearUpdateResume = this.deps.clearUpdateResume?.().catch(() => {}) ?? null
    }
    let prepareResult: UpdateRestartPrepareResult = 'proceed'
    if (effectiveReason === 'update' && !this.systemShuttingDown && this.deps.onUpdateRestarting) {
      const prepared = await this.deps.onUpdateRestarting({
        requestId,
        initiator,
        onInstallerLaunched: commitExit,
      })
      if (prepared) prepareResult = prepared
      if (prepareResult === 'aborted') {
        if (capturedUpdateResume) await this.deps.clearUpdateResume?.().catch(() => {})
        this.phase = 'idle'
        return
      }
    }
    commitExit()
    if (this.pendingFlush.size > 0) {
      await this.flushWindowsBeforeShutdown()
    }
    const started = performance.now()
    const [shutDownResult] = await Promise.allSettled([
      this.deps.shutDown(),
      pendingClearUpdateResume,
    ])
    if (shutDownResult.status === 'rejected') throw shutDownResult.reason
    log.info(`Hosts stopped and state flushed in ${(performance.now() - started).toFixed(1)} ms`)
    this.phase = 'done'
    this.deps.onCleanExit?.(effectiveReason)
    if (effectiveReason === 'update') {
      if (prepareResult === 'launched') {
        app.quit()
      } else {
        // After the install starts: it may first wait for the update to be prepared.
        try {
          await this.deps.installUpdate()
        } catch (error) {
          if (capturedUpdateResume) await this.deps.clearUpdateResume?.().catch(() => {})
          throw error
        }
      }
      setTimeout(() => {
        // If quitAndInstall failed to relaunch the app, drop the manifest before forcing a plain quit.
        void Promise.resolve(capturedUpdateResume ? this.deps.clearUpdateResume?.() : undefined)
          .catch(() => {})
          .finally(() => app.quit())
      }, INSTALL_FALLBACK_MS).unref()
    } else {
      const relaunch = this.relaunch
      this.relaunch = null
      if (effectiveReason === 'restart') app.relaunch(relaunch?.())
      app.quit()
    }
  }

  /**
   * Hides every visible window as soon as quitting becomes irreversible so clicking X or
   * quitting feels instant while hosts stop and flush state in the background.
   */
  private hideWindowsForExit(): void {
    const windows = BrowserWindow.getAllWindows()
    if (process.platform === 'darwin') {
      // Hiding a native fullscreen window directly on macOS leaves an empty Space until the
      // process exits; hiding the application switches away cleanly instead.
      const hasFullScreen = windows.some(
        (window) => !window.isDestroyed() && window.isFullScreen?.() === true,
      )
      if (hasFullScreen && typeof app.hide === 'function') {
        app.hide()
        return
      }
    }
    for (const window of windows) {
      if (!window.isDestroyed() && window.isVisible?.() !== false) {
        window.hide?.()
      }
    }
  }

  /**
   * Closes every app window and leaves the hosts running, with the tray icon to come back from.
   * Without the icon the windows go to the taskbar, and closing one again asks again.
   */
  private keepRunning(): void {
    if (process.platform !== 'darwin' && closeBehavior(this.deps.settings(), true) === 'minimize') {
      for (const window of appWindows()) window.minimize()
      return
    }
    this.background = true
    this.deps.leavingWindows?.()
    for (const window of appWindows()) {
      window.close()
    }
  }

  private dismissRendererPrompt(pending: PendingAnswer): void {
    const { contents } = pending
    if (contents && !contents.isDestroyed()) {
      sendEvent(contents, 'app:confirm-quit-resolved', pending.request.id)
    }
  }

  /**
   * Asks every live window that reported pending work to flush it to the still-running hosts
   * before `shutDown()` stops them. Bounded by `FLUSH_BEFORE_QUIT_TIMEOUT_MS` and a zero-cost
   * no-op when no window has pending work.
   */
  private async flushWindowsBeforeShutdown(): Promise<void> {
    if (this.pendingFlush.size === 0) return
    const targets: { window: BrowserWindow; contents: WebContents }[] = []
    for (const contentsId of [...this.pendingFlush]) {
      const window = this.windowFor(contentsId)
      const contents = liveContents(window)
      if (
        !window ||
        !contents ||
        contents.isLoadingMainFrame() ||
        contents.isCrashed() ||
        this.unresponsiveWindows.has(window)
      ) {
        this.pendingFlush.delete(contentsId)
        continue
      }
      targets.push({ window, contents })
    }
    if (targets.length === 0) return

    const flushId = this.nextId++
    let timedOut = false
    const cleanups: (() => void)[] = []
    let timer: ReturnType<typeof setTimeout> | null = null

    const waits = targets.map(({ window, contents }) => {
      const key = `${flushId}:${contents.id}`
      return new Promise<void>((resolve) => {
        let settled = false
        let leavePage = (): void => {}
        const onNavigation = (
          details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
        ): void => {
          if (details.isMainFrame && !details.isSameDocument) settle()
        }
        const onUnresponsive = (): void => {
          settle()
        }
        const cleanup = (): void => {
          this.flushResolvers.delete(key)
          leavePage()
          leavePage = () => {}
          if (!contents.isDestroyed()) {
            contents.off('did-start-navigation', onNavigation)
          }
          if (!window.isDestroyed()) {
            window.off('unresponsive', onUnresponsive)
          }
        }
        const settle = (): void => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }
        this.flushResolvers.set(key, settle)
        cleanups.push(settle)
        leavePage = onPageGone(contents, settle)
        contents.on('did-start-navigation', onNavigation)
        window.on('unresponsive', onUnresponsive)
        sendEvent(contents, 'app:flush-before-quit', flushId)
      })
    })

    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        for (const settle of cleanups) settle()
        resolve()
      }, FLUSH_BEFORE_QUIT_TIMEOUT_MS)
    })

    try {
      await Promise.race([Promise.all(waits), timeout])
      if (timedOut) {
        log.warn(
          `Timed out after ${FLUSH_BEFORE_QUIT_TIMEOUT_MS} ms waiting for windows to flush before quit`,
        )
      }
    } finally {
      if (timer !== null) clearTimeout(timer)
      for (const settle of cleanups) settle()
    }
  }

  private ask(
    request: QuitRequest,
    target?: BrowserWindow,
    options: { remoteInitiated?: boolean; updateRequestId?: string | null } = {},
  ): Promise<AskResolution> {
    return new Promise((resolve) => {
      const remoteInitiated = options.remoteInitiated === true
      const window = target ?? shownWindow()
      const webContents = liveContents(window)
      let ackTimer: ReturnType<typeof setTimeout> | null = null
      let leavePage = (): void => {}
      const clearAckTimer = (): void => {
        if (ackTimer !== null) {
          clearTimeout(ackTimer)
          ackTimer = null
        }
      }
      const onNavigation = (
        details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ): void => {
        if (details.isMainFrame && !details.isSameDocument) fallBack()
      }
      const onUnresponsive = (): void => {
        fallBack()
      }
      const detachPageListeners = (): void => {
        clearAckTimer()
        leavePage()
        leavePage = () => {}
        if (webContents && !webContents.isDestroyed()) {
          webContents.off('did-start-navigation', onNavigation)
        }
        if (window && !window.isDestroyed()) {
          window.off('unresponsive', onUnresponsive)
        }
      }
      // A page that goes away or stops responding mid-question cannot answer; local prompts fall
      // back to a native dialog once, while remote update requests remain open for the initiating device.
      const fallBack = (): void => {
        if (this.pending !== pending || pending.nativeOpen) return
        detachPageListeners()
        if (remoteInitiated) {
          this.dismissRendererPrompt(pending)
          pending.contents = null
          return
        }
        pending.nativeOpen = true
        this.dismissRendererPrompt(pending)
        void this.askNatively(pending)
      }
      const pending: PendingAnswer = {
        request,
        window,
        contents: webContents,
        remoteInitiated,
        updateRequestId: options.updateRequestId ?? null,
        acknowledged: false,
        nativeOpen: false,
        acknowledge: () => {
          if (this.pending !== pending || pending.nativeOpen) return
          pending.acknowledged = true
          clearAckTimer()
        },
        fallBack,
        resolve: (resolution) => {
          if (this.pending !== pending) return
          this.pending = null
          detachPageListeners()
          resolve(resolution)
        },
      }
      this.pending = pending
      if (
        !window ||
        !webContents ||
        webContents.isLoadingMainFrame() ||
        webContents.isCrashed() ||
        this.unresponsiveWindows.has(window)
      ) {
        if (!remoteInitiated) {
          pending.nativeOpen = true
          void this.askNatively(pending)
        }
        return
      }
      leavePage = onPageGone(webContents, fallBack)
      webContents.on('did-start-navigation', onNavigation)
      window.on('unresponsive', onUnresponsive)
      if (!remoteInitiated) {
        ackTimer = setTimeout(fallBack, CONFIRM_ACK_TIMEOUT_MS)
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
      }
      sendEvent(webContents, 'app:confirm-quit', request)
    })
  }

  private async askNatively(pending: PendingAnswer): Promise<void> {
    if (this.nativeAsked.has(pending)) return
    this.nativeAsked.add(pending)
    pending.contents = null
    pending.nativeOpen = true
    while (this.nativeDialog !== null) {
      await this.nativeDialog
      if (this.pending !== pending || this.systemShuttingDown) return
    }
    if (this.pending !== pending || this.systemShuttingDown) return
    const {
      reason,
      sessions,
      terminals,
      unsaved,
      unsavedGuards = [],
      keepRunning,
      whenIdle,
    } = pending.request
    const hasUnsaved = unsaved.length > 0 || unsavedGuards.length > 0
    const window = shownWindow()
    const buttons = [t('quit.cancel'), confirmLabel(reason, hasUnsaved, keepRunning, whenIdle)]
    if (keepRunning) buttons.push(t('quit.keepRunning'))
    else if (whenIdle) buttons.push(t('quit.restartWhenIdle'))
    const restarts = reason === 'update' || reason === 'restart'
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      message:
        reason === 'update'
          ? t('quit.titleUpdate')
          : reason === 'restart'
            ? t('quit.titleRestart', { name: app.name })
            : reason === 'close'
              ? t('quit.titleClose')
              : t('quit.titleQuit', { name: app.name }),
      detail: describeWork(
        sessions,
        terminals,
        restarts,
        unsaved,
        reason,
        keepRunning,
        whenIdle,
        unsavedGuards,
      ),
      buttons,
      cancelId: 0,
      // Stopping can lose work, so keeping it running, or waiting for it, is the default.
      defaultId: keepRunning || whenIdle ? 2 : 1,
      noLink: true,
    }
    let releaseNative!: () => void
    const active = new Promise<void>((resolve) => {
      releaseNative = resolve
    })
    this.nativeDialog = active
    try {
      const { response } = window
        ? await dialog.showMessageBox(window, options)
        : await dialog.showMessageBox(options)
      pending.resolve({
        answer: response === 2 ? (keepRunning ? 'background' : 'when-idle') : response === 1,
        by: 'local',
      })
    } catch (error) {
      log.error('Native quit confirmation dialog failed', error)
      pending.resolve({ answer: false, by: 'local' })
    } finally {
      if (this.nativeDialog === active) this.nativeDialog = null
      releaseNative()
    }
  }
}

/** The current window, unless closing hid it: then a question asks as with no window. */
function shownWindow(): BrowserWindow | null {
  const window = currentWindow()
  return window && !window.isDestroyed() && !isHiddenOnClose(window) ? window : null
}

function confirmLabel(
  reason: QuitRequest['reason'],
  unsaved: boolean,
  keepRunning: boolean,
  whenIdle: boolean,
): string {
  if (keepRunning) return t('quit.stopAndQuit')
  if (whenIdle && !unsaved) return t('quit.restartNow')
  if (reason === 'close') return t('quit.closeWithoutSaving')
  if (reason === 'update' || reason === 'restart') {
    return unsaved ? t('quit.restartWithoutSaving') : t('quit.restart')
  }
  return unsaved ? t('quit.quitWithoutSaving') : t('quit.quit')
}

export function describeWork(
  sessions: BusySession[],
  terminals: BusyTerminal[],
  update: boolean,
  unsaved: UnsavedFile[] = [],
  reason: QuitRequest['reason'] = update ? 'update' : 'quit',
  keepRunning = false,
  whenIdle = false,
  unsavedGuards: string[] = [],
): string {
  const lines: string[] = []
  const separator = t('quit.listSeparator')
  if (sessions.length > 0) {
    const names = sessions.map((session) => session.title ?? t('quit.untitledSession'))
    lines.push(t('quit.sessionsWorking', { count: sessions.length, names: names.join(separator) }))
  }
  if (terminals.length > 0) {
    const names = terminals.map((terminal) => terminal.title)
    lines.push(
      t('quit.terminalsRunning', { count: terminals.length, names: names.join(separator) }),
    )
  }
  if (lines.length > 0) {
    lines.push(
      whenIdle
        ? t('quit.waitsForUpdate')
        : update
          ? t('quit.stopsForUpdate')
          : keepRunning
            ? t('quit.keepsRunning')
            : t('quit.stops'),
    )
  }
  const totalUnsaved = unsaved.length + unsavedGuards.length
  if (totalUnsaved > 0) {
    const names = [
      ...unsaved.map((file) => file.path.slice(file.path.lastIndexOf('/') + 1)),
      ...unsavedGuards.map((name) => name.trim()).filter(Boolean),
    ]
    const key = unsavedGuards.length > 0 ? 'quit.changesUnsaved' : 'quit.filesUnsaved'
    lines.push(t(key, { count: totalUnsaved, names: names.join(separator) }))
    lines.push(
      reason === 'close'
        ? t('quit.losesOnClose')
        : reason === 'update' || reason === 'restart'
          ? t('quit.losesOnRestart')
          : t('quit.losesOnQuit'),
    )
  }
  return lines.join('\n')
}

type QuitConfirmIpcOn = (
  channel: 'app:confirm-quit-unhandled' | 'app:confirm-quit-shown' | 'app:flush-before-quit-done',
  handler: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

/** Registers main-process listeners for renderer quit-confirmation and pre-shutdown flush signals. */
export function registerQuitConfirmationIpc(
  on: QuitConfirmIpcOn,
  quit: Pick<QuitFlow, 'unhandled' | 'acknowledged' | 'flushedBeforeQuit'>,
): void {
  on('app:confirm-quit-unhandled', (event, id) => {
    if (Number.isSafeInteger(id)) quit.unhandled(id as number, event.sender)
  })
  on('app:confirm-quit-shown', (event, id) => {
    if (Number.isSafeInteger(id)) quit.acknowledged(id as number, event.sender)
  })
  on('app:flush-before-quit-done', (event, id) => {
    if (Number.isSafeInteger(id)) quit.flushedBeforeQuit(id as number, event.sender)
  })
}
