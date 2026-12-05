import { randomUUID } from 'node:crypto'
import { access, constants } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { app, autoUpdater as squirrel, shell } from 'electron'
import type { AppUpdater, CancellationToken, ProgressInfo, UpdateFileInfo } from 'electron-updater'
import { parse as parseYaml } from 'yaml'
import type { Platform } from '@shared/platform'
import type { SettingsFile } from '@shared/settings'
import {
  LOCAL_UPDATE_INITIATOR,
  normalizeReleaseVersion,
  releaseApiUrl,
  releaseUrl,
  type ReleaseNotes,
  type ReleaseNotesRequestOptions,
  type UpdateBusySummary,
  type UpdateConfirmationAction,
  type UpdateConfirmationRequest,
  type UpdateHostConfirmation,
  type UpdateInitiator,
  type UpdateOutcome,
  type UpdateOutcomeCode,
  type UpdatePhase,
  type UpdateStatus,
} from '@shared/updates'
import type { AppStateStore } from './app-state'
import { loadAutoUpdater } from './auto-updater'
import { broadcast } from './events'
import { t } from './i18n'
import { createLogger } from './log'
import { sessionProxy } from './proxy'
import type { QuitRequestOptions, UpdateRestartPrepareResult } from './quit'
import {
  RELEASE_NOTES_CACHE_FILE,
  RELEASE_NOTES_MAX_BYTES,
  ReleaseNotesCache,
  normalizeEtag,
  normalizePublishedAt,
  safeReleaseHtmlUrl,
  toReleaseNotes,
  type CachedReleaseNotesEntry,
} from './release-notes-cache'
import type { SettingsSection } from './settings-schema'
import { readBody } from './theme-catalog'
import { cleanupStaleUpdateCache } from './update-cache'
import { diskImageFor, downloadDiskImage, type DownloadFile } from './update-dmg'
import { guardUpdaterHttpExecutor } from './update-http'
import {
  BUILT_IN_SOURCES,
  GITHUB_SOURCE,
  SourceRun,
  SourcesFailed,
  releaseFileUrl,
  updaterUserAgent,
  verifySourceList,
  verifyUpdateFile,
  type SourceChoice,
  type UpdateSource,
} from './update-sources'
import {
  compareVersions,
  dismissTarget,
  errorMessage,
  installOnQuit,
  moveCancelled,
  nextState,
  offReason,
  readOnlyVolume,
  releaseHighlights,
  type StartedBy,
  type UpdateMode,
  type UpdaterEvent,
  updatedFrom,
  updateMode,
} from './update-state'
import {
  runWindowsInstaller,
  type WindowsInstallOptions,
  type WindowsInstallResult,
} from './windows-installer'

const log = createLogger('updater')

// electron-updater's code for an installer whose publisher is not the running app's.
const INVALID_PUBLISHER = 'ERR_UPDATER_INVALID_SIGNATURE'

function waitBusyOf(busy: UpdateBusySummary): { sessions: number; terminals?: number } {
  return busy.terminals > 0
    ? { sessions: busy.waitableSessions, terminals: busy.terminals }
    : { sessions: busy.waitableSessions }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

/** Whether a check failed because GitHub, its only source, could not be reached. */
function githubUnreachable(error: unknown): boolean {
  return error instanceof SourcesFailed && error.githubUnreachable
}

const FIRST_CHECK_MS = 30_000
const CHECK_INTERVAL_MS = 60 * 60 * 1000
// A restart waiting for sessions looks this often, and goes once two looks in a row find none, so a
// turn that ends and wakes another session at once is not cut off between the two.
const WAIT_POLL_MS = 3_000
const IDLE_POLLS = 2
// Electron copies the app synchronously, so the window gets a few frames to show the move first.
const MOVE_PAINT_MS = 100
// Squirrel.Mac unpacks and verifies a downloaded update in seconds; past this, a restart goes on.
const SQUIRREL_PREPARE_MS = 60_000
// Fallback stall threshold when no SourceRun was recorded for the current download.
const DEFAULT_DOWNLOAD_STALL_MS = BUILT_IN_SOURCES.stallSeconds * 1000
// Bounded timeout after 100% progress for local verification, rename, or differential fallback.
const FINALIZE_STALL_MS = 60_000
// Grace period for electron-updater to settle after cancellation before breaking out of a hung wait.
const CANCEL_SETTLE_GRACE_MS = 5_000
const RELEASE_NOTES_TIMEOUT_MS = 15_000
const RELEASE_NOTES_SIGNATURE_MAX_BYTES = 4096
/** Conditional GitHub API revalidation window for cached API responses carrying an ETag. */
const RELEASE_NOTES_REVALIDATE_MS = 24 * 60 * 60 * 1000
const RELEASE_NOTES_UTF8 = new TextDecoder('utf-8', { fatal: false })

function manifestFileName(platform: Platform, arch: string): string {
  if (platform === 'darwin') return 'latest-mac.yml'
  if (platform === 'win32') return 'latest.yml'
  return arch === 'arm64' ? 'latest-linux-arm64.yml' : 'latest-linux.yml'
}

class GitHubReleaseNotesError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'GitHubReleaseNotesError'
  }
}

export type { ReleaseNotesRequestOptions }

function looksLikeHtmlFragment(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('<')) return false
  // Bilingual GitHub release bodies frequently contain `<details>` while remaining Markdown.
  if (/^<details\b/i.test(trimmed)) return false
  return /^<(?:h[1-6]|ul|ol|li|p|div|section)\b/i.test(trimmed)
}

function extractRawReleaseNotes(notes: unknown): string | null {
  const text =
    typeof notes === 'string'
      ? notes
      : Array.isArray(notes)
        ? notes
            .map((entry) =>
              typeof entry === 'object' &&
              entry !== null &&
              typeof (entry as { note?: unknown }).note === 'string'
                ? (entry as { note: string }).note
                : '',
            )
            .filter((part) => part.trim().length > 0)
            .join('\n\n')
        : ''
  const trimmed = text.trim()
  if (!trimmed || looksLikeHtmlFragment(trimmed)) return null
  return trimmed
}

function isAbortTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || error.name === 'AbortError'
}

/** Subset of electron-updater's NsisUpdater internals read on Windows for host confirmation flow. */
interface NsisUpdaterInternals {
  installerPath?: string | null
  installDirectory?: string | null
  downloadedUpdateHelper?: {
    file?: string | null
    packageFile?: string | null
    downloadedFileInfo?: { isAdminRightsRequired?: boolean } | null
  } | null
}

/** Subset of electron-updater's AppUpdater internals cleared only if a cancelled download hangs. */
interface AppUpdaterInternals {
  downloadPromise?: Promise<string[]> | null
}

export interface DownloadProgressSample {
  total?: number
  delta?: number
  transferred?: number
  percent?: number
}

/**
 * Tracks monotonic byte progress for a single download attempt so duplicate zero-advance ticks do
 * not reset the stall watchdog indefinitely, while resetting cleanly if differential download falls
 * back to a full stream with a different total byte count.
 */
export class DownloadProgressTracker {
  private lastTotal: number | null = null
  private maxTransferred = 0
  private maxPercent = 0

  record(progress: DownloadProgressSample): { advanced: boolean; completed: boolean } {
    const total =
      typeof progress.total === 'number' && Number.isFinite(progress.total) && progress.total > 0
        ? progress.total
        : null
    const transferred =
      typeof progress.transferred === 'number' &&
      Number.isFinite(progress.transferred) &&
      progress.transferred >= 0
        ? progress.transferred
        : null
    const percent =
      typeof progress.percent === 'number' &&
      Number.isFinite(progress.percent) &&
      progress.percent >= 0
        ? progress.percent
        : null
    const delta =
      typeof progress.delta === 'number' && Number.isFinite(progress.delta) ? progress.delta : null

    if (total !== null) {
      if (this.lastTotal !== null && total !== this.lastTotal) {
        this.maxTransferred = 0
        this.maxPercent = 0
      }
      this.lastTotal = total
    }

    let advanced = false
    if (transferred !== null) {
      if (transferred > this.maxTransferred && (delta === null || delta >= 0)) {
        this.maxTransferred = transferred
        if (percent !== null && percent > this.maxPercent) {
          this.maxPercent = percent
        }
        advanced = true
      }
    } else if (percent !== null) {
      if (percent > this.maxPercent && (delta === null || delta > 0)) {
        this.maxPercent = percent
        advanced = true
      }
    }

    const completed =
      (percent !== null && percent >= 100) ||
      (total !== null && transferred !== null && transferred >= total)
    return { advanced, completed }
  }
}

type DownloadAttemptResult =
  { ok: true } | { ok: false; error: unknown; stalled: boolean; left: boolean; downloaded: boolean }

type BaseUpdateStatus = Pick<
  UpdateStatus,
  'state' | 'mode' | 'readOnly' | 'current' | 'updatedFrom' | 'dismissed' | 'restartWhenIdle'
>

export interface UpdaterDeps {
  appState: AppStateStore
  settings(): SettingsFile
  /**
   * Restarts through the quit flow, which asks about running work unless `confirmed`, and then
   * calls `installNow`. `resumeAfterUpdate` marks an immediate user-initiated update restart whose
   * interrupted sessions should resume after relaunch. False when another quit or restart is in
   * progress.
   */
  requestRestart(
    confirmed: boolean,
    resumeAfterUpdate?: boolean,
    options?: QuitRequestOptions,
  ): boolean
  /** Clears any staged update-resume record if installing the update is skipped or fails. */
  clearUpdateResume?(): Promise<void>
  /** How many sessions are working in a way a restart can wait for. */
  waitableSessions(): Promise<number>
  /** How many terminals currently have a foreground command running. */
  busyTerminals?(): Promise<number>
  /** Moves the app through the quit flow, which confirms and then calls `moveNow`. */
  requestMove(options?: QuitRequestOptions): void
  /** Resolves a pending update timing confirmation in QuitFlow. */
  respondUpdateConfirmation?(
    requestId: string,
    action: UpdateConfirmationAction,
    by: 'local' | 'remote',
  ): boolean
  /** Cancels a pending update timing confirmation in QuitFlow (for example when device access is revoked). */
  cancelPendingUpdateConfirmation?(requestId: string, code?: UpdateOutcomeCode): boolean
  /** Waits until connected remote devices have received prior `updates.changed` broadcasts. */
  flushRemoteEvents?(): Promise<void>
  /** Test seam for Windows NSIS installer execution and UAC confirmation handling. */
  runWindowsInstaller?: (options: WindowsInstallOptions) => Promise<WindowsInstallResult>
  /** Proxy-aware fetch used to load release notes from signed update manifests or GitHub API. */
  fetchReleaseNotes?: (url: string, init: RequestInit) => Promise<Response>
  /** Path to the persisted per-version release notes cache file; defaults to userData. */
  releaseNotesCachePath?: string
  /** Test seam for wall-clock time; defaults to `Date.now`. */
  now?: () => number
  /** Test seam for host platform; defaults to `process.platform`. */
  platform?: Platform
  /** Test seam for host architecture; defaults to `process.arch`. */
  arch?: string
  /** The status changed, which the windows hear too. */
  changed?(status: UpdateStatus): void
}

/**
 * Checks Kettu's download service and GitHub's releases through electron-updater, which loads only
 * after the window shows.
 */
export class Updater {
  private status: UpdateStatus
  private readonly mode: UpdateMode
  private readonly platform: Platform
  private readonly arch: string
  private readonly now: () => number
  private updater: Promise<AppUpdater> | null = null
  /** Resolved electron-updater instance, so shutdown hooks can update it synchronously. */
  private loadedUpdater: AppUpdater | null = null
  private manual = false
  private lastCheckedAt: number | null = null
  private lastAvailable: string | null = null
  private lastFiles: readonly UpdateFileInfo[] = []
  /** The sources of the last check that found an update; a download moves along them. */
  private run: SourceRun | null = null
  /** Stops the download attempt on a source other than GitHub, while one runs. */
  private leaveSource: (() => void) | null = null
  /** The provider's way to download one file, once electron-updater has loaded. */
  private downloadFile: DownloadFile | null = null
  private checking: Promise<void> | null = null
  private started = false
  private errorEvents = 0
  private startedBy: StartedBy = 'auto'
  /** Set once electron-updater has loaded. */
  private Token: typeof CancellationToken | null = null
  /** While a download runs, its failures are reported once no source is left to move on to. */
  private downloadActive = false
  /** Stops the download the user started with Update. */
  private cancellation: CancellationToken | null = null
  private shuttingDown = false
  /** Set once the app is known to run from a read-only volume, where Update moves it first. */
  private readOnly = false
  private readonly located: Promise<void>
  /** The version of an Update that moved the app, which this launch carries on with. */
  private afterMove: string | null
  /** The next look while a restart waits for sessions or busy terminals to finish. */
  private waitTimer: ReturnType<typeof setTimeout> | null = null
  /** Counts each wait and each end of one, so a look an earlier wait started stops. */
  private waitRun = 0
  /** True while an idle-wait polling loop (`restartWhenIdle`) is actively running. */
  private waitingForIdle = false
  /** Request id whose `whenIdle` confirmation transitioned synchronously before QuitFlow resumed. */
  private pendingWhenIdleRequestId: string | null = null
  /** Request id whose pre-handoff `whenIdle` transition was cancelled before QuitFlow resumed. */
  private cancelledWhenIdleRequestId: string | null = null
  /** Looks in a row that found no session or terminal to wait for. */
  private idlePolls = 0
  /**
   * macOS: Squirrel.Mac preparing the update just downloaded. Until it has, a restart would install
   * the update it prepared before, as electron-updater only knows that one was prepared.
   */
  private squirrelPreparing: Promise<void> | null = null
  /** Active or most recently settled request id for remote/local update tracking. */
  private activeRequestId: string | null = null
  /** Initiator of the current or most recent update operation. */
  private activeInitiator: UpdateInitiator | null = null
  /** True right after an update or restart request is accepted before the next state arrives. */
  private acceptedPhase = false
  /** Pending timing confirmation while QuitFlow waits for a choice. */
  private confirmation: UpdateConfirmationRequest | null = null
  /** Pending native OS confirmation on Windows (UAC/SmartScreen) or macOS (Applications move). */
  private hostConfirmation: UpdateHostConfirmation | null = null
  /** True once the host is stopping and handing off to the installer to restart. */
  private restartingPhase = false
  /** Most recent terminal cancellation or failure outcome until superseded by a new operation. */
  private outcome: UpdateOutcome | null = null
  /** Source of an in-flight manual download cancellation. */
  private cancelSource: 'local' | 'remote' = 'local'
  /** Set on Windows when `prepareRestartForInstall` already launched the installer after confirmation. */
  private alreadyLaunchedInstaller = false
  /** Persistent bounded LRU cache of release notes keyed by normalized semver version. */
  private readonly releaseNotesCache: ReleaseNotesCache
  /** In-flight release notes requests deduplicated by normalized semver version. */
  private readonly releaseNotesPending = new Map<string, Promise<ReleaseNotes>>()

  constructor(private readonly deps: UpdaterDeps) {
    const current = app.getVersion()
    const { lastRunVersion, dismissedUpdate, updateAfterMove } = deps.appState.get()
    this.platform = deps.platform ?? process.platform
    this.arch = deps.arch ?? process.arch
    this.now = deps.now ?? (() => Date.now())
    this.releaseNotesCache = new ReleaseNotesCache(
      deps.releaseNotesCachePath ?? join(app.getPath('userData'), RELEASE_NOTES_CACHE_FILE),
      { now: this.now, log },
    )
    this.mode = updateMode(this.platform, import.meta.env.MAIN_VITE_UPDATE_MODE)
    this.status = this.compose({
      state: offReason(app.isPackaged, this.platform, process.env) ?? {
        kind: 'idle',
        checkedAt: null,
      },
      mode: this.mode,
      readOnly: false,
      current,
      updatedFrom: updatedFrom(lastRunVersion, current),
      dismissed: dismissedUpdate,
      restartWhenIdle: null,
    })
    this.afterMove = updateAfterMove
    deps.appState.update({ lastRunVersion: current, updateAfterMove: null })
    this.located = this.locate()
  }

  getStatus(): UpdateStatus {
    return this.status
  }

  /** Version currently downloaded or available, for confirmation metadata. */
  targetVersion(): string | null {
    const { state } = this.status
    if (
      state.kind === 'ready' ||
      state.kind === 'available' ||
      state.kind === 'downloading' ||
      state.kind === 'moving'
    ) {
      return state.version
    }
    return this.lastAvailable
  }

  /** Schedules the first check 30 s from now and then one every hour. */
  start(): void {
    if (this.started || this.status.state.kind === 'off') return
    this.started = true
    log.info(`Updates in ${this.mode} mode`)
    void cleanupStaleUpdateCache({
      platform: this.platform,
      currentVersion: this.status.current,
      dmgFolder: join(app.getPath('userData'), 'updates'),
      log,
    })
    if (this.afterMove) void this.continueAfterMove()
    setTimeout(() => {
      void this.automaticCheck()
      setInterval(() => void this.automaticCheck(), CHECK_INTERVAL_MS).unref()
    }, FIRST_CHECK_MS).unref()
  }

  /**
   * A check the user asked for; its errors are shown, except while an update is ready, which a
   * failed check leaves as it was. Resolves once it has finished.
   */
  async check(): Promise<UpdateStatus> {
    const { kind } = this.status.state
    if (kind === 'off' || kind === 'moving') return this.status
    if (kind === 'downloading' && this.downloadActive) return this.status
    this.outcome = null
    await this.runCheck(true)
    return this.status
  }

  /** Update: downloads the update found, then restarts once it is ready. */
  async download(initiator: UpdateInitiator = LOCAL_UPDATE_INITIATOR): Promise<void> {
    const { run } = this.beginDownload(initiator)
    if (run) await run
  }

  /**
   * Remote Update entry point: synchronously validates, records the accepted request and starts
   * downloading or moving without racing on async status waiters, returning the updated status.
   */
  startRemoteDownload(initiator: UpdateInitiator): UpdateStatus {
    if (this.status.state.kind === 'downloading' && this.downloadActive) return this.status
    const { run } = this.beginDownload(initiator)
    run?.catch(() => undefined)
    return this.status
  }

  private beginDownload(initiator: UpdateInitiator): { run: Promise<void> | null } {
    const off = this.status.state
    if (off.kind === 'off') {
      throw new Error(
        off.reason === 'development' ? t('updater.offDevelopment') : t('updater.offPackageManager'),
      )
    }
    const { state } = this.status
    const version =
      state.kind === 'available'
        ? state.version
        : state.kind === 'error' && !state.move && !this.readOnly && this.lastAvailable
          ? this.lastAvailable
          : null
    if (!version) throw new Error(t('updater.nothingToDownload'))
    const requestId = randomUUID()
    this.activeRequestId = requestId
    this.activeInitiator = initiator
    this.outcome = null
    this.acceptedPhase = true
    this.publish()
    if (this.readOnly) {
      this.deps.requestMove(initiator.kind === 'remote' ? { initiator, requestId } : undefined)
      return { run: null }
    }
    this.manual = true
    return { run: this.startDownload(version, 'user') }
  }

  /**
   * The first step of Update on a read-only volume, once the quit flow has asked: moves the app
   * to /Applications, after which the flow quits and Electron opens the copy. False when the app
   * stays where it is, with the update on offer or the failure in the state.
   */
  async moveNow(): Promise<boolean> {
    const { state } = this.status
    if (state.kind !== 'available') return false
    // Electron would return true without moving or quitting, and the flow would quit for nothing.
    if (app.isInApplicationsFolder()) {
      this.moveFailed(
        t('updater.readOnlyVolume'),
        'The app is in an Applications folder on a read-only volume',
      )
      return false
    }
    this.acceptedPhase = false
    this.hostConfirmation = {
      platform: 'darwin',
      kind: 'macos_authorization',
      version: state.version,
      initiator: this.activeInitiator ?? LOCAL_UPDATE_INITIATOR,
      startedAt: Date.now(),
    }
    this.dispatch({ type: 'moving', version: state.version })
    await this.deps.flushRemoteEvents?.()
    this.deps.appState.update({ updateAfterMove: state.version })
    await new Promise((done) => setTimeout(done, MOVE_PAINT_MS))
    let moved: boolean
    try {
      moved = app.moveToApplicationsFolder()
    } catch (error) {
      if (!moveCancelled(error)) {
        this.hostConfirmation = null
        this.deps.appState.update({ updateAfterMove: null })
        this.moveFailed(errorMessage(error))
        return false
      }
      moved = false
    }
    this.hostConfirmation = null
    if (moved) {
      this.restartingPhase = true
      this.publish()
      await this.deps.flushRemoteEvents?.()
      return true
    }
    log.info('Moving the app to /Applications was cancelled')
    this.deps.appState.update({ updateAfterMove: null })
    this.outcome = {
      kind: 'cancelled',
      code: 'host_confirmation_cancelled',
      requestId: this.activeRequestId,
      by: 'host',
      at: Date.now(),
    }
    this.dispatch({ type: 'move-cancelled' })
    return false
  }

  /**
   * Stops a running download, a pending timing confirmation, or an idle wait, returning the
   * resulting status.
   */
  cancel(by: 'local' | 'remote' = 'local'): UpdateStatus {
    if (this.status.state.kind === 'downloading') {
      this.cancelSource = by
      this.cancellation?.cancel()
      return this.status
    }
    if (this.confirmation) {
      const pending = this.confirmation
      const answered =
        this.deps.respondUpdateConfirmation?.(pending.requestId, 'cancel', by) ?? false
      if (answered) {
        this.handleUpdateCancelled({
          requestId: pending.requestId,
          by,
          code: 'user_cancelled',
        })
      }
      return this.status
    }
    if (this.status.restartWhenIdle) {
      this.cancelRestartWhenIdle(by)
      return this.status
    }
    return this.status
  }

  restart(initiator: UpdateInitiator = LOCAL_UPDATE_INITIATOR): UpdateStatus {
    if (this.status.state.kind !== 'ready') throw new Error(t('updater.nothingReady'))
    if (this.confirmation || this.hostConfirmation || this.restartingPhase) {
      return this.status
    }
    this.stopWaiting(false)
    const requestId = randomUUID()
    this.activeRequestId = requestId
    this.activeInitiator = initiator
    this.outcome = null
    this.acceptedPhase = true
    this.publish()
    const started =
      initiator.kind === 'remote'
        ? this.deps.requestRestart(false, true, { initiator, requestId })
        : this.deps.requestRestart(false, true)
    if (!started) {
      this.acceptedPhase = false
      this.outcome = {
        kind: 'failed',
        code: 'restart_failed',
        message: 'Another quit or restart is already in progress',
        requestId,
        by: 'host',
        at: Date.now(),
      }
      this.publish()
    }
    return this.status
  }

  /** Responds to an active timing confirmation request (`now`, `whenIdle`, or `cancel`). */
  confirm(
    requestId: string,
    action: UpdateConfirmationAction,
    initiator: UpdateInitiator,
  ): UpdateStatus {
    const pending = this.confirmation
    if (!pending || pending.requestId !== requestId) {
      throw new Error('No matching pending update confirmation')
    }
    if (!pending.choices.includes(action)) {
      throw new Error(`Action "${action}" is not allowed for this update confirmation`)
    }
    const answered =
      this.deps.respondUpdateConfirmation?.(requestId, action, initiator.kind) ?? false
    if (!answered) {
      throw new Error('No matching pending update confirmation')
    }
    // Clear the consumed confirmation and reflect the post-confirmation transition synchronously
    // so the RPC reply never returns a stale `awaiting_confirmation` snapshot for a handled request.
    this.confirmation = null
    if (action === 'now') {
      // Keep the transition smooth (awaiting_confirmation -> accepted -> restarting) without flashing back to ready.
      this.acceptedPhase = true
      this.outcome = null
      this.publish()
    } else if (action === 'whenIdle') {
      this.acceptedPhase = false
      this.outcome = null
      this.activeInitiator = pending.initiator
      this.activeRequestId = pending.requestId
      if (this.status.state.kind === 'ready') {
        this.pendingWhenIdleRequestId = pending.requestId
        this.cancelledWhenIdleRequestId = null
        this.publish({
          ...this.status,
          restartWhenIdle: waitBusyOf(pending.busy),
        })
      } else {
        this.publish()
      }
    } else {
      this.handleUpdateCancelled({
        requestId: pending.requestId,
        by: initiator.kind,
        code: 'user_cancelled',
      })
    }
    return this.status
  }

  /** Cancels a pending remote confirmation if the initiating device lost access. */
  revokeRemoteDevice(deviceId: string): void {
    const pending = this.confirmation
    if (pending && pending.initiator.kind === 'remote' && pending.initiator.deviceId === deviceId) {
      const cancelled =
        this.deps.cancelPendingUpdateConfirmation?.(pending.requestId, 'permission_revoked') ??
        false
      if (cancelled) {
        this.handleUpdateCancelled({
          requestId: pending.requestId,
          by: 'host',
          code: 'permission_revoked',
        })
      }
    }
  }

  /** Called by QuitFlow when a timing confirmation opens or clears. */
  handleUpdateConfirmation(confirmation: UpdateConfirmationRequest | null): void {
    if (confirmation) {
      this.acceptedPhase = false
      this.outcome = null
      this.pendingWhenIdleRequestId = null
      this.confirmation = confirmation
      this.activeRequestId = confirmation.requestId
      this.activeInitiator = confirmation.initiator
      this.publish()
      return
    }
    if (!this.confirmation) return
    this.confirmation = null
    this.publish()
  }

  /** Called by QuitFlow when an update confirmation is cancelled. */
  handleUpdateCancelled(info: {
    requestId: string | null
    by: 'local' | 'remote' | 'host'
    code: UpdateOutcomeCode
  }): void {
    const targetRequestId = info.requestId ?? this.activeRequestId
    if (
      !this.acceptedPhase &&
      !this.confirmation &&
      !this.hostConfirmation &&
      !this.restartingPhase &&
      this.outcome?.kind === 'cancelled' &&
      this.outcome.code === info.code &&
      this.outcome.by === info.by &&
      this.outcome.requestId === targetRequestId
    ) {
      return
    }
    this.acceptedPhase = false
    this.confirmation = null
    this.hostConfirmation = null
    this.restartingPhase = false
    this.outcome = {
      kind: 'cancelled',
      code: info.code,
      requestId: targetRequestId,
      by: info.by,
      at: Date.now(),
    }
    this.publish()
  }

  /**
   * Called by QuitFlow right before `shutDown()` so remote clients receive the restarting state
   * (or Windows native host confirmation state and outcome) while the connection is still alive.
   */
  async prepareRestartForInstall(info: {
    requestId: string | null
    initiator: UpdateInitiator
    onInstallerLaunched?: () => void
  }): Promise<UpdateRestartPrepareResult> {
    this.acceptedPhase = false
    this.confirmation = null
    this.stopWaiting(false)
    this.alreadyLaunchedInstaller = false
    if (this.shuttingDown) return 'proceed'

    if (this.platform === 'win32') {
      const updater = this.loadedUpdater ?? (await this.load().catch(() => null))
      const nsis = updater as (AppUpdater & NsisUpdaterInternals) | null
      const installerPath = nsis?.installerPath ?? nsis?.downloadedUpdateHelper?.file ?? null
      if (installerPath) {
        const isAdminRightsRequired =
          nsis?.downloadedUpdateHelper?.downloadedFileInfo?.isAdminRightsRequired === true
        const runner = this.deps.runWindowsInstaller ?? runWindowsInstaller
        const version = this.targetVersion()
        const result = await runner({
          installerPath,
          isSilent: true,
          isForceRunAfter: true,
          isAdminRightsRequired,
          installDirectory: nsis?.installDirectory ?? null,
          packagePath: nsis?.downloadedUpdateHelper?.packageFile ?? null,
          execPath: process.execPath,
          resourcesPath: process.resourcesPath,
          onAwaitingHostConfirmation: async () => {
            this.hostConfirmation = {
              platform: 'win32',
              kind: 'windows_system',
              version,
              initiator: info.initiator,
              startedAt: Date.now(),
            }
            this.publish()
            await this.deps.flushRemoteEvents?.()
          },
        })
        this.hostConfirmation = null
        if (result.kind === 'launched') {
          if (updater) updater.autoInstallOnAppQuit = false
          this.alreadyLaunchedInstaller = true
          // Clear the running marker before awaiting remote flush or host shutdown, since the
          // spawned NSIS installer can terminate this process at any moment.
          info.onInstallerLaunched?.()
          log.info('Windows update installer launched', {
            version,
            elevated: result.elevated,
          })
          this.restartingPhase = true
          this.publish()
          await this.deps.flushRemoteEvents?.()
          return 'launched'
        }
        log.warn(`Windows update installer did not launch: ${result.message}`, {
          version,
          code: result.code,
        })
        this.restartingPhase = false
        this.outcome = {
          kind: result.kind === 'cancelled' ? 'cancelled' : 'failed',
          code: result.code,
          message: result.message,
          requestId: info.requestId ?? this.activeRequestId,
          by: 'host',
          at: Date.now(),
        }
        this.publish()
        return 'aborted'
      }
    }

    this.restartingPhase = true
    this.publish()
    await this.deps.flushRemoteEvents?.()
    return 'proceed'
  }

  /** Restart now, from the update dialog, which already showed the work it stops. */
  restartConfirmed(): void {
    if (this.status.state.kind !== 'ready') throw new Error(t('updater.nothingReady'))
    this.stopWaiting(false)
    this.activeRequestId = randomUUID()
    this.activeInitiator = LOCAL_UPDATE_INITIATOR
    this.outcome = null
    this.acceptedPhase = true
    this.publish()
    this.deps.requestRestart(true, true)
  }

  /**
   * Restarts into the update by itself once no session or terminal works in a way that ends by
   * itself, as the user chose; a newer update downloading then is waited for too.
   */
  async restartWhenIdle(
    initiator?: UpdateInitiator,
    requestId?: string,
    initialBusy?: UpdateBusySummary,
  ): Promise<void> {
    if (this.status.state.kind !== 'ready') throw new Error(t('updater.nothingReady'))
    if (requestId && this.cancelledWhenIdleRequestId === requestId) {
      this.cancelledWhenIdleRequestId = null
      return
    }
    if (this.waitingForIdle) return
    log.info('The restart to update waits for the running work to finish')
    this.waitingForIdle = true
    this.pendingWhenIdleRequestId = null
    this.acceptedPhase = false
    this.confirmation = null
    this.outcome = null
    if (initiator) this.activeInitiator = initiator
    if (requestId) this.activeRequestId = requestId
    if (initialBusy) {
      const nextWait = waitBusyOf(initialBusy)
      const currentWait = this.status.restartWhenIdle
      if (
        this.status.phase !== 'waiting_for_idle' ||
        currentWait?.sessions !== nextWait.sessions ||
        (currentWait?.terminals ?? 0) !== (nextWait.terminals ?? 0)
      ) {
        this.publish({
          ...this.status,
          restartWhenIdle: nextWait,
        })
      }
    }
    const run = ++this.waitRun
    this.idlePolls = 0
    await this.lookForIdle(run)
  }

  /** Stops waiting to restart; the update stays ready. */
  cancelRestartWhenIdle(by: 'local' | 'remote' = 'local'): void {
    const wasWaiting = this.status.restartWhenIdle !== null
    if (wasWaiting) log.info('The restart to update no longer waits')
    // Also before the first look has answered, when nothing shows the wait yet.
    this.stopWaiting(false)
    if (wasWaiting) {
      this.outcome = {
        kind: 'cancelled',
        code: 'user_cancelled',
        requestId: this.activeRequestId,
        by,
        at: Date.now(),
      }
      this.publish()
    }
  }

  private stopWaiting(publishNow = true): void {
    this.waitRun++
    this.waitingForIdle = false
    if (this.pendingWhenIdleRequestId) {
      this.cancelledWhenIdleRequestId = this.pendingWhenIdleRequestId
      this.pendingWhenIdleRequestId = null
    }
    if (this.waitTimer) clearTimeout(this.waitTimer)
    this.waitTimer = null
    this.idlePolls = 0
    if (this.status.restartWhenIdle) {
      this.status = this.compose({ ...this.status, restartWhenIdle: null })
      if (publishNow) this.emitStatus(this.status)
    }
  }

  private async lookForIdle(run: number): Promise<void> {
    this.waitTimer = null
    const [sessions, terminals] = await Promise.all([
      this.deps.waitableSessions(),
      this.deps.busyTerminals ? this.deps.busyTerminals() : Promise.resolve(0),
    ])
    // Cancelled, or restarted now, while the hosts answered.
    if (run !== this.waitRun) return
    const { kind } = this.status.state
    if (kind !== 'ready' && kind !== 'downloading') {
      log.info(`The restart to update no longer waits: the update is ${kind}`)
      this.stopWaiting()
      return
    }
    const currentWait = this.status.restartWhenIdle
    if (currentWait?.sessions !== sessions || (currentWait?.terminals ?? 0) !== terminals) {
      this.publish({
        ...this.status,
        restartWhenIdle: terminals > 0 ? { sessions, terminals } : { sessions },
      })
    }
    const idle = sessions === 0 && terminals === 0 && kind === 'ready' && !this.squirrelPreparing
    this.idlePolls = idle ? this.idlePolls + 1 : 0
    if (this.idlePolls >= IDLE_POLLS) {
      // Wait-for-idle restarts only once running work finishes, so it never schedules post-update resume.
      const initiator = this.activeInitiator
      const requestId = randomUUID()
      const started =
        initiator?.kind === 'remote'
          ? this.deps.requestRestart(true, false, { initiator, requestId })
          : this.deps.requestRestart(true, false)
      if (started) {
        log.info('The running work finished: restarting to update')
        if (!this.confirmation) {
          this.activeRequestId = requestId
          this.acceptedPhase = true
        }
        this.stopWaiting(false)
        this.publish()
        return
      }
      log.info('Another quit or restart is in progress; the restart to update waits on')
    }
    this.waitTimer = setTimeout(() => void this.lookForIdle(run), WAIT_POLL_MS)
    this.waitTimer.unref()
  }

  dismiss(): void {
    const target = dismissTarget(this.status)
    if (!target || target === this.status.dismissed) return
    this.deps.appState.update({ dismissedUpdate: target })
    this.publish({ ...this.status, dismissed: target })
  }

  /** Flushes any pending persistent updater metadata (such as cached release notes) to disk. */
  async flush(): Promise<void> {
    await this.releaseNotesCache.flush()
  }

  /**
   * Returns Markdown release notes for `rawVersion`: serves from the persisted per-version cache
   * first, falls back to signed update manifests on configured mirrors when allowed, then queries
   * GitHub Releases API with conditional `If-None-Match` ETag support, and degrades gracefully to
   * signed release manifests or cached notes if GitHub rate-limits or is unreachable.
   */
  async releaseNotes(
    rawVersion: unknown,
    options?: ReleaseNotesRequestOptions,
  ): Promise<ReleaseNotes> {
    const version = normalizeReleaseVersion(rawVersion)
    if (!version) throw new Error(t('updater.invalidVersion'))

    const revalidate = options?.revalidate === true
    const hot = this.releaseNotesCache.getSync(version)
    if (hot && !revalidate && !this.shouldRevalidateReleaseNotes(hot)) {
      return toReleaseNotes(hot)
    }

    const pending = this.releaseNotesPending.get(version)
    if (pending) return pending

    const request = this.resolveReleaseNotes(version, revalidate).finally(() => {
      if (this.releaseNotesPending.get(version) === request) {
        this.releaseNotesPending.delete(version)
      }
    })
    this.releaseNotesPending.set(version, request)
    return request
  }

  private shouldRevalidateReleaseNotes(entry: CachedReleaseNotesEntry): boolean {
    return this.now() - entry.updatedAt >= RELEASE_NOTES_REVALIDATE_MS
  }

  private async resolveReleaseNotes(version: string, revalidate: boolean): Promise<ReleaseNotes> {
    const cached = await this.releaseNotesCache.get(version)
    if (cached && !revalidate && !this.shouldRevalidateReleaseNotes(cached)) {
      return toReleaseNotes(cached)
    }
    return this.loadReleaseNotes(version, cached, revalidate)
  }

  private async loadReleaseNotes(
    version: string,
    cached: CachedReleaseNotesEntry | undefined,
    noCache: boolean,
  ): Promise<ReleaseNotes> {
    if (cached) {
      try {
        return await this.fetchGitHubReleaseNotes(version, cached, noCache)
      } catch (error) {
        log.warn(
          `Could not revalidate release notes for v${version}; using cached copy: ${errorMessage(error)}`,
        )
        return toReleaseNotes(cached)
      }
    }

    if (this.sourceChoice() === 'auto') {
      const mirrorNotes = await this.fetchMirrorManifestReleaseNotes(version, noCache)
      if (mirrorNotes) return mirrorNotes
    }

    try {
      return await this.fetchGitHubReleaseNotes(version, undefined, noCache)
    } catch (error) {
      if (
        error instanceof GitHubReleaseNotesError &&
        (error.status === 403 || error.status === 429)
      ) {
        const fallback = await this.fetchSignedManifestReleaseNotes(
          GITHUB_SOURCE,
          version,
          RELEASE_NOTES_TIMEOUT_MS,
          noCache,
        )
        if (fallback) return fallback
      }
      throw error
    }
  }

  private cacheUpdaterReleaseNotes(
    rawVersion: string,
    rawNotes: unknown,
    releaseDate?: string | null,
  ): void {
    const version = normalizeReleaseVersion(rawVersion)
    if (!version) return
    const body = extractRawReleaseNotes(rawNotes)
    if (!body) return
    const publishedAt = normalizePublishedAt(releaseDate)
    const existing = this.releaseNotesCache.getSync(version)
    if (existing && existing.body.length >= body.length && existing.publishedAt) return
    const sameBody = existing?.body === body
    void this.releaseNotesCache.set({
      version,
      publishedAt: publishedAt ?? existing?.publishedAt ?? null,
      body,
      htmlUrl: existing?.htmlUrl ?? releaseUrl(version),
      etag: sameBody ? (existing?.etag ?? null) : null,
      source: sameBody && existing?.source === 'github' ? 'github' : 'manifest',
    })
  }

  private releaseNotesMirrorSources(): { sources: readonly UpdateSource[]; timeoutMs: number } {
    let list = BUILT_IN_SOURCES
    const signed = this.deps.appState.get().updateSources
    if (signed) {
      const verified = verifySourceList(signed, BUILT_IN_SOURCES.serial)
      if (verified.ok) list = verified.list
    }
    const timeoutMs = Math.min(list.connectTimeoutSeconds * 1000, RELEASE_NOTES_TIMEOUT_MS)
    const sources = list.sources.filter((source) => source.url !== GITHUB_SOURCE.url)
    return { sources, timeoutMs }
  }

  private async fetchMirrorManifestReleaseNotes(
    version: string,
    noCache = false,
  ): Promise<ReleaseNotes | null> {
    const { sources, timeoutMs } = this.releaseNotesMirrorSources()
    for (const source of sources) {
      const notes = await this.fetchSignedManifestReleaseNotes(source, version, timeoutMs, noCache)
      if (notes) return notes
    }
    return null
  }

  private async fetchSignedManifestReleaseNotes(
    source: UpdateSource,
    version: string,
    timeoutMs: number,
    noCache = false,
  ): Promise<ReleaseNotes | null> {
    const name = manifestFileName(this.platform, this.arch)
    const manifestUrl = releaseFileUrl(source, version, name)
    const manifestBytes = await this.fetchSmallBytes(
      manifestUrl,
      RELEASE_NOTES_MAX_BYTES,
      timeoutMs,
      noCache,
    )
    if (!manifestBytes) return null

    const signatureUrl = releaseFileUrl(source, version, `${name}.sig`)
    const signatureBytes = await this.fetchSmallBytes(
      signatureUrl,
      RELEASE_NOTES_SIGNATURE_MAX_BYTES,
      timeoutMs,
    )
    if (!signatureBytes) {
      log.warn(`Missing release signature for ${name} v${version} on ${source.id}`)
      return null
    }
    if (!verifyUpdateFile(name, manifestBytes, signatureBytes)) {
      log.warn(`Rejected invalid signature on ${name} for v${version} from ${source.id}`)
      return null
    }

    let parsed: unknown
    try {
      parsed = parseYaml(RELEASE_NOTES_UTF8.decode(manifestBytes))
    } catch (error) {
      log.warn(`Could not parse ${name} for v${version} from ${source.id}: ${errorMessage(error)}`)
      return null
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (normalizeReleaseVersion(record.version) !== version) {
      log.warn(`Version mismatch in ${name} from ${source.id}: expected ${version}`)
      return null
    }
    const body = extractRawReleaseNotes(record.releaseNotes)
    if (!body) return null

    const entry: ReleaseNotes = {
      version,
      publishedAt: normalizePublishedAt(record.releaseDate),
      body,
      htmlUrl: releaseUrl(version),
    }
    await this.releaseNotesCache.set({
      ...entry,
      etag: null,
      source: 'manifest',
    })
    return entry
  }

  private async fetchSmallBytes(
    url: string,
    maxBytes: number,
    timeoutMs: number,
    noCache = false,
  ): Promise<Buffer | null> {
    const fetcher = this.deps.fetchReleaseNotes ?? ((target, init) => fetch(target, init))
    const headers: Record<string, string> = {
      Accept: '*/*',
      'User-Agent': updaterUserAgent(app.getVersion(), this.platform, this.arch),
    }
    if (noCache) {
      headers['Cache-Control'] = 'no-cache'
      headers['Pragma'] = 'no-cache'
    }
    let response: Response
    try {
      response = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      log.debug(`Could not read ${url}: ${errorMessage(error)}`)
      return null
    }
    if (!response.ok) {
      void response.body?.cancel()
      return null
    }
    try {
      return await readBody(response, maxBytes)
    } catch (error) {
      log.debug(`Could not read body from ${url}: ${errorMessage(error)}`)
      return null
    }
  }

  private async fetchGitHubReleaseNotes(
    version: string,
    cached: CachedReleaseNotesEntry | undefined,
    noCache = false,
  ): Promise<ReleaseNotes> {
    const url = releaseApiUrl(version)
    const fetcher = this.deps.fetchReleaseNotes ?? ((target, init) => fetch(target, init))
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': updaterUserAgent(app.getVersion(), this.platform, this.arch),
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag
    }
    if (noCache) {
      headers['Cache-Control'] = 'no-cache'
      headers['Pragma'] = 'no-cache'
    }

    let response: Response
    try {
      response = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(RELEASE_NOTES_TIMEOUT_MS),
      })
    } catch (error) {
      if (isAbortTimeoutError(error)) {
        log.warn(`Timed out loading release notes for v${version}`)
        throw new GitHubReleaseNotesError(t('updater.releaseNotesTimeout'), undefined, {
          cause: error,
        })
      }
      const reason = errorMessage(error)
      log.warn(`Could not fetch release notes for v${version}: ${reason}`)
      throw new GitHubReleaseNotesError(t('updater.releaseNotesFailed', { reason }), undefined, {
        cause: error,
      })
    }

    if (response.status === 304 && cached) {
      void response.body?.cancel()
      const responseEtag = normalizeEtag(response.headers.get('etag'))
      const updated = await this.releaseNotesCache.touch(version, {
        etag: responseEtag ?? cached.etag,
      })
      return toReleaseNotes(updated ?? cached)
    }

    if (!response.ok) {
      void response.body?.cancel()
      log.warn(`GitHub release notes for v${version} answered HTTP ${response.status}`)
      if (response.status === 404) {
        throw new GitHubReleaseNotesError(
          t('updater.releaseNotesNotFound', { version }),
          response.status,
        )
      }
      if (response.status === 403 || response.status === 429) {
        throw new GitHubReleaseNotesError(
          t('updater.releaseNotesRateLimited', { status: response.status }),
          response.status,
        )
      }
      throw new GitHubReleaseNotesError(
        t('updater.releaseNotesHttpError', { status: response.status }),
        response.status,
      )
    }

    let bytes: Buffer | null
    try {
      bytes = await readBody(response, RELEASE_NOTES_MAX_BYTES)
    } catch (error) {
      if (isAbortTimeoutError(error)) {
        throw new GitHubReleaseNotesError(t('updater.releaseNotesTimeout'), undefined, {
          cause: error,
        })
      }
      const reason = errorMessage(error)
      log.warn(`Could not read release notes body for v${version}: ${reason}`)
      throw new GitHubReleaseNotesError(t('updater.releaseNotesFailed', { reason }), undefined, {
        cause: error,
      })
    }
    if (!bytes) {
      log.warn(`Release notes response for v${version} exceeded ${RELEASE_NOTES_MAX_BYTES} bytes`)
      throw new GitHubReleaseNotesError(t('updater.releaseNotesTooLarge'))
    }

    let payload: unknown
    try {
      payload = JSON.parse(RELEASE_NOTES_UTF8.decode(bytes))
    } catch (error) {
      log.warn(`Invalid JSON in release notes response for v${version}`)
      throw new GitHubReleaseNotesError(t('updater.releaseNotesInvalid'), undefined, {
        cause: error,
      })
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new GitHubReleaseNotesError(t('updater.releaseNotesInvalid'))
    }
    const record = payload as Record<string, unknown>
    const rawBody = typeof record.body === 'string' ? record.body.trim() : ''
    const publishedAt = normalizePublishedAt(record.published_at)
    const etag = normalizeEtag(response.headers.get('etag'))
    const entry: ReleaseNotes = {
      version,
      publishedAt,
      body: rawBody,
      htmlUrl: safeReleaseHtmlUrl(record.html_url, version),
    }
    await this.releaseNotesCache.set({
      ...entry,
      etag,
      source: 'github',
    })
    return entry
  }

  /** The last step of a restart to update, after the hosts stopped and files were flushed. */
  async installNow(): Promise<void> {
    if (this.shuttingDown) {
      log.info('System shutdown: skipping update install')
      await this.deps.clearUpdateResume?.()
      app.quit()
      return
    }
    if (this.alreadyLaunchedInstaller) {
      app.quit()
      return
    }
    let updater: AppUpdater
    try {
      updater = await this.load()
    } catch (error) {
      this.restartingPhase = false
      this.outcome = {
        kind: 'failed',
        code: 'install_failed',
        message: errorMessage(error),
        requestId: this.activeRequestId,
        by: 'host',
        at: Date.now(),
      }
      this.publish()
      await this.deps.clearUpdateResume?.()
      throw error
    }
    if (this.shuttingDown) {
      log.info('System shutdown: skipping update install')
      await this.deps.clearUpdateResume?.()
      app.quit()
      return
    }
    if (this.squirrelPreparing) {
      log.info('Waiting for Squirrel.Mac to prepare the update before restarting')
      await this.squirrelPreparing
    }
    await this.flush()
    try {
      // Silent, and start the new version afterwards.
      updater.quitAndInstall(true, true)
    } catch (error) {
      this.restartingPhase = false
      this.outcome = {
        kind: 'failed',
        code: 'install_failed',
        message: errorMessage(error),
        requestId: this.activeRequestId,
        by: 'host',
        at: Date.now(),
      }
      this.publish()
      await this.deps.clearUpdateResume?.()
      throw error
    }
  }

  /** Follows Squirrel.Mac preparing the update just downloaded, which electron-updater asked for. */
  private followSquirrel(version: string): void {
    const preparing = new Promise<void>((done) => {
      const finish = (message: string): void => {
        clearTimeout(timer)
        squirrel.off('update-downloaded', prepared)
        squirrel.off('error', failed)
        log.info(message)
        if (this.squirrelPreparing === preparing) this.squirrelPreparing = null
        done()
      }
      const prepared = (): void => finish(`Squirrel.Mac prepared ${version}`)
      // electron-updater reports the error itself.
      const failed = (): void => finish(`Squirrel.Mac could not prepare ${version}`)
      const timer = setTimeout(
        () => finish(`Squirrel.Mac did not prepare ${version} in ${SQUIRREL_PREPARE_MS / 1000} s`),
        SQUIRREL_PREPARE_MS,
      )
      squirrel.on('update-downloaded', prepared)
      squirrel.on('error', failed)
    })
    this.squirrelPreparing = preparing
  }

  /** The system is shutting down, which could kill an installer halfway. */
  systemShutdown(): void {
    this.shuttingDown = true
    if (this.loadedUpdater) {
      this.loadedUpdater.autoInstallOnAppQuit = false
      log.info('System shutdown: the update installs at the next quit instead')
      return
    }
    if (!this.updater) return
    void this.updater.then((updater) => {
      updater.autoInstallOnAppQuit = false
      log.info('System shutdown: the update installs at the next quit instead')
    })
  }

  settingsChanged(settings: SettingsFile, changed: Set<SettingsSection>): void {
    if (!this.updater) return
    void this.updater.then((updater) => {
      if (changed.has('proxy')) void this.applyProxy(updater, settings)
      if (changed.has('updates') || changed.has('cloud')) this.sourceChanged()
      if (!changed.has('updates')) return
      this.applyInstallOnQuit(updater, settings)
      const { state } = this.status
      if (this.autoDownload(settings) && state.kind === 'available') {
        this.manual = false
        void this.startDownload(state.version, 'auto')
      }
    })
  }

  /** GitHub only, as chosen or because Kettu's services are off on this computer. */
  private sourceChoice(): SourceChoice {
    const { cloud, updates } = this.deps.settings()
    return cloud.enabled ? updates.source : 'github'
  }

  /**
   * Once GitHub only is chosen, an update a check found elsewhere downloads from GitHub, so nothing
   * more goes to another source. Once it is not, a check that GitHub failed runs again.
   */
  private sourceChanged(): void {
    const { state } = this.status
    // A failure on GitHub alone is stale once other sources may be used, so they are asked.
    if (state.kind === 'error' && state.githubUnreachable && this.sourceChoice() === 'auto') {
      void this.check()
      return
    }
    if (this.sourceChoice() !== 'github' || !this.run || this.run.githubOnly) return
    this.run = SourceRun.githubOnly(this.run.stallMs)
    this.leaveSource?.()
  }

  private autoDownload(settings: SettingsFile): boolean {
    const { automatic } = settings.updates
    // A read-only volume could not install it, and the launch after a move downloads as Update.
    return (
      this.mode === 'install' &&
      !this.readOnly &&
      this.afterMove === null &&
      (automatic === 'download' || automatic === 'restart')
    )
  }

  /**
   * electron-updater adds its quit handler when a download finishes, and only while
   * autoInstallOnAppQuit is on, so it stays on until then; a ready update follows the choice.
   */
  private applyInstallOnQuit(updater: AppUpdater, settings: SettingsFile): void {
    const ready = this.status.state.kind === 'ready'
    updater.autoInstallOnAppQuit =
      this.mode === 'install' &&
      !this.readOnly &&
      !this.shuttingDown &&
      (!ready || installOnQuit({ choice: settings.updates.automatic, startedBy: this.startedBy }))
  }

  /**
   * Squirrel.Mac installs nothing into an app on a read-only volume, so this tests what it tests:
   * the volume, not whether the app sits in an Applications folder. An AppImage always runs from
   * a read-only mount, so Linux is never tested.
   */
  private async locate(): Promise<void> {
    if (this.platform !== 'darwin' || this.mode !== 'install') return
    if (this.status.state.kind === 'off') return
    // The bundle holds the executable in Contents/MacOS.
    const bundle = resolve(process.execPath, '..', '..', '..')
    try {
      await access(bundle, constants.W_OK)
    } catch (error) {
      if (!readOnlyVolume(error)) return
      log.info(`${bundle} is on a read-only volume, so Update moves it to /Applications first`)
      this.readOnly = true
      this.publish({ ...this.status, readOnly: true })
    }
  }

  /** The first launch after Update moved the app: carries on with that Update at once. */
  private async continueAfterMove(): Promise<void> {
    await this.located
    if (this.readOnly) {
      log.warn('Still on a read-only volume after moving to /Applications')
      this.afterMove = null
      return
    }
    log.info(`Moved to /Applications to update to ${this.afterMove}`)
    try {
      await this.runCheck(true)
    } finally {
      this.afterMove = null
    }
    // A failed download is in the state and the log, as after any Update.
    if (this.status.state.kind === 'available') await this.download().catch(() => undefined)
  }

  private moveFailed(message: string, logged = message): void {
    log.warn(`Could not move the app to /Applications: ${logged}`)
    this.dispatch({ type: 'move-failed', message })
  }

  private load(): Promise<AppUpdater> {
    this.updater ??= Promise.all([loadAutoUpdater(), import('./update-provider')]).then(
      async ([{ autoUpdater, CancellationToken, Provider }, { sourcesProvider }]) => {
        // Automatic downloads depend on where the app runs.
        await this.located
        this.Token = CancellationToken
        const settings = this.deps.settings()
        const current = app.getVersion()
        guardUpdaterHttpExecutor(autoUpdater, log)
        autoUpdater.logger = {
          info: (message?: unknown) => log.info(String(message)),
          warn: (message?: unknown) => log.warn(String(message)),
          error: (message?: unknown) => log.error(String(message)),
        }
        autoUpdater.setFeedURL({
          provider: 'custom',
          updateProvider: sourcesProvider(Provider, CancellationToken, {
            current,
            userAgent: updaterUserAgent(current, process.platform, process.arch),
            log,
            choice: () => this.sourceChoice(),
            manual: () => this.manual,
            readyVersion: () =>
              this.status.state.kind === 'ready' ? this.status.state.version : null,
            now: this.now,
            cachedList: () => this.deps.appState.get().updateSources,
            saveList: (list) => this.deps.appState.update({ updateSources: list }),
            checked: (run) => {
              this.run = run
            },
            downloadSource: () => this.run?.current ?? null,
            downloader: (download) => {
              this.downloadFile = download
            },
          }),
        })
        autoUpdater.allowPrerelease = false
        autoUpdater.allowDowngrade = false
        // The updater starts downloads itself, so a failed source hands the download on.
        autoUpdater.autoDownload = false
        autoUpdater.disableWebInstaller = true
        this.loadedUpdater = autoUpdater
        this.applyInstallOnQuit(autoUpdater, settings)
        // Releases carry no NSIS blockmap, so the Windows installer always downloads whole.
        autoUpdater.disableDifferentialDownload = this.platform === 'win32'
        autoUpdater.on('checking-for-update', () =>
          this.dispatch({ type: 'checking', manual: this.manual }),
        )
        autoUpdater.on('update-available', (info) => {
          this.cacheUpdaterReleaseNotes(info.version, info.releaseNotes, info.releaseDate)
          if (!this.newerThanReady(info.version)) {
            log.info(`${info.version} is downloaded already and waits for a restart`)
            return
          }
          this.lastAvailable = info.version
          this.lastFiles = info.files
          // An automatic download, which the check starts as it ends, is the updater's own.
          this.startedBy = 'auto'
          this.dispatch({ type: 'available', version: info.version })
          this.applyInstallOnQuit(autoUpdater, this.deps.settings())
        })
        autoUpdater.on('update-not-available', (info) => {
          if (info?.version) {
            this.cacheUpdaterReleaseNotes(info.version, info.releaseNotes, info.releaseDate)
          }
          this.lastAvailable = null
          this.lastCheckedAt = Date.now()
          this.dispatch({ type: 'not-available', at: this.lastCheckedAt })
        })
        autoUpdater.on('download-progress', (progress) =>
          this.dispatch({ type: 'progress', percent: progress.percent }),
        )
        autoUpdater.on('update-downloaded', (info) => {
          this.cacheUpdaterReleaseNotes(info.version, info.releaseNotes, info.releaseDate)
          // electron-updater hands the file to Squirrel.Mac right after this event while
          // autoInstallOnAppQuit is on, which the microtask below may turn off only afterwards.
          if (this.platform === 'darwin' && autoUpdater.autoInstallOnAppQuit) {
            this.followSquirrel(info.version)
          }
          this.dispatch({
            type: 'downloaded',
            version: info.version,
            notes: releaseHighlights(info.releaseNotes),
          })
          // electron-updater adds its quit handler right after this event, so the choice applies
          // once it has.
          queueMicrotask(() => this.applyInstallOnQuit(autoUpdater, this.deps.settings()))
          if (this.startedBy === 'user') {
            const initiator = this.activeInitiator
            const requestId = this.activeRequestId ?? undefined
            this.acceptedPhase = true
            this.publish()
            const started =
              initiator?.kind === 'remote'
                ? this.deps.requestRestart(false, true, { initiator, requestId })
                : this.deps.requestRestart(false, true)
            if (!started) {
              this.acceptedPhase = false
              this.outcome = {
                kind: 'failed',
                code: 'restart_failed',
                message: 'Another quit or restart is already in progress',
                requestId: requestId ?? null,
                by: 'host',
                at: Date.now(),
              }
              this.publish()
            }
          }
        })
        autoUpdater.on('error', (error) => {
          if (this.downloadActive) return
          if (this.checking === null && this.status.state.kind !== 'ready') {
            log.debug(`Ignored late updater error outside active step: ${errorMessage(error)}`)
            return
          }
          this.errorEvents++
          const message = errorMessage(error)
          const said = error instanceof SourcesFailed ? error.log : message
          if (this.checkPastReady()) {
            log.warn(`Checking past the ready update failed: ${said}`)
            return
          }
          log.warn(`${this.manual ? 'Manual' : 'Automatic'} update step failed: ${said}`)
          this.dispatch({
            type: 'error',
            message,
            manual: this.manual,
            githubUnreachable: githubUnreachable(error),
          })
        })
        void this.applyProxy(autoUpdater, settings)
        return autoUpdater
      },
    )
    this.updater.catch((error: unknown) => {
      log.error('Could not load electron-updater', error)
      this.updater = null
    })
    return this.updater
  }

  private async applyProxy(updater: AppUpdater, settings: SettingsFile): Promise<void> {
    try {
      await updater.netSession.setProxy(sessionProxy(settings.proxy))
      await updater.netSession.clearAuthCache?.().catch(() => {})
    } catch (error) {
      log.error('Could not apply the proxy to updates', error)
    }
  }

  private async automaticCheck(): Promise<void> {
    if (this.deps.settings().updates.automatic === 'off') return
    const { kind } = this.status.state
    // A ready update is checked past too, so a newer release replaces it before the restart.
    if (
      (kind === 'downloading' && this.downloadActive) ||
      kind === 'checking' ||
      kind === 'moving'
    ) {
      return
    }
    await this.runCheck(false)
  }

  private runCheck(manual: boolean): Promise<void> {
    if (this.checking) {
      // A manual check during an automatic one takes over its error reporting.
      if (manual) this.manual = true
      return this.checking
    }
    this.manual = manual
    const errorsBefore = this.errorEvents
    let loaded = false
    this.checking = this.load()
      .then((updater) => {
        loaded = true
        return updater.checkForUpdates()
      })
      .then(
        (result) => {
          if (!result?.isUpdateAvailable || !this.autoDownload(this.deps.settings())) {
            // Recover if update-available moved into downloading before autoDownload was turned off.
            if (this.status.state.kind === 'downloading' && !this.downloadActive) {
              this.publish({
                ...this.status,
                state: {
                  kind: 'available',
                  version: this.status.state.version,
                  mode: this.mode,
                },
              })
            }
            return
          }
          if (!this.newerThanReady(result.updateInfo.version)) return
          // The download outlives the check; its failures reach the state on their own.
          void this.startDownload(result.updateInfo.version, 'auto').catch(() => undefined)
        },
        (error: unknown) => {
          const message = errorMessage(error)
          if (!loaded) {
            this.dispatch({ type: 'load-failed', message, manual: this.manual })
          } else if (this.checkPastReady()) {
            if (this.errorEvents === errorsBefore) {
              log.warn(`Checking past the ready update failed: ${message}`)
            }
          } else if (this.errorEvents === errorsBefore) {
            // electron-updater reports its own failures through 'error' as well; anything else
            // has to reach the state here.
            this.dispatch({
              type: 'error',
              message,
              manual: this.manual,
              githubUnreachable: githubUnreachable(error),
            })
          }
        },
      )
      .finally(() => {
        this.checking = null
      })
    return this.checking
  }

  private async startDownload(version: string, startedBy: StartedBy): Promise<void> {
    if (this.downloadActive) return
    this.downloadActive = true
    const { state } = this.status
    // A newer release found while an update waited for its restart replaces it.
    const replaces =
      state.kind === 'ready'
        ? state.version
        : state.kind === 'downloading'
          ? state.replaces
          : undefined
    // Always allocate a cancellation token when available so both manual and automatic downloads
    // can be cancelled cleanly without leaving an uncancelable downloading state behind.
    let token = this.Token ? new this.Token() : null
    this.startedBy = startedBy
    this.cancellation = token
    if (replaces)
      log.info(`Downloading ${version} to replace ${replaces}, which waits for a restart`)
    this.dispatch({ type: 'download-started', version, manual: startedBy === 'user', replaces })
    try {
      const updater = await this.load()
      if (!token && this.Token) {
        token = new this.Token()
        this.cancellation = token
      }
      this.applyInstallOnQuit(updater, this.deps.settings())
      if (this.mode === 'link') await this.downloadDiskImage(token)
      else await this.downloadFromSources(updater, token)
    } catch (error) {
      if (token?.cancelled) {
        this.dispatch({ type: 'download-cancelled' })
        return
      }
      const message = errorMessage(error)
      log.warn(`${this.manual ? 'Manual' : 'Automatic'} update download failed: ${message}`)
      this.dispatch({ type: 'error', message, manual: this.manual })
      if (this.manual) throw new Error(message, { cause: error })
    } finally {
      this.downloadActive = false
      if (this.cancellation === token) this.cancellation = null
      if (token && typeof token.dispose === 'function') token.dispose()
    }
  }

  /**
   * Link mode's Update: downloads the release's disk image from the sources, checks it against the
   * checksum of the signed update file and opens it, so the user drags the app into Applications.
   */
  private async downloadDiskImage(cancellation: CancellationToken | null): Promise<void> {
    const { run, downloadFile, lastAvailable: version } = this
    if (!run || !downloadFile || !version) throw new Error(t('updates.checkFirst'))
    const image = diskImageFor(this.lastFiles, process.arch)
    if (!image) throw new Error(t('updater.noDiskImage'))
    const abort = new AbortController()
    const cancel = (): void => abort.abort()
    cancellation?.once('cancel', cancel)
    let file: string
    try {
      file = await downloadDiskImage({
        run: run.again(),
        version,
        image,
        folder: join(app.getPath('userData'), 'updates'),
        download: downloadFile,
        signal: abort.signal,
        githubOnly: () => this.sourceChoice() === 'github',
        setLeave: (leave) => {
          this.leaveSource = leave
        },
        progress: (percent) => this.dispatch({ type: 'progress', percent }),
        log,
      })
    } finally {
      cancellation?.off('cancel', cancel)
    }
    // Cancel pressed while the file was being checked.
    if (abort.signal.aborted) throw new Error('Download cancelled')
    const failure = await shell.openPath(file)
    if (failure) {
      log.warn(`Could not open ${file}: ${failure}`)
      throw new Error(t('updater.openFailed', { reason: failure }))
    }
    log.info(`Opened ${file}`)
    this.dispatch({ type: 'disk-image-opened' })
  }

  private defaultStallMs(): number {
    const signed = this.deps.appState.get().updateSources
    if (signed) {
      const verified = verifySourceList(signed, BUILT_IN_SOURCES.serial)
      if (verified.ok) return verified.list.stallSeconds * 1000
    }
    return DEFAULT_DOWNLOAD_STALL_MS
  }

  /**
   * Runs one electron-updater download attempt under a monotonic-progress stall watchdog and a
   * bounded cancellation-settle guard so a silent network switch cannot leave the updater stuck.
   */
  private async runDownloadAttempt(
    updater: AppUpdater,
    cancellation: CancellationToken | null,
    stallMs: number,
    options?: {
      onRegisterLeave?: (leave: () => void) => void
    },
  ): Promise<DownloadAttemptResult> {
    const Token = this.Token
    const attempt = Token ? new Token(cancellation ?? undefined) : null
    let stalled = false
    let left = false
    let downloaded = false
    let finalizing = false
    let settled = false
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined
    const tracker = new DownloadProgressTracker()

    const clearTimers = (): void => {
      clearTimeout(stallTimer)
      stallTimer = undefined
      clearTimeout(cancelGraceTimer)
      cancelGraceTimer = undefined
    }

    let forceReject: ((error: Error) => void) | null = null
    let pendingDownload: Promise<string[]> | null = null

    const startCancelGrace = (reason: () => Error): void => {
      if (settled || cancelGraceTimer !== undefined) return
      cancelGraceTimer = setTimeout(() => {
        if (settled) return
        log.warn('Updater download did not settle after cancellation; aborting wait')
        const internals = updater as unknown as AppUpdaterInternals
        if (pendingDownload && internals.downloadPromise === pendingDownload) {
          internals.downloadPromise = null
        }
        forceReject?.(reason())
      }, CANCEL_SETTLE_GRACE_MS)
    }

    const cancelAttempt = (reason: () => Error): void => {
      clearTimeout(stallTimer)
      stallTimer = undefined
      if (attempt && !attempt.cancelled && typeof attempt.cancel === 'function') {
        attempt.cancel()
      }
      startCancelGrace(reason)
    }

    const armWatchdog = (timeoutMs: number): void => {
      if (settled || downloaded) return
      clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        if (settled || downloaded) return
        stalled = true
        cancelAttempt(() => new Error(t('updater.stalled', { seconds: stallMs / 1000 })))
      }, timeoutMs)
    }

    const onProgress = (progress: ProgressInfo): void => {
      if (settled || downloaded) return
      const { advanced, completed } = tracker.record(progress)
      if (completed) {
        if (!finalizing) {
          finalizing = true
          // Keep a bounded finalization guard until update-downloaded arrives or the stream settles.
          armWatchdog(Math.max(stallMs, FINALIZE_STALL_MS))
        }
        return
      }
      if (advanced) {
        finalizing = false
        armWatchdog(stallMs)
      }
    }

    const onDownloaded = (): void => {
      downloaded = true
      clearTimers()
    }

    const forwardCancel = (): void => {
      cancelAttempt(() => new Error('Download cancelled'))
    }

    if (cancellation) {
      if (cancellation.cancelled) {
        forwardCancel()
      } else if (typeof cancellation.once === 'function') {
        cancellation.once('cancel', forwardCancel)
      }
    }

    if (options?.onRegisterLeave) {
      options.onRegisterLeave(() => {
        left = true
        cancelAttempt(() => new Error('Download switched source'))
      })
    }

    updater.on('download-progress', onProgress)
    updater.on('update-downloaded', onDownloaded)
    if (!cancellation?.cancelled) {
      armWatchdog(stallMs)
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const finishResolve = (): void => {
          if (settled) return
          settled = true
          resolve()
        }
        const finishReject = (error: unknown): void => {
          if (settled) return
          settled = true
          reject(error)
        }
        forceReject = finishReject
        if (cancellation?.cancelled) {
          finishReject(new Error('Download cancelled'))
          return
        }
        let download: Promise<string[]>
        try {
          download = updater.downloadUpdate(attempt ?? undefined)
        } catch (error) {
          finishReject(error)
          return
        }
        pendingDownload = download
        download.then(
          () => finishResolve(),
          (error: unknown) => finishReject(error),
        )
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, error, stalled, left, downloaded }
    } finally {
      settled = true
      forceReject = null
      this.leaveSource = null
      clearTimers()
      updater.off('download-progress', onProgress)
      updater.off('update-downloaded', onDownloaded)
      if (cancellation && typeof cancellation.off === 'function') {
        cancellation.off('cancel', forwardCancel)
      }
      if (attempt && typeof attempt.dispose === 'function') {
        attempt.dispose()
      }
    }
  }

  /**
   * Downloads the update the check found from the source that served the check, and then from
   * each source after it: one that fails, or makes no progress for the list's stall time, hands
   * the same version on to the next.
   */
  private async downloadFromSources(
    updater: AppUpdater,
    cancellation: CancellationToken | null,
  ): Promise<void> {
    if (!this.run) {
      const stallMs = this.defaultStallMs()
      const result = await this.runDownloadAttempt(updater, cancellation, stallMs)
      if (result.ok) return
      if (
        cancellation?.cancelled ||
        result.downloaded ||
        errorCode(result.error) === INVALID_PUBLISHER
      ) {
        throw result.error
      }
      if (result.stalled) {
        log.warn(`Update download stalled with no progress for ${stallMs / 1000} s`)
        throw new Error(t('updater.stalled', { seconds: stallMs / 1000 }))
      }
      throw result.error
    }
    let run = this.run.again()
    for (;;) {
      // GitHub only, chosen since the check, sends nothing more to any other source.
      if (this.sourceChoice() === 'github' && !run.githubOnly) {
        run = SourceRun.githubOnly(run.stallMs)
      }
      // The provider resolves the files on this run's source.
      this.run = run
      const { current: source, stallMs } = run
      log.info(`Downloading the update from ${source.id} (${source.url})`)
      const result = await this.runDownloadAttempt(updater, cancellation, stallMs, {
        onRegisterLeave:
          source === GITHUB_SOURCE
            ? undefined
            : (leave) => {
                this.leaveSource = leave
              },
      })
      if (result.ok) return
      // Squirrel.Mac's and the Windows publisher's checks fail the same on the same bytes.
      if (
        cancellation?.cancelled ||
        result.downloaded ||
        errorCode(result.error) === INVALID_PUBLISHER
      ) {
        throw result.error
      }
      if (result.left) {
        log.info(`Moving the download from ${source.id} to GitHub, now the only source`)
        continue
      }
      const reason = result.stalled
        ? `no progress for ${stallMs / 1000} s`
        : errorMessage(result.error)
      const next = run.next()
      if (!next) {
        log.warn(`Could not download from ${source.id}: ${reason}; no source is left`)
        throw result.stalled
          ? new Error(t('updater.stalled', { seconds: stallMs / 1000 }))
          : result.error
      }
      log.warn(`Could not download from ${source.id}: ${reason}; moving on to ${next.id}`)
    }
  }

  /** Whether a version found is newer than the update waiting for a restart, if one is. */
  private newerThanReady(version: string): boolean {
    const { state } = this.status
    return state.kind !== 'ready' || compareVersions(version, state.version) > 0
  }

  /** A check runs while an update is ready, whose failure leaves the ready update as it was. */
  private checkPastReady(): boolean {
    return this.checking !== null && this.status.state.kind === 'ready'
  }

  private dispatch(event: UpdaterEvent): void {
    const state = nextState(this.status.state, event, {
      mode: this.mode,
      autoDownload: this.autoDownload(this.deps.settings()),
      lastCheckedAt: this.lastCheckedAt,
      lastAvailable: this.lastAvailable,
    })
    let lifecycleChanged = false
    switch (event.type) {
      case 'download-started':
        if (this.acceptedPhase || this.outcome !== null) lifecycleChanged = true
        this.acceptedPhase = false
        this.outcome = null
        break
      case 'downloaded':
        if (this.acceptedPhase || this.outcome !== null) lifecycleChanged = true
        this.acceptedPhase = false
        this.outcome = null
        break
      case 'download-cancelled':
        this.acceptedPhase = false
        this.outcome = {
          kind: 'cancelled',
          code: 'user_cancelled',
          requestId: this.activeRequestId,
          by: this.cancelSource,
          at: Date.now(),
        }
        this.cancelSource = 'local'
        lifecycleChanged = true
        break
      case 'move-failed':
        this.acceptedPhase = false
        this.hostConfirmation = null
        this.restartingPhase = false
        this.outcome = {
          kind: 'failed',
          code: 'move_failed',
          message: event.message,
          requestId: this.activeRequestId,
          by: 'host',
          at: Date.now(),
        }
        lifecycleChanged = true
        break
      case 'error':
      case 'load-failed':
        if (event.manual || state.kind === 'error') {
          this.acceptedPhase = false
          this.hostConfirmation = null
          this.restartingPhase = false
          this.outcome = {
            kind: 'failed',
            code: this.downloadActive ? 'download_failed' : 'check_failed',
            message: event.message,
            requestId: this.activeRequestId,
            by: 'host',
            at: Date.now(),
          }
          lifecycleChanged = true
        }
        break
      case 'checking':
        if (event.manual && this.outcome !== null) {
          this.outcome = null
          lifecycleChanged = true
        }
        break
      case 'moving':
        if (this.acceptedPhase) {
          this.acceptedPhase = false
          lifecycleChanged = true
        }
        break
      default:
        break
    }
    if (state !== this.status.state || lifecycleChanged) {
      this.publish({ ...this.status, state })
    }
  }

  private compose(base: BaseUpdateStatus): UpdateStatus {
    const { state } = base
    let outcome = this.outcome
    if (!outcome && state.kind === 'error') {
      outcome = {
        kind: 'failed',
        code: state.move ? 'move_failed' : 'unknown',
        message: state.message,
        requestId: this.activeRequestId,
        by: 'host',
        at: Date.now(),
      }
    }
    let phase: UpdatePhase
    if (state.kind === 'off') phase = 'off'
    else if (this.hostConfirmation) phase = 'awaiting_host_confirmation'
    else if (this.restartingPhase) phase = 'restarting'
    else if (this.confirmation) phase = 'awaiting_confirmation'
    else if (base.restartWhenIdle) phase = 'waiting_for_idle'
    else if (this.acceptedPhase) phase = 'accepted'
    else if (outcome) phase = outcome.kind === 'failed' ? 'failed' : 'cancelled'
    else if (state.kind === 'error') phase = 'failed'
    else phase = state.kind

    return {
      state: base.state,
      mode: base.mode,
      readOnly: base.readOnly,
      current: base.current,
      updatedFrom: base.updatedFrom,
      dismissed: base.dismissed,
      restartWhenIdle: base.restartWhenIdle,
      phase,
      requestId: this.confirmation?.requestId ?? this.activeRequestId,
      initiator:
        this.confirmation?.initiator ?? this.hostConfirmation?.initiator ?? this.activeInitiator,
      confirmation: this.confirmation,
      hostConfirmation: this.hostConfirmation,
      outcome,
      progress: state.kind === 'downloading' ? state.percent : null,
    }
  }

  private publish(base: BaseUpdateStatus = this.status): void {
    const status = this.compose(base)
    this.status = status
    this.emitStatus(status)
  }

  private emitStatus(status: UpdateStatus): void {
    broadcast('update:changed', status)
    this.deps.changed?.(status)
  }
}
