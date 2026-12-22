import { randomBytes, randomUUID } from 'node:crypto'
import { access, constants, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { app, autoUpdater as squirrel, BrowserWindow, dialog, shell } from 'electron'
import type { AppUpdater, CancellationToken, ProgressInfo, UpdateFileInfo } from 'electron-updater'
import { parse as parseYaml } from 'yaml'
import type { Platform } from '@shared/platform'
import { localDay } from '@shared/remote/relay-report'
import type { SettingsFile } from '@shared/settings'
import {
  GITHUB_RELEASES_LIST_API_URL,
  LOCAL_UPDATE_INITIATOR,
  MAX_RELEASE_NOTES_RANGE_COUNT,
  isAdjacentPatchUpgrade,
  isPrereleaseVersion,
  isUpdateSkipped,
  normalizeReleaseVersion,
  skipTarget,
  parseReleaseVersion,
  releaseApiUrl,
  releaseUrl,
  updateConfirmationChoices,
  type ReleaseHighlightRequestOptions,
  type ReleaseNotes,
  type ReleaseNotesRange,
  type ReleaseNotesRangeRequestOptions,
  type ReleaseNotesRequestOptions,
  type UpdateBusySummary,
  type UpdateChannel,
  type UpdateConfirmationAction,
  type UpdateConfirmationRequest,
  type UpdateHostConfirmation,
  type UpdateInitiator,
  type UpdateOutcome,
  type UpdateOutcomeCode,
  type UpdatePhase,
  type UpdateStatus,
} from '@shared/updates'
import type { AppStateStore, StableCheck } from './app-state'
import { relaunchArguments, startRelaunch } from './appimage'
import { loadAutoUpdater } from './auto-updater'
import { broadcast } from './events'
import { t } from './i18n'
import { createLogger } from './log'
import { sessionProxy } from './proxy'
import type { QuitRequestOptions, UpdateRestartPrepareResult } from './quit'
import { RELEASE_HIGHLIGHT_CACHE_DIR, ReleaseNotesHighlightLoader } from './release-notes-highlight'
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
import { readBody } from './read-body'
import { cleanupStaleUpdateCache, updaterCacheDir } from './update-cache'
import {
  clearUpdateHandoff,
  isSafeWindowsExecutableName,
  writeUpdateHandoffSync,
} from './update-handoff'
import { diskImageFor, downloadDiskImage, type DownloadFile } from './update-dmg'
import {
  abandonUpdaterDownloadAttempt,
  guardUpdaterHttpExecutor,
  isCancellationError,
  type CancellationErrorConstructor,
} from './update-http'
import { DESKTOP_RESUME_DIR_NAME } from './update-range-resume'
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
  offSystemVolume,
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
import {
  detectWindowsLockedFiles,
  formatLockedFilesSummary,
  formatLockingProcessLabel,
  type DetectWindowsLockedFilesOptions,
  type WindowsLockedFilesCheckResult,
} from './windows-locked-files'

const log = createLogger('updater')

// electron-updater's code for an installer whose publisher is not the running app's.
const INVALID_PUBLISHER = 'ERR_UPDATER_INVALID_SIGNATURE'

function waitBusyOf(busy: UpdateBusySummary): { sessions: number; terminals?: number } {
  return busy.terminals > 0
    ? { sessions: busy.waitableSessions, terminals: busy.terminals }
    : { sessions: busy.waitableSessions }
}

function hasBusySummaryWork(busy: UpdateBusySummary): boolean {
  return (
    busy.sessions > 0 ||
    busy.terminals > 0 ||
    busy.unsavedFiles > 0 ||
    busy.probeIncomplete === true
  )
}

function sameBusySummary(a: UpdateBusySummary, b: UpdateBusySummary): boolean {
  return (
    a.sessions === b.sessions &&
    a.waitableSessions === b.waitableSessions &&
    a.terminals === b.terminals &&
    (a.backgroundTerminals ?? 0) === (b.backgroundTerminals ?? 0) &&
    (a.probeIncomplete === true) === (b.probeIncomplete === true) &&
    a.unsavedFiles === b.unsavedFiles &&
    JSON.stringify(a.terminalDetails ?? []) === JSON.stringify(b.terminalDetails ?? [])
  )
}

function sameConfirmationChoices(
  a: readonly UpdateConfirmationAction[],
  b: readonly UpdateConfirmationAction[],
): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/** Observed busy count (`null` means the host query timed out or failed, i.e. unknown). */
export type BusyCountObservation = number | null

function normalizeBusyCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

/** Whether a check failed because GitHub, its only source, could not be reached. */
function githubUnreachable(error: unknown): boolean {
  return error instanceof SourcesFailed && error.githubUnreachable
}

const FIRST_CHECK_MS = 30_000
// Early access looks this often, as it brings a version as soon as it is out.
const CHECK_INTERVAL_MS = 10 * 60 * 1000
// Stable looks once a day; what failed that day, it tries again on every sixth of those.
const STABLE_TRY_EVERY = 6
// A restart waiting for sessions looks this often, and goes once two looks in a row find none, so a
// turn that ends and wakes another session at once is not cut off between the two.
const WAIT_POLL_MS = 3_000
const IDLE_POLLS = 2
// Initial busy-query timeout during idle wait; escalates on consecutive timeouts up to the cap so
// heavy event-loop stalls on Windows do not endlessly discard valid answers past 2 s.
const WAIT_BUSY_TIMEOUT_MS = 2_000
const WAIT_BUSY_MAX_TIMEOUT_MS = 10_000
// Upper bound on continuous unanswered busy queries during wait-for-idle before exiting cleanly
// back to ready/failed (never falsely restarting while work may still be running).
const DEFAULT_WAIT_BUSY_STALL_MS = 3 * 60 * 1000
const WAIT_BUSY_STALL_MIN_POLLS = 5
// Maximum time a pending confirmation stays locked to one initiator before returning to `ready`.
const DEFAULT_CONFIRMATION_TIMEOUT_MS = 10 * 60 * 1000
// Grace window after the initiating remote device disconnects before clearing `awaiting_confirmation`.
const DEFAULT_INITIATOR_OFFLINE_GRACE_MS = 60_000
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
/** 跨版本列表接口单次拉取超时上限，避免直连 GitHub 不畅时长时间阻塞弹窗。 */
const RELEASE_NOTES_RANGE_TIMEOUT_MS = 8_000
/** 镜像补齐中间 patch 版本的单次探测超时上限。 */
const RELEASE_NOTES_MIRROR_PROBE_TIMEOUT_MS = 5_000
const RELEASE_NOTES_SIGNATURE_MAX_BYTES = 4096
/** GitHub Releases 分页列表响应上限（2 MiB），容纳 30 条双语发布说明。 */
const RELEASE_NOTES_LIST_MAX_BYTES = 2 * 1024 * 1024
const RELEASE_NOTES_LIST_PER_PAGE = 30
const RELEASE_NOTES_LIST_MAX_PAGES = 2
const RELEASE_NOTES_RANGE_MAX_LIMIT = 30
/** GitHub 列表不可达时，允许通过签名镜像并发补齐的最大中间 patch 数量。 */
const MAX_MIRROR_PATCH_PROBE = 5
/** Conditional GitHub API revalidation window for cached API responses carrying an ETag. */
const RELEASE_NOTES_REVALIDATE_MS = 24 * 60 * 60 * 1000
/** GitHub Releases 第 1 页内存缓存有效期（10 分钟），连续开关弹窗无需重复拉取。 */
const RELEASE_NOTES_LIST_TTL_MS = 10 * 60 * 1000
const RELEASE_NOTES_UTF8 = new TextDecoder('utf-8', { fatal: false })

interface CachedGitHubReleasesPage {
  fetchedAt: number
  etag: string | null
  items: ReleaseNotes[]
  hasMore: boolean
}

interface CachedReleaseNotesRangeEntry {
  fetchedAt: number
  range: ReleaseNotesRange
}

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

export type { ReleaseNotesRangeRequestOptions, ReleaseNotesRequestOptions }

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
    clear?: () => Promise<void>
  } | null
}

/** The step of electron-updater's AppImageUpdater that starts the new AppImage. */
interface AppImageUpdaterInternals {
  spawnLog?: (command: string, args?: string[], env?: NodeJS.ProcessEnv) => Promise<boolean>
}

/** Subset of electron-updater's AppUpdater internals cleared only if a cancelled download hangs. */
interface AppUpdaterInternals {
  downloadPromise?: Promise<unknown> | null
  closeServerIfExists?: () => void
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
  | 'state'
  | 'mode'
  | 'readOnly'
  | 'offSystemVolume'
  | 'current'
  | 'updatedFrom'
  | 'dismissed'
  | 'restartWhenIdle'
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
  /** How many sessions are working in a way a restart can wait for, or `null` when unknown / timed out. */
  waitableSessions(timeoutMs?: number): Promise<BusyCountObservation>
  /** How many terminals currently have a foreground command running, or `null` when unknown / timed out. */
  busyTerminals?(timeoutMs?: number): Promise<BusyCountObservation>
  /** Live busy summary for re-evaluating an active `awaiting_confirmation` (`null` on timeout/unknown). */
  confirmationBusyWork?(timeoutMs?: number): Promise<UpdateBusySummary | null>
  /** Moves the app through the quit flow, which confirms and then calls `moveNow`. False when another quit or move is in progress. */
  requestMove(options?: QuitRequestOptions): boolean | undefined
  /** Resolves a pending update timing confirmation in QuitFlow. */
  respondUpdateConfirmation?(
    requestId: string,
    action: UpdateConfirmationAction,
    by: 'local' | 'remote',
  ): boolean
  /** Cancels a pending update timing confirmation in QuitFlow (for example when device access is revoked). */
  cancelPendingUpdateConfirmation?(requestId: string, code?: UpdateOutcomeCode): boolean
  /** Silently dismisses a stale/expired/now-idle confirmation in QuitFlow without emitting `cancelled`. */
  clearPendingUpdateConfirmation?(requestId: string): boolean
  /** Optional live check for whether a remote confirmation initiator is currently online. */
  isInitiatorOnline?(deviceId: string): boolean
  /** Optional poll interval while `awaiting_confirmation` to refresh busy state and expiry. */
  confirmationPollMs?: number
  /** Optional hard TTL after which an unanswered `awaiting_confirmation` returns to `ready`. */
  confirmationTimeoutMs?: number
  /** Optional grace period before an offline remote initiator's `awaiting_confirmation` clears to `ready`. */
  initiatorOfflineGraceMs?: number
  /** Optional bound on continuous unknown/timed-out busy queries while waiting for idle. */
  waitBusyStallMs?: number
  /** Waits until connected remote devices have received prior `updates.changed` broadcasts. */
  flushRemoteEvents?(): Promise<void>
  /** Test seam for Windows NSIS installer execution and UAC confirmation handling. */
  runWindowsInstaller?: (options: WindowsInstallOptions) => Promise<WindowsInstallResult>
  /** Test seam for pre-update Windows locked-file detection via Restart Manager. */
  checkWindowsLockedFiles?: (
    options: DetectWindowsLockedFilesOptions,
  ) => Promise<WindowsLockedFilesCheckResult>
  /** Proxy-aware fetch used to load release notes from signed update manifests or GitHub API. */
  fetchReleaseNotes?: (url: string, init: RequestInit) => Promise<Response>
  /** Path to the persisted per-version release notes cache file; defaults to userData. */
  releaseNotesCachePath?: string
  /** Directory for cached release highlight screenshots; defaults beside the notes cache. */
  releaseNotesHighlightCacheDir?: string
  /** Optional override for userData path (tests). */
  userDataDir?: string
  /** Optional override for electron-updater cache directory (tests). */
  cacheDir?: string
  /** Optional gate awaited before deleting stale pending update cache on startup. */
  beforeCacheCleanup?: () => Promise<void>
  /** Test seam for wall-clock time; defaults to `Date.now`. */
  now?: () => number
  /** Test seam for host platform; defaults to `process.platform`. */
  platform?: Platform
  /** Test seam for host architecture; defaults to `process.arch`. */
  arch?: string
  /** Test seam for macOS bundle writability check; defaults to `fs/promises.access(W_OK)`. */
  checkBundleWritable?: (bundlePath: string) => Promise<void>
  /** Test seam for the device number of a path's volume; defaults to `fs/promises.stat`. */
  deviceOf?: (path: string) => Promise<number>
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
  /** CancellationError constructor matching electron-updater's builder-util-runtime instance. */
  private CancellationError: CancellationErrorConstructor | undefined
  /** While a download runs, its failures are reported once no source is left to move on to. */
  private downloadActive = false
  /** Monotonic id for each runDownloadAttempt invocation, isolating superseded/abandoned attempts. */
  private nextAttemptId = 0
  private activeAttemptId: number | null = null
  private activeAttemptCancelled = false
  private activeUpdaterDownloadPromise: Promise<unknown> | null = null
  private readonly abandonedDownloads = new Set<Promise<string[]>>()
  private ignoreLateDownloadEvents = false
  /** Stops the download the user started with Update. */
  private cancellation: CancellationToken | null = null
  private shuttingDown = false
  /** Set once the app is known to run where updates are not installed, so Update moves it first. */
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
  /** Consecutive unknown/timed-out busy queries during the current idle wait. */
  private waitUnknownStreak = 0
  /** Timestamp when the current unbroken streak of unknown busy queries started. */
  private waitUnknownSince: number | null = null
  /** Periodic watcher re-evaluating an active `awaiting_confirmation` for idle/expiry/offline initiator. */
  private confirmationTimer: ReturnType<typeof setInterval> | null = null
  /** Host clock timestamp when the active confirmation opened (consistent with `this.now()`). */
  private confirmationOpenedAt: number | null = null
  /** Timestamp when the active confirmation's remote initiator was first observed offline. */
  private initiatorOfflineSince: number | null = null
  /** Deduplicates concurrent `refreshConfirmation()` calls while preserving a follow-up pass. */
  private confirmationRefreshInFlight: Promise<UpdateStatus> | null = null
  private confirmationRefreshQueued = false
  /**
   * macOS: Squirrel.Mac preparing the update just downloaded. Until it has, a restart would install
   * the update it prepared before, as electron-updater only knows that one was prepared.
   */
  private squirrelPreparing: Promise<void> | null = null
  /** macOS: the version Squirrel.Mac was handed, which it installs on any quit from then on. */
  private squirrelVersion: string | null = null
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
  /** Loader and bounded disk cache for release highlight screenshots. */
  private readonly releaseNotesHighlightLoader: ReleaseNotesHighlightLoader
  /** In-flight release notes requests deduplicated by normalized semver version. */
  private readonly releaseNotesPending = new Map<string, Promise<ReleaseNotes>>()
  /** 跨版本区间拉取并发去重表。 */
  private readonly releaseNotesRangePending = new Map<string, Promise<ReleaseNotesRange>>()
  /** 完整跨版本区间结果的内存快照缓存，避免重复请求同一历史区间。 */
  private readonly releaseNotesRangeCache = new Map<string, CachedReleaseNotesRangeEntry>()
  /** GitHub Releases 第 1 页列表缓存（带 ETag 条件请求）。 */
  private githubReleasesPage1Cache: CachedGitHubReleasesPage | null = null
  /** Last observed machine-local release channel for detecting channel switches. */
  private lastChannel: UpdateChannel
  /** Release channel from which the current available/downloading/ready update originated. */
  private stagedChannel: UpdateChannel | null = null
  /** Monotonic generation incremented on every release channel switch to drop stale events. */
  private channelGeneration = 0
  /** Channel generation and channel captured by the active `runCheck`, when one is running. */
  private activeCheckGeneration: number | null = null
  private activeCheckChannel: UpdateChannel | null = null
  /** Channel generation and id captured by the active `startDownload`, when one is running. */
  private activeDownloadGeneration: number | null = null
  private activeDownloadId = 0
  private activeDownloadPromise: Promise<void> | null = null

  constructor(private readonly deps: UpdaterDeps) {
    const current = app.getVersion()
    const { lastRunVersion, dismissedUpdate, skippedUpdate, updateAfterMove } = deps.appState.get()
    if (skippedUpdate && !skipTarget(skippedUpdate, current)) {
      deps.appState.update({ skippedUpdate: null })
    }
    this.platform = deps.platform ?? process.platform
    this.arch = deps.arch ?? process.arch
    this.now = deps.now ?? (() => Date.now())
    this.lastChannel = this.updateChannel()
    const releaseNotesCachePath =
      deps.releaseNotesCachePath ?? join(app.getPath('userData'), RELEASE_NOTES_CACHE_FILE)
    this.releaseNotesCache = new ReleaseNotesCache(releaseNotesCachePath, {
      now: this.now,
      log,
    })
    this.releaseNotesHighlightLoader = new ReleaseNotesHighlightLoader({
      cacheDir:
        deps.releaseNotesHighlightCacheDir ??
        join(dirname(releaseNotesCachePath), RELEASE_HIGHLIGHT_CACHE_DIR),
      resolveSources: () => this.releaseNotesHighlightSources(),
      fetch: deps.fetchReleaseNotes,
      userAgent: updaterUserAgent(current, this.platform, this.arch),
      now: this.now,
      log,
    })
    this.mode = updateMode(this.platform, import.meta.env.MAIN_VITE_UPDATE_MODE)
    this.lastCheckedAt = this.stableUpToDateToday()?.at ?? null
    this.status = this.compose({
      state: offReason(app.isPackaged, this.platform, process.env) ?? {
        kind: 'idle',
        checkedAt: this.lastCheckedAt,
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

  /**
   * Schedules the first check 30 s from now, then one every 10 min on Early access or one a day on
   * Stable. A launch looks again on Stable while the update found that day is not installed.
   */
  start(): void {
    if (this.started || this.status.state.kind === 'off') return
    this.started = true
    log.info(`Updates in ${this.mode} mode`)
    void Promise.resolve(this.deps.beforeCacheCleanup?.())
      .catch(() => undefined)
      .then(() =>
        cleanupStaleUpdateCache({
          platform: this.platform,
          currentVersion: this.status.current,
          dmgFolder: join(this.userDataDir(), 'updates'),
          log,
        }),
      )
    if (this.afterMove) void this.continueAfterMove()
    setTimeout(() => {
      if (!this.stableUpToDateToday()) void this.automaticCheck()
      let looks = 0
      setInterval(() => {
        looks++
        const due =
          this.updateChannel() === 'beta' ||
          (looks % STABLE_TRY_EVERY === 0 && (!this.stableCheckToday() || this.downloadFailed()))
        if (due) void this.automaticCheck()
      }, CHECK_INTERVAL_MS).unref()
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
    if (this.confirmation) {
      this.checkConfirmationExpiry()
    }
    if (this.status.state.kind === 'downloading' && this.downloadActive) {
      // Adopt an already-running automatic background download so completion opens confirmation
      // for this remote initiator instead of leaving it unowned / falling back to `local`.
      if (this.startedBy === 'auto') {
        this.startedBy = 'user'
        this.manual = true
        this.activeRequestId = randomUUID()
        this.activeInitiator = initiator
        this.outcome = null
        this.publish()
      }
      return this.status
    }
    if (this.acceptedPhase || this.confirmation || this.hostConfirmation || this.restartingPhase) {
      return this.status
    }
    const { run } = this.beginDownload(initiator)
    run?.catch(() => undefined)
    return this.status
  }

  /**
   * Re-evaluates a pending `awaiting_confirmation` against live busy work, hard TTL expiration,
   * and initiator connectivity. Clears stale confirmations back to `ready` or updates busy counts
   * in place so another device is never permanently locked out with `forbidden`.
   */
  async refreshConfirmation(): Promise<UpdateStatus> {
    if (this.shuttingDown || !this.confirmation) {
      return this.getStatus()
    }
    if (this.confirmationRefreshInFlight) {
      this.confirmationRefreshQueued = true
      return this.confirmationRefreshInFlight
    }
    const run = this.performConfirmationRefresh().finally(() => {
      if (this.confirmationRefreshInFlight === run) {
        this.confirmationRefreshInFlight = null
      }
      if (this.confirmationRefreshQueued && !this.shuttingDown && this.confirmation) {
        this.confirmationRefreshQueued = false
        void this.refreshConfirmation()
      } else {
        this.confirmationRefreshQueued = false
      }
    })
    this.confirmationRefreshInFlight = run
    return run
  }

  private async performConfirmationRefresh(): Promise<UpdateStatus> {
    if (this.shuttingDown || !this.confirmation) {
      return this.getStatus()
    }
    if (this.checkConfirmationExpiry()) {
      return this.getStatus()
    }
    const confirmation = this.confirmation
    const busy = await this.readLiveConfirmationBusy(confirmation)
    if (
      this.shuttingDown ||
      !this.confirmation ||
      this.confirmation.requestId !== confirmation.requestId
    ) {
      return this.getStatus()
    }
    if (this.checkConfirmationExpiry()) {
      return this.getStatus()
    }
    if (!busy) {
      return this.getStatus()
    }
    if (!hasBusySummaryWork(busy)) {
      log.info(
        `Clearing pending update confirmation (version=${confirmation.version}, requestId=${confirmation.requestId}): host is now idle`,
      )
      this.clearConfirmationToReady()
      return this.getStatus()
    }
    // Updating where updates are not installed asks about moving the app.
    const choices = updateConfirmationChoices(busy, this.readOnly)
    if (
      !sameBusySummary(confirmation.busy, busy) ||
      !sameConfirmationChoices(confirmation.choices, choices)
    ) {
      this.confirmation = {
        ...confirmation,
        busy,
        choices,
      }
      this.publish()
    }
    return this.getStatus()
  }

  private async readLiveConfirmationBusy(
    confirmation: UpdateConfirmationRequest,
  ): Promise<UpdateBusySummary | null> {
    if (this.deps.confirmationBusyWork) {
      return this.deps.confirmationBusyWork(WAIT_BUSY_TIMEOUT_MS).catch(() => null)
    }
    // Without full unsaved-file inspection, never falsely clear a confirmation that had unsaved edits.
    if (confirmation.busy.unsavedFiles > 0) return null
    const [rawSessions, rawTerminals] = await Promise.all([
      Promise.resolve()
        .then(() => this.deps.waitableSessions(WAIT_BUSY_TIMEOUT_MS))
        .catch(() => null),
      this.deps.busyTerminals
        ? Promise.resolve()
            .then(() => this.deps.busyTerminals!(WAIT_BUSY_TIMEOUT_MS))
            .catch(() => null)
        : Promise.resolve(0),
    ])
    const sessions = normalizeBusyCount(rawSessions)
    const terminals = normalizeBusyCount(rawTerminals)
    if (sessions === null || terminals === null) return null
    return {
      sessions,
      waitableSessions: sessions,
      terminals,
      ...(confirmation.busy.backgroundTerminals && terminals > 0
        ? { backgroundTerminals: Math.min(confirmation.busy.backgroundTerminals, terminals) }
        : {}),
      ...(confirmation.busy.terminalDetails && terminals > 0
        ? { terminalDetails: confirmation.busy.terminalDetails }
        : {}),
      unsavedFiles: 0,
    }
  }

  private checkConfirmationExpiry(): boolean {
    const confirmation = this.confirmation
    if (this.shuttingDown || !confirmation) return false
    const now = this.now()
    const openedAt = this.confirmationOpenedAt ?? confirmation.requestedAt
    const timeoutMs = this.deps.confirmationTimeoutMs ?? DEFAULT_CONFIRMATION_TIMEOUT_MS
    if (now - openedAt >= timeoutMs) {
      log.info(
        `Expiring stale update confirmation (version=${confirmation.version}, requestId=${confirmation.requestId}) after ${Math.round((now - openedAt) / 1000)}s`,
      )
      this.clearConfirmationToReady()
      return true
    }
    if (
      confirmation.initiator.kind === 'remote' &&
      confirmation.initiator.deviceId &&
      this.deps.isInitiatorOnline
    ) {
      const online = this.deps.isInitiatorOnline(confirmation.initiator.deviceId)
      if (!online) {
        if (this.initiatorOfflineSince === null) {
          this.initiatorOfflineSince = now
        }
        const graceMs = this.deps.initiatorOfflineGraceMs ?? DEFAULT_INITIATOR_OFFLINE_GRACE_MS
        if (now - this.initiatorOfflineSince >= graceMs) {
          log.info(
            `Clearing update confirmation (version=${confirmation.version}, requestId=${confirmation.requestId}): initiator ${confirmation.initiator.deviceId} went offline`,
          )
          this.clearConfirmationToReady()
          return true
        }
      } else {
        this.initiatorOfflineSince = null
      }
    }
    return false
  }

  private clearConfirmationToReady(): void {
    const pending = this.confirmation
    this.clearConfirmationWatch()
    this.confirmation = null
    this.activeRequestId = null
    this.activeInitiator = null
    this.acceptedPhase = false
    this.outcome = null
    if (pending) {
      this.deps.clearPendingUpdateConfirmation?.(pending.requestId)
    }
    this.publish()
  }

  private startConfirmationWatch(): void {
    this.clearConfirmationWatch()
    const confirmation = this.confirmation
    if (!confirmation) return
    this.confirmationOpenedAt = this.now()
    if (
      confirmation.initiator.kind === 'remote' &&
      confirmation.initiator.deviceId &&
      this.deps.isInitiatorOnline &&
      !this.deps.isInitiatorOnline(confirmation.initiator.deviceId)
    ) {
      this.initiatorOfflineSince = this.now()
    }
    const pollMs = this.deps.confirmationPollMs ?? WAIT_POLL_MS
    this.confirmationTimer = setInterval(() => void this.refreshConfirmation(), pollMs)
    this.confirmationTimer.unref?.()
  }

  private clearConfirmationWatch(): void {
    if (this.confirmationTimer) {
      clearInterval(this.confirmationTimer)
      this.confirmationTimer = null
    }
    this.confirmationOpenedAt = null
    this.initiatorOfflineSince = null
    this.confirmationRefreshQueued = false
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
    this.endSkip(version)
    const requestId = randomUUID()
    this.activeRequestId = requestId
    this.activeInitiator = initiator
    this.outcome = null
    this.acceptedPhase = true
    this.publish()
    if (this.readOnly) {
      const started = this.deps.requestMove(
        initiator.kind === 'remote' ? { initiator, requestId } : undefined,
      )
      if (!started) {
        this.acceptedPhase = false
        this.outcome = {
          kind: 'failed',
          code: 'move_failed',
          message: 'Another quit or restart is already in progress',
          requestId,
          by: 'host',
          at: Date.now(),
        }
        this.publish()
      }
      return { run: null }
    }
    this.manual = true
    return { run: this.startDownload(version, 'user') }
  }

  /**
   * The first step of Update with `readOnly` set, once the quit flow has asked: moves the app
   * to /Applications, after which the flow quits and Electron opens the copy. False when the app
   * stays where it is, with the update on offer or the failure in the state.
   */
  async moveNow(): Promise<boolean> {
    const { state } = this.status
    if (state.kind !== 'available') return false
    // Electron would return true without moving or quitting, and the flow would quit for nothing.
    if (app.isInApplicationsFolder()) {
      // It takes any folder named Applications for one, on another disk too.
      if (this.status.offSystemVolume) {
        this.moveFailed(
          t('updater.moveByHand'),
          'The app is in an Applications folder off the system volume',
        )
      } else {
        this.moveFailed(
          t('updater.readOnlyVolume'),
          'The app is in an Applications folder on a read-only volume',
        )
      }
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
    return this.requestUpdateRestart(false, initiator)
  }

  private requestUpdateRestart(confirmed: boolean, initiator: UpdateInitiator): UpdateStatus {
    if (this.status.state.kind !== 'ready') throw new Error(t('updater.nothingReady'))
    if (this.confirmation) {
      this.checkConfirmationExpiry()
    }
    if (this.acceptedPhase || this.confirmation || this.hostConfirmation || this.restartingPhase) {
      return this.status
    }
    this.endSkip(this.status.state.version)
    this.stopWaiting(false)
    const requestId = randomUUID()
    this.activeRequestId = requestId
    this.activeInitiator = initiator
    this.outcome = null
    this.acceptedPhase = true
    this.publish()
    const started =
      initiator.kind === 'remote'
        ? this.deps.requestRestart(confirmed, true, { initiator, requestId })
        : this.deps.requestRestart(confirmed, true)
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
    this.clearConfirmationWatch()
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

  /** Cancels a pending remote confirmation or idle wait if the initiating device lost access. */
  revokeRemoteDevice(deviceId: string): void {
    const pending = this.confirmation
    if (pending && pending.initiator.kind === 'remote' && pending.initiator.deviceId === deviceId) {
      this.clearConfirmationWatch()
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
      return
    }
    if (
      this.activeInitiator?.kind === 'remote' &&
      this.activeInitiator.deviceId === deviceId &&
      this.status.restartWhenIdle
    ) {
      this.stopWaiting(false)
      this.handleUpdateCancelled({
        requestId: this.activeRequestId,
        by: 'host',
        code: 'permission_revoked',
      })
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
      this.startConfirmationWatch()
      this.publish()
      return
    }
    if (!this.confirmation) {
      this.clearConfirmationWatch()
      return
    }
    this.clearConfirmationWatch()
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
    this.clearConfirmationWatch()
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
    this.clearConfirmationWatch()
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
        const version = this.targetVersion()
        const targetDir = nsis?.installDirectory || dirname(process.execPath)
        const checkLockedFiles = this.deps.checkWindowsLockedFiles ?? detectWindowsLockedFiles
        for (;;) {
          const lockCheck = await checkLockedFiles({
            installDir: targetDir,
            execPath: process.execPath,
            excludePids: this.ownProcessIds(),
          })
          if (this.shuttingDown) return 'proceed'
          if (lockCheck.probeError) {
            log.debug('Windows locked-file pre-check skipped', {
              version,
              reason: lockCheck.probeError,
            })
          }
          if (lockCheck.locks.length === 0) break
          const { summary, detail } = formatLockedFilesSummary(lockCheck.locks, targetDir, {
            listSeparator: t('quit.listSeparator'),
            single: (params) => t('updater.windowsLockedFilesSingle', params),
            multiple: (params) => t('updater.windowsLockedFilesMultiple', params),
            item: (params) => t('updater.windowsLockedFilesItem', params),
            more: (params) => t('updater.windowsLockedFilesMore', params),
            detail: (params) => t('updater.windowsLockedFilesDetail', params),
          })
          log.warn('Windows update blocked by external file locks', {
            version,
            locks: lockCheck.locks.map((lock) => ({
              file: lock.file,
              process: formatLockingProcessLabel(lock),
            })),
          })
          if (info.initiator.kind === 'local') {
            const action = await this.showWindowsLockedFilesDialog(summary, detail)
            if (this.shuttingDown) return 'proceed'
            if (action === 'retry') continue
          }
          this.restartingPhase = false
          this.outcome = {
            kind: 'failed',
            code: 'install_failed',
            message: summary,
            requestId: info.requestId ?? this.activeRequestId,
            by: 'host',
            at: Date.now(),
          }
          this.publish()
          return 'aborted'
        }
        const isAdminRightsRequired =
          nsis?.downloadedUpdateHelper?.downloadedFileInfo?.isAdminRightsRequired === true
        const runner = this.deps.runWindowsInstaller ?? runWindowsInstaller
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
          if (version) {
            // Write synchronously alongside markCleanExit so an immediate NSIS kill cannot race it.
            writeUpdateHandoffSync(this.userDataDir(), {
              fromVersion: app.getVersion(),
              toVersion: version,
              startedAt: this.now(),
              installerPid: result.pid ?? null,
              installerName: this.windowsInstallerName(installerPath),
              relaunchAfterInstall: true,
            })
          }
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

  private ownProcessIds(): number[] {
    const pids = new Set<number>([process.pid])
    if (typeof app.getAppMetrics === 'function') {
      for (const metric of app.getAppMetrics()) {
        if (Number.isInteger(metric.pid) && metric.pid > 0) {
          pids.add(metric.pid)
        }
      }
    }
    return [...pids]
  }

  private async showWindowsLockedFilesDialog(
    summary: string,
    detail: string,
  ): Promise<'retry' | 'cancel'> {
    const parent =
      BrowserWindow.getFocusedWindow() ??
      BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible())
    const options = {
      type: 'warning' as const,
      title: t('updater.windowsLockedFilesTitle'),
      message: summary,
      detail,
      buttons: [t('updater.windowsLockedFilesRetry'), t('updater.windowsLockedFilesCancel')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    }
    const { response } = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options)
    return response === 0 ? 'retry' : 'cancel'
  }

  /** Restart now, from the update dialog, which already showed the work it stops. */
  restartConfirmed(): void {
    this.requestUpdateRestart(true, LOCAL_UPDATE_INITIATOR)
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
    this.endSkip(this.status.state.version)
    log.info('The restart to update waits for the running work to finish')
    this.clearConfirmationWatch()
    this.waitingForIdle = true
    this.pendingWhenIdleRequestId = null
    this.acceptedPhase = false
    this.confirmation = null
    this.outcome = null
    this.activeInitiator = initiator ?? LOCAL_UPDATE_INITIATOR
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
    this.waitUnknownStreak = 0
    this.waitUnknownSince = null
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
    this.waitUnknownStreak = 0
    this.waitUnknownSince = null
    if (this.status.restartWhenIdle) {
      this.status = this.compose({ ...this.status, restartWhenIdle: null })
      if (publishNow) this.emitStatus(this.status)
    }
  }

  private async lookForIdle(run: number): Promise<void> {
    this.waitTimer = null
    const queryTimeoutMs =
      this.waitUnknownStreak === 0
        ? WAIT_BUSY_TIMEOUT_MS
        : Math.min(
            WAIT_BUSY_MAX_TIMEOUT_MS,
            WAIT_BUSY_TIMEOUT_MS * 2 ** Math.min(this.waitUnknownStreak, 3),
          )
    const [rawSessions, rawTerminals] = await Promise.all([
      Promise.resolve()
        .then(() => this.deps.waitableSessions(queryTimeoutMs))
        .catch((error: unknown) => {
          log.warn(`Wait-for-idle session busy query failed: ${errorMessage(error)}`)
          return null
        }),
      this.deps.busyTerminals
        ? Promise.resolve()
            .then(() => this.deps.busyTerminals!(queryTimeoutMs))
            .catch((error: unknown) => {
              log.warn(`Wait-for-idle terminal busy query failed: ${errorMessage(error)}`)
              return null
            })
        : Promise.resolve(0),
    ])
    // Cancelled, or restarted now, while the hosts answered.
    if (run !== this.waitRun) return
    const { kind } = this.status.state
    if (kind !== 'ready' && kind !== 'downloading') {
      log.info(`The restart to update no longer waits: the update is ${kind}`)
      this.stopWaiting()
      return
    }
    const sessions = normalizeBusyCount(rawSessions)
    const terminals = normalizeBusyCount(rawTerminals)
    const currentWait = this.status.restartWhenIdle
    // Unknown / timed-out busy queries must never be treated as confirmed idle or clear known busy counts.
    const pollState: 'unknown' | 'busy' | 'idle' =
      sessions === null || terminals === null
        ? 'unknown'
        : sessions === 0 && terminals === 0 && kind === 'ready' && !this.squirrelPreparing
          ? 'idle'
          : 'busy'

    if (pollState === 'unknown') {
      const now = this.now()
      this.waitUnknownStreak += 1
      if (this.waitUnknownSince === null) this.waitUnknownSince = now
      const stallMs = this.deps.waitBusyStallMs ?? DEFAULT_WAIT_BUSY_STALL_MS
      if (
        this.waitUnknownStreak >= WAIT_BUSY_STALL_MIN_POLLS &&
        now - this.waitUnknownSince >= stallMs
      ) {
        log.warn(
          `Busy status queries remained unresponsive for ${Math.round((now - this.waitUnknownSince) / 1000)}s while waiting for idle; stopping wait without restarting`,
        )
        const requestId = this.activeRequestId
        this.stopWaiting(false)
        this.outcome = {
          kind: 'failed',
          code: 'restart_failed',
          message: 'Busy status query timed out repeatedly while waiting for idle',
          requestId,
          by: 'host',
          at: now,
        }
        this.publish()
        return
      }
      const displaySessions = sessions ?? currentWait?.sessions ?? 0
      const displayTerminals = terminals ?? currentWait?.terminals ?? 0
      if (
        !currentWait ||
        currentWait.sessions !== displaySessions ||
        (currentWait.terminals ?? 0) !== displayTerminals
      ) {
        this.publish({
          ...this.status,
          restartWhenIdle:
            displayTerminals > 0
              ? { sessions: displaySessions, terminals: displayTerminals }
              : { sessions: displaySessions },
        })
      }
      log.warn('Busy status query timed out or failed while waiting for idle; continuing to wait')
      this.idlePolls = 0
      this.waitTimer = setTimeout(() => void this.lookForIdle(run), WAIT_POLL_MS)
      this.waitTimer.unref()
      return
    }

    this.waitUnknownStreak = 0
    this.waitUnknownSince = null

    const confirmedSessions = sessions!
    const confirmedTerminals = terminals!
    if (
      currentWait?.sessions !== confirmedSessions ||
      (currentWait?.terminals ?? 0) !== confirmedTerminals
    ) {
      this.publish({
        ...this.status,
        restartWhenIdle:
          confirmedTerminals > 0
            ? { sessions: confirmedSessions, terminals: confirmedTerminals }
            : { sessions: confirmedSessions },
      })
    }
    this.idlePolls = pollState === 'idle' ? this.idlePolls + 1 : 0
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

  /**
   * Skips a version on this computer, or with null stops skipping. A skipped one is still found and
   * shown in Settings, but nothing reminds of it, downloads it or installs it by itself, one that
   * is downloaded already included; only a package Squirrel.Mac was handed cannot be taken back.
   */
  skip(rawVersion: string | null): UpdateStatus {
    const version = rawVersion === null ? null : skipTarget(rawVersion, app.getVersion())
    if (rawVersion !== null && !version) throw new Error(t('updater.invalidVersion'))
    const previous = this.skippedVersion()
    if (version === previous) return this.status
    if (version) this.stopWaiting(false)
    this.deps.appState.update({ skippedUpdate: version })
    // Without the skip its reminder is back, even if it was dismissed before.
    const dismissed =
      previous && this.status.dismissed === previous && !version ? null : this.status.dismissed
    if (dismissed !== this.status.dismissed) this.deps.appState.update({ dismissedUpdate: null })
    this.publish({ ...this.status, dismissed })
    this.applyUpdateChoice(this.deps.settings())
    return this.status
  }

  private skippedVersion(): string | null {
    return this.deps.appState.get().skippedUpdate ?? null
  }

  private isSkipped(version: string): boolean {
    return isUpdateSkipped({ skipped: this.skippedVersion() }, version)
  }

  /** Update or Restart on a skipped version ends the skip, as the user chose it after all. */
  private endSkip(version: string): void {
    if (this.isSkipped(version)) this.deps.appState.update({ skippedUpdate: null })
  }

  /** What the automatic updates choice and a skip mean for the update found or downloaded. */
  private applyUpdateChoice(settings: SettingsFile): void {
    if (!this.updater) return
    void this.updater.then((updater) => {
      this.applyInstallOnQuit(updater, settings)
      const { state } = this.status
      if (state.kind === 'available' && this.autoDownload(settings, state.version)) {
        this.manual = false
        void this.startDownload(state.version, 'auto').catch(() => undefined)
      }
    })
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

  /**
   * Fetches and caches the release highlight screenshot for `(version, lang, theme)` through the
   * same source order as release notes (mirrors first, GitHub last), returning a `data:` URL or
   * null when missing or invalid.
   */
  releaseNotesHighlight(
    rawVersion: unknown,
    options: ReleaseHighlightRequestOptions,
  ): Promise<string | null> {
    return this.releaseNotesHighlightLoader.load(rawVersion, options)
  }

  /**
   * 聚合获取 `(fromVersion, toVersion]` 区间内的发布日志（按版本号倒序排列，最新在前）。
   * - 单版本或相邻单个 patch 升级直接复用单版本缓存与高可用链路，零多余请求；
   * - 跨多版本优先通过一次 GitHub Releases 列表请求批量拉取并写入本地缓存；
   * - 遇到离线、限流或网络异常时，自动回退至本地持久化缓存、目标版本高可用链路与有限签名镜像补齐，绝不阻断展示。
   */
  async releaseNotesRange(
    rawToVersion: unknown,
    options?: ReleaseNotesRangeRequestOptions,
  ): Promise<ReleaseNotesRange> {
    const toVersion = normalizeReleaseVersion(rawToVersion)
    if (!toVersion) throw new Error(t('updater.invalidVersion'))

    const normalizedFrom =
      options?.fromVersion !== undefined && options.fromVersion !== null
        ? normalizeReleaseVersion(options.fromVersion)
        : null
    const fromVersion =
      normalizedFrom && compareVersions(normalizedFrom, toVersion) < 0 ? normalizedFrom : null
    const revalidate = options?.revalidate === true
    const rawLimit = options?.limit
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.max(1, Math.min(RELEASE_NOTES_RANGE_MAX_LIMIT, Math.floor(rawLimit)))
        : MAX_RELEASE_NOTES_RANGE_COUNT

    // 单版本或相邻单 patch 升级：区间仅含目标版本本身，直接复用单版高可用链路。
    if (!fromVersion || isAdjacentPatchUpgrade(fromVersion, toVersion)) {
      const single = await this.releaseNotes(
        toVersion,
        revalidate ? { revalidate: true } : undefined,
      )
      return {
        fromVersion,
        toVersion,
        releases: [single],
      }
    }

    const cacheKey = `${fromVersion}->${toVersion}:${limit}`
    if (!revalidate) {
      const cached = this.releaseNotesRangeCache.get(cacheKey)
      if (cached && this.now() - cached.fetchedAt < RELEASE_NOTES_REVALIDATE_MS) {
        return cached.range
      }
    }

    const pendingKey = `${cacheKey}:${revalidate ? '1' : '0'}`
    const pending = this.releaseNotesRangePending.get(pendingKey)
    if (pending) return pending

    const request = this.resolveReleaseNotesRange(fromVersion, toVersion, limit, revalidate)
      .then((range) => {
        if (!range.partial) {
          this.releaseNotesRangeCache.set(cacheKey, { fetchedAt: this.now(), range })
        }
        return range
      })
      .finally(() => {
        if (this.releaseNotesRangePending.get(pendingKey) === request) {
          this.releaseNotesRangePending.delete(pendingKey)
        }
      })

    this.releaseNotesRangePending.set(pendingKey, request)
    return request
  }

  private async resolveReleaseNotesRange(
    fromVersion: string,
    toVersion: string,
    limit: number,
    revalidate: boolean,
  ): Promise<ReleaseNotesRange> {
    let listError: unknown = null
    try {
      const fetched = await this.fetchGitHubReleaseRange(fromVersion, toVersion, limit, revalidate)
      const byVersion = new Map<string, ReleaseNotes>()
      for (const item of fetched.releases) {
        byVersion.set(item.version, item)
      }
      let missingTargetInList = false
      // 若列表前页尚未包含目标版本（例如缓存延迟或刚发布），补拉单版目标说明兜底。
      if (!byVersion.has(toVersion)) {
        missingTargetInList = true
        const target = await this.releaseNotes(
          toVersion,
          revalidate ? { revalidate: true } : undefined,
        ).catch(() => null)
        if (target) byVersion.set(target.version, target)
      }
      if (byVersion.size > 0) {
        const sorted = [...byVersion.values()].sort((a, b) => compareVersions(b.version, a.version))
        const truncated = fetched.truncated || sorted.length > limit
        const partial = missingTargetInList && fetched.releases.length === 0 && fetched.hasMore
        const releases = sorted.slice(0, limit)
        return {
          fromVersion,
          toVersion,
          releases,
          ...(partial ? { partial: true } : {}),
          ...(truncated ? { truncated: true } : {}),
        }
      }
    } catch (error) {
      listError = error
      log.warn(
        `Could not load release range ${fromVersion} -> ${toVersion} from GitHub list; falling back to cache/mirror: ${errorMessage(error)}`,
      )
    }

    // 离线、限流或网络异常回退路径：合并本地持久化缓存 + 目标版本高可用链路 + 同 minor 有限镜像补齐。
    const byVersion = new Map<string, ReleaseNotes>()
    const cachedEntries = await this.releaseNotesCache.listInRange(fromVersion, toVersion)
    for (const entry of cachedEntries) {
      byVersion.set(entry.version, toReleaseNotes(entry))
    }

    let targetError: unknown = null
    if (!byVersion.has(toVersion) || revalidate) {
      try {
        const target = await this.releaseNotes(
          toVersion,
          revalidate ? { revalidate: true } : undefined,
        )
        byVersion.set(target.version, target)
      } catch (error) {
        targetError = error
      }
    }

    // 在允许自动镜像源时，针对同 major.minor 的有限 patch 跨度并发补齐缺失中间版本。
    const fromParsed = parseReleaseVersion(fromVersion)
    const toParsed = parseReleaseVersion(toVersion)
    const sameStableMinor =
      fromParsed !== null &&
      toParsed !== null &&
      fromParsed.pre.length === 0 &&
      toParsed.pre.length === 0 &&
      fromParsed.major === toParsed.major &&
      fromParsed.minor === toParsed.minor &&
      toParsed.patch > fromParsed.patch

    if (this.sourceChoice() === 'auto' && sameStableMinor) {
      const missingPatches: string[] = []
      for (
        let patch = toParsed.patch - 1;
        patch > fromParsed.patch && missingPatches.length < MAX_MIRROR_PATCH_PROBE;
        patch--
      ) {
        const candidate = `${toParsed.major}.${toParsed.minor}.${patch}`
        if (!byVersion.has(candidate)) missingPatches.push(candidate)
      }
      if (missingPatches.length > 0) {
        const probed = await Promise.all(
          missingPatches.map((ver) =>
            this.fetchMirrorManifestReleaseNotes(
              ver,
              revalidate,
              RELEASE_NOTES_MIRROR_PROBE_TIMEOUT_MS,
            ).catch(() => null),
          ),
        )
        for (const item of probed) {
          if (item) byVersion.set(item.version, item)
        }
      }
    }

    if (byVersion.size === 0) {
      throw (
        targetError ??
        listError ??
        new Error(t('updater.releaseNotesNotFound', { version: toVersion }))
      )
    }

    const sorted = [...byVersion.values()].sort((a, b) => compareVersions(b.version, a.version))
    const totalExpectedPatches =
      sameStableMinor && fromParsed && toParsed ? toParsed.patch - fromParsed.patch : null
    const truncated =
      sorted.length > limit || (totalExpectedPatches !== null && totalExpectedPatches > limit)
    const releases = sorted.slice(0, limit)
    const completeByPatchCount =
      totalExpectedPatches !== null &&
      toParsed !== null &&
      totalExpectedPatches <= limit &&
      releases.length === totalExpectedPatches &&
      releases.every(
        (item, index) =>
          item.version === `${toParsed.major}.${toParsed.minor}.${toParsed.patch - index}`,
      )

    return {
      fromVersion,
      toVersion,
      releases,
      ...(!completeByPatchCount ? { partial: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    }
  }

  private async fetchGitHubReleaseRange(
    fromVersion: string,
    toVersion: string,
    limit: number,
    revalidate: boolean,
  ): Promise<{ releases: ReleaseNotes[]; truncated: boolean; hasMore: boolean }> {
    const includePrerelease = isPrereleaseVersion(toVersion)
    const collected = new Map<string, ReleaseNotes>()
    let reachedFrom = false
    let truncated = false
    let lastPageHasMore = false

    const collectPage = (items: readonly ReleaseNotes[]): void => {
      for (const item of items) {
        if (!includePrerelease && isPrereleaseVersion(item.version)) continue
        const cmpTo = compareVersions(item.version, toVersion)
        if (Number.isNaN(cmpTo) || cmpTo > 0) continue
        const cmpFrom = compareVersions(item.version, fromVersion)
        if (Number.isNaN(cmpFrom)) continue
        if (cmpFrom <= 0) {
          reachedFrom = true
          continue
        }
        if (!collected.has(item.version)) {
          collected.set(item.version, item)
        }
      }
    }

    for (let page = 1; page <= RELEASE_NOTES_LIST_MAX_PAGES; page++) {
      const pageResult = await this.fetchGitHubReleasesListPage(page, revalidate)
      lastPageHasMore = pageResult.hasMore
      collectPage(pageResult.items)

      // 批量写入持久化缓存，便于后续离线查看或打开单版详情时瞬间命中。
      for (const item of collected.values()) {
        const existing = this.releaseNotesCache.getSync(item.version)
        if (!existing || existing.body !== item.body || !existing.publishedAt) {
          void this.releaseNotesCache.set({
            ...item,
            etag: existing?.body === item.body ? (existing.etag ?? null) : null,
            source: 'github',
          })
        }
      }

      if (collected.size > limit) {
        truncated = true
        break
      }
      if (reachedFrom || !pageResult.hasMore) break
    }

    const sorted = [...collected.values()].sort((a, b) => compareVersions(b.version, a.version))
    if (sorted.length > limit || (!reachedFrom && lastPageHasMore && sorted.length > 0)) {
      truncated = true
    }
    return {
      releases: sorted.slice(0, limit),
      truncated,
      hasMore: !reachedFrom && lastPageHasMore,
    }
  }

  private async fetchGitHubReleasesListPage(
    page: number,
    revalidate: boolean,
  ): Promise<{ items: ReleaseNotes[]; hasMore: boolean }> {
    const cachedPage1 = page === 1 ? this.githubReleasesPage1Cache : null
    if (
      page === 1 &&
      cachedPage1 &&
      !revalidate &&
      this.now() - cachedPage1.fetchedAt < RELEASE_NOTES_LIST_TTL_MS
    ) {
      return { items: cachedPage1.items, hasMore: cachedPage1.hasMore }
    }

    const url = `${GITHUB_RELEASES_LIST_API_URL}?per_page=${RELEASE_NOTES_LIST_PER_PAGE}&page=${page}`
    const fetcher = this.deps.fetchReleaseNotes ?? ((target, init) => fetch(target, init))
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': updaterUserAgent(app.getVersion(), this.platform, this.arch),
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (page === 1 && cachedPage1?.etag && !revalidate) {
      headers['If-None-Match'] = cachedPage1.etag
    }
    if (revalidate) {
      headers['Cache-Control'] = 'no-cache'
      headers['Pragma'] = 'no-cache'
    }

    let response: Response
    try {
      response = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(RELEASE_NOTES_RANGE_TIMEOUT_MS),
      })
    } catch (error) {
      if (isAbortTimeoutError(error)) {
        throw new GitHubReleaseNotesError(t('updater.releaseNotesTimeout'), undefined, {
          cause: error,
        })
      }
      const reason = errorMessage(error)
      throw new GitHubReleaseNotesError(t('updater.releaseNotesFailed', { reason }), undefined, {
        cause: error,
      })
    }

    if (response.status === 304 && page === 1 && cachedPage1) {
      void response.body?.cancel()
      const nextEtag = normalizeEtag(response.headers.get('etag')) ?? cachedPage1.etag
      this.githubReleasesPage1Cache = {
        ...cachedPage1,
        etag: nextEtag,
        fetchedAt: this.now(),
      }
      return { items: cachedPage1.items, hasMore: cachedPage1.hasMore }
    }

    if (!response.ok) {
      void response.body?.cancel()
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
      bytes = await readBody(response, RELEASE_NOTES_LIST_MAX_BYTES)
    } catch (error) {
      if (isAbortTimeoutError(error)) {
        throw new GitHubReleaseNotesError(t('updater.releaseNotesTimeout'), undefined, {
          cause: error,
        })
      }
      const reason = errorMessage(error)
      throw new GitHubReleaseNotesError(t('updater.releaseNotesFailed', { reason }), undefined, {
        cause: error,
      })
    }
    if (!bytes) {
      throw new GitHubReleaseNotesError(t('updater.releaseNotesTooLarge'))
    }

    let payload: unknown
    try {
      payload = JSON.parse(RELEASE_NOTES_UTF8.decode(bytes))
    } catch (error) {
      throw new GitHubReleaseNotesError(t('updater.releaseNotesInvalid'), undefined, {
        cause: error,
      })
    }
    if (!Array.isArray(payload)) {
      throw new GitHubReleaseNotesError(t('updater.releaseNotesInvalid'))
    }

    const items: ReleaseNotes[] = []
    for (const rawItem of payload) {
      if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) continue
      const record = rawItem as Record<string, unknown>
      if (record.draft === true) continue
      const version = normalizeReleaseVersion(record.tag_name)
      if (!version) continue
      // GitHub `prerelease` 标记为 true 但 tag 不含 `-` 时也视为预发布跳过。
      if (record.prerelease === true && !isPrereleaseVersion(version)) continue
      const rawBody = typeof record.body === 'string' ? record.body.trim() : ''
      if (Buffer.byteLength(rawBody, 'utf8') > RELEASE_NOTES_MAX_BYTES) continue
      items.push({
        version,
        publishedAt: normalizePublishedAt(record.published_at),
        body: rawBody,
        htmlUrl: safeReleaseHtmlUrl(record.html_url, version),
      })
    }

    const hasMore = payload.length >= RELEASE_NOTES_LIST_PER_PAGE
    if (page === 1) {
      this.githubReleasesPage1Cache = {
        fetchedAt: this.now(),
        etag: normalizeEtag(response.headers.get('etag')),
        items,
        hasMore,
      }
    }
    return { items, hasMore }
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

  private releaseNotesHighlightSources(): { sources: readonly UpdateSource[]; timeoutMs: number } {
    if (this.sourceChoice() === 'github') {
      return { sources: [GITHUB_SOURCE], timeoutMs: RELEASE_NOTES_TIMEOUT_MS }
    }
    const { sources: mirrors, timeoutMs } = this.releaseNotesMirrorSources()
    return { sources: [...mirrors, GITHUB_SOURCE], timeoutMs }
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
    maxTimeoutMs?: number,
  ): Promise<ReleaseNotes | null> {
    const { sources, timeoutMs } = this.releaseNotesMirrorSources()
    const effectiveTimeout = maxTimeoutMs ? Math.min(timeoutMs, maxTimeoutMs) : timeoutMs
    for (const source of sources) {
      const notes = await this.fetchSignedManifestReleaseNotes(
        source,
        version,
        effectiveTimeout,
        noCache,
      )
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
    const targetVersion = this.targetVersion()
    let wroteWindowsHandoff = false
    if (this.platform === 'win32' && targetVersion) {
      const nsis = updater as AppUpdater & NsisUpdaterInternals
      const installerPath = nsis.installerPath ?? nsis.downloadedUpdateHelper?.file ?? null
      writeUpdateHandoffSync(this.userDataDir(), {
        fromVersion: app.getVersion(),
        toVersion: targetVersion,
        startedAt: this.now(),
        installerPid: null,
        installerName: this.windowsInstallerName(installerPath),
        relaunchAfterInstall: true,
      })
      wroteWindowsHandoff = true
    }
    try {
      // Silent, and start the new version afterwards.
      if (this.platform === 'linux') await this.installOnLinux(updater)
      else updater.quitAndInstall(true, true)
    } catch (error) {
      if (wroteWindowsHandoff) {
        await clearUpdateHandoff(this.userDataDir())
      }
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

  /**
   * electron-updater starts a new AppImage from this process, which hands it this version's open
   * files and pipes and so keeps this version's mount for good. A script that drops them and waits
   * for this version to go starts it instead; electron-updater still does if the script cannot run.
   */
  private async installOnLinux(updater: AppUpdater): Promise<void> {
    const internals = updater as unknown as AppImageUpdaterInternals
    const spawnLog = internals.spawnLog
    const args = spawnLog ? await relaunchArguments().catch(() => null) : null
    if (!spawnLog || !args) {
      updater.quitAndInstall(true, true)
      return
    }
    internals.spawnLog = async (command, commandArgs = [], env = process.env) => {
      if (commandArgs.length === 0 && startRelaunch(command, args, env)) return true
      log.warn('Could not wait for this version to go before starting the new one')
      return spawnLog.call(updater, command, commandArgs, env)
    }
    try {
      updater.quitAndInstall(true, true)
    } finally {
      internals.spawnLog = spawnLog
    }
  }

  /**
   * Records a Windows NSIS update handoff marker right before a normal clean quit when
   * `electron-updater` is configured to launch the downloaded installer on `app.quit()`.
   */
  recordPendingQuitInstall(): void {
    if (
      this.platform !== 'win32' ||
      this.shuttingDown ||
      this.alreadyLaunchedInstaller ||
      this.status.state.kind !== 'ready' ||
      this.loadedUpdater?.autoInstallOnAppQuit !== true
    ) {
      return
    }
    const nsis = this.loadedUpdater as AppUpdater & NsisUpdaterInternals
    const installerPath = nsis.installerPath ?? nsis.downloadedUpdateHelper?.file ?? null
    writeUpdateHandoffSync(this.userDataDir(), {
      fromVersion: app.getVersion(),
      toVersion: this.status.state.version,
      startedAt: this.now(),
      installerPid: null,
      installerName: this.windowsInstallerName(installerPath),
      relaunchAfterInstall: false,
    })
  }

  private userDataDir(): string {
    return this.deps.userDataDir ?? app.getPath('userData')
  }

  private windowsInstallerName(installerPath: string | null): string | null {
    if (!installerPath) return null
    const base = installerPath.split(/[\\/]/).pop() ?? ''
    return isSafeWindowsExecutableName(base) ? base : null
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
      const failed = (): void => {
        if (this.squirrelVersion === version) this.squirrelVersion = null
        finish(`Squirrel.Mac could not prepare ${version}`)
      }
      const timer = setTimeout(
        () => finish(`Squirrel.Mac did not prepare ${version} in ${SQUIRREL_PREPARE_MS / 1000} s`),
        SQUIRREL_PREPARE_MS,
      )
      squirrel.on('update-downloaded', prepared)
      squirrel.on('error', failed)
    })
    this.squirrelPreparing = preparing
    this.squirrelVersion = version
  }

  /** The system is shutting down, which could kill an installer halfway. */
  systemShutdown(): void {
    this.shuttingDown = true
    this.clearConfirmationWatch()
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
    let resetBetaToStable = false
    let betaResetGen = this.channelGeneration
    let pendingDownload: Promise<void> | null = null
    let pendingCheck: Promise<void> | null = null
    if (changed.has('updates')) {
      const nextChannel: UpdateChannel = settings.updates.channel === 'beta' ? 'beta' : 'stable'
      const prevChannel = this.lastChannel
      if (nextChannel !== prevChannel) {
        this.lastChannel = nextChannel
        this.channelGeneration++
        if (prevChannel === 'stable' && nextChannel === 'beta') {
          this.publish()
          // Opting into beta checks immediately; returning to stable never downgrades.
          void this.check()
        } else if (prevChannel === 'beta' && nextChannel === 'stable') {
          if (this.hasDiscardableBetaState()) {
            resetBetaToStable = true
            betaResetGen = this.channelGeneration
            pendingDownload = this.activeDownloadPromise
            pendingCheck = this.checking
            this.resetPendingBetaUpdate()
          } else {
            this.publish()
          }
        } else {
          this.publish()
        }
      }
    }
    if (!this.updater) return
    void this.updater.then(async (updater) => {
      if (changed.has('proxy')) void this.applyProxy(updater, settings)
      if (changed.has('updates') || changed.has('cloud')) this.sourceChanged()
      if (!changed.has('updates')) return
      if (resetBetaToStable) {
        updater.autoInstallOnAppQuit = false
        await Promise.allSettled([
          pendingDownload ?? Promise.resolve(),
          pendingCheck ?? Promise.resolve(),
        ])
        if (this.channelGeneration !== betaResetGen) return
        await this.clearStagedPackage(updater)
        if (this.channelGeneration !== betaResetGen) return
        this.applyInstallOnQuit(updater, this.deps.settings())
        if (this.status.state.kind !== 'off') {
          void this.runCheck(false)
        }
        return
      }
      this.applyUpdateChoice(settings)
    })
  }

  /** Whether switching `beta -> stable` has an uninstalled beta update or in-flight beta check to discard. */
  private hasDiscardableBetaState(): boolean {
    const { kind } = this.status.state
    if (kind === 'off' || kind === 'idle') return false
    if (kind === 'checking') {
      return this.activeCheckChannel === 'beta' || this.stagedChannel === 'beta'
    }
    if (this.stagedChannel === 'stable') return false
    return (
      kind === 'available' ||
      kind === 'downloading' ||
      kind === 'ready' ||
      kind === 'moving' ||
      kind === 'error'
    )
  }

  /** Synchronously cancels and clears any pre-install beta state when switching back to stable. */
  private resetPendingBetaUpdate(): void {
    const token = this.cancellation
    this.cancellation = null
    this.downloadActive = false
    this.activeAttemptId = null
    this.activeAttemptCancelled = true
    this.activeUpdaterDownloadPromise = null
    this.activeDownloadId++
    if (this.loadedUpdater) {
      abandonUpdaterDownloadAttempt(this.loadedUpdater)
    }
    token?.cancel()
    if (this.confirmation) {
      const pending = this.confirmation
      this.confirmation = null
      this.deps.cancelPendingUpdateConfirmation?.(pending.requestId, 'user_cancelled')
    }
    this.stopWaiting(false)
    this.acceptedPhase = false
    this.hostConfirmation = null
    this.restartingPhase = false
    this.outcome = null
    this.manual = false
    this.startedBy = 'auto'
    this.lastAvailable = null
    this.lastFiles = []
    this.run = null
    this.stagedChannel = null
    this.squirrelPreparing = null
    this.alreadyLaunchedInstaller = false
    if (this.loadedUpdater) {
      this.loadedUpdater.autoInstallOnAppQuit = false
    }
    this.dispatch({ type: 'channel-reset', checkedAt: null })
  }

  /** Clears staged installer artifacts, quit-install hooks, and handoff state for a discarded update. */
  private async clearStagedPackage(updater: AppUpdater): Promise<void> {
    updater.autoInstallOnAppQuit = false
    const internals = updater as unknown as NsisUpdaterInternals & AppUpdaterInternals
    try {
      internals.closeServerIfExists?.()
    } catch {
      // Ignore already-closed macOS proxy server.
    }
    try {
      await internals.downloadedUpdateHelper?.clear?.()
    } catch (error) {
      log.debug(`Could not clear electron-updater staged cache: ${errorMessage(error)}`)
    }
    const cacheDir =
      this.deps.cacheDir ?? (process.env.VITEST ? null : updaterCacheDir(this.platform))
    if (cacheDir) {
      await rm(join(cacheDir, 'pending'), { recursive: true, force: true }).catch(() => undefined)
    }
    await clearUpdateHandoff(this.userDataDir()).catch(() => undefined)
    await this.deps.clearUpdateResume?.().catch(() => undefined)
  }

  /** Machine-local release channel (`'stable'` or `'beta'`). */
  private updateChannel(): UpdateChannel {
    return this.deps.settings().updates.channel === 'beta' ? 'beta' : 'stable'
  }

  /**
   * Today's finished check on Stable, the user's own included; null when there was none. One that
   * found only the skipped version does not count, as it reminded of nothing.
   */
  private stableCheckToday(): StableCheck | null {
    if (this.updateChannel() !== 'stable') return null
    const check = this.deps.appState.get().stableCheck
    if (!check || this.isSkipped(check.latest)) return null
    return localDay(check.at) === localDay(this.now()) ? check : null
  }

  /** Today's check on Stable, unless it found an update that is not installed yet. */
  private stableUpToDateToday(): StableCheck | null {
    const check = this.stableCheckToday()
    return check && compareVersions(check.latest, app.getVersion()) <= 0 ? check : null
  }

  /** An update that should have downloaded by itself is still only found, as its download failed. */
  private downloadFailed(): boolean {
    const { state } = this.status
    return state.kind === 'available' && this.autoDownload(this.deps.settings(), state.version)
  }

  private recordCheck(latest: string): void {
    if ((this.activeCheckChannel ?? this.updateChannel()) !== 'stable') return
    this.deps.appState.update({ stableCheck: { at: this.now(), latest } })
  }

  /** Machine-local random seed for staged rollout bucketing, never transmitted. */
  private rolloutSeed(): string {
    const existing = this.deps.appState.get().rolloutSeed
    if (existing) return existing
    if (typeof this.deps.appState.ensureRolloutSeed === 'function') {
      return this.deps.appState.ensureRolloutSeed()
    }
    const generated = randomBytes(16).toString('hex')
    this.deps.appState.update({ rolloutSeed: generated })
    return generated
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

  /** Whether a version found downloads by itself, which a skipped one never does. */
  private autoDownload(settings: SettingsFile, version: string | null): boolean {
    if (version && this.isSkipped(version)) return false
    const { automatic } = settings.updates
    // Where it is not installed, Squirrel.Mac must not even prepare it, as it installs what it
    // prepared on any quit, and the launch after a move downloads as Update.
    return (
      this.mode === 'install' &&
      !this.readOnly &&
      this.afterMove === null &&
      (automatic === 'download' || automatic === 'restart')
    )
  }

  /**
   * electron-updater adds its quit handler when a download finishes, and only while
   * autoInstallOnAppQuit is on, so it stays on during downloads and follows the choice once ready;
   * outside downloading/ready states it stays off so a discarded package can never install on quit.
   */
  private applyInstallOnQuit(updater: AppUpdater, settings: SettingsFile): void {
    const { state } = this.status
    const { kind } = state
    updater.autoInstallOnAppQuit =
      this.mode === 'install' &&
      !this.readOnly &&
      !this.shuttingDown &&
      (kind === 'downloading' ||
        (kind === 'ready' &&
          !this.isSkipped(state.version) &&
          installOnQuit({ choice: settings.updates.automatic, startedBy: this.startedBy })))
  }

  /**
   * Squirrel.Mac installs nothing into an app on a read-only volume, so this tests what it tests:
   * the volume, not whether the app sits in an Applications folder. An AppImage always runs from
   * a read-only mount, so Linux is never tested. A volume other than the system's counts too,
   * because a failed install there may leave no app.
   */
  private async locate(): Promise<void> {
    if (this.platform !== 'darwin' || this.mode !== 'install') return
    if (this.status.state.kind === 'off') return
    // The bundle holds the executable in Contents/MacOS.
    const bundle = resolve(process.execPath, '..', '..', '..')
    try {
      await (this.deps.checkBundleWritable
        ? this.deps.checkBundleWritable(bundle)
        : access(bundle, constants.W_OK))
    } catch (error) {
      if (readOnlyVolume(error)) {
        log.info(`${bundle} is on a read-only volume, so Update moves it to /Applications first`)
        this.readOnly = true
        this.publish({ ...this.status, readOnly: true })
        return
      }
    }
    const deviceOf = this.deps.deviceOf ?? (async (path: string) => (await stat(path)).dev)
    try {
      if (!(await offSystemVolume(bundle, deviceOf))) return
    } catch (error) {
      log.warn(`Could not tell which volume ${bundle} is on: ${errorMessage(error)}`)
      return
    }
    log.info(`${bundle} is not on the system volume, so Update moves it to /Applications first`)
    this.readOnly = true
    this.publish({ ...this.status, readOnly: true, offSystemVolume: true })
  }

  /** The first launch after Update moved the app: carries on with that Update at once. */
  private async continueAfterMove(): Promise<void> {
    await this.located
    if (this.readOnly) {
      log.warn('Still where updates are not installed after moving to /Applications')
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
      async ([
        { autoUpdater, CancellationToken, CancellationError, Provider },
        { sourcesProvider },
      ]) => {
        // Automatic downloads depend on where the app runs.
        await this.located
        this.Token = CancellationToken
        this.CancellationError = CancellationError
        const settings = this.deps.settings()
        const current = app.getVersion()
        guardUpdaterHttpExecutor(autoUpdater, log, {
          resumeDir: join(updaterCacheDir(process.platform), DESKTOP_RESUME_DIR_NAME),
          CancellationError,
        })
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
            channel: () => this.updateChannel(),
            rolloutSeed: () => this.rolloutSeed(),
            manual: () => this.manual,
            readyVersion: () =>
              this.status.state.kind === 'ready' ? this.status.state.version : null,
            now: this.now,
            fetch:
              this.deps.fetchReleaseNotes ??
              ((url, init) =>
                typeof autoUpdater.netSession?.fetch === 'function'
                  ? (autoUpdater.netSession.fetch(url, init) as unknown as Promise<Response>)
                  : fetch(url, init)),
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
        autoUpdater.on('checking-for-update', () => {
          if (
            this.activeCheckGeneration !== null &&
            this.activeCheckGeneration !== this.channelGeneration
          ) {
            return
          }
          this.dispatch({ type: 'checking', manual: this.manual })
        })
        autoUpdater.on('update-available', (info) => {
          if (
            this.activeCheckGeneration !== null &&
            this.activeCheckGeneration !== this.channelGeneration
          ) {
            return
          }
          this.recordCheck(info.version)
          this.cacheUpdaterReleaseNotes(info.version, info.releaseNotes, info.releaseDate)
          if (!this.newerThanReady(info.version)) {
            log.info(`${info.version} is downloaded already and waits for a restart`)
            return
          }
          this.stagedChannel = this.activeCheckChannel ?? this.updateChannel()
          this.lastAvailable = info.version
          this.lastFiles = info.files
          // An automatic download, which the check starts as it ends, is the updater's own.
          this.startedBy = 'auto'
          this.dispatch({ type: 'available', version: info.version })
          this.applyInstallOnQuit(autoUpdater, this.deps.settings())
        })
        autoUpdater.on('update-not-available', (info) => {
          if (
            this.activeCheckGeneration !== null &&
            this.activeCheckGeneration !== this.channelGeneration
          ) {
            return
          }
          if (info?.version) {
            this.cacheUpdaterReleaseNotes(info.version, info.releaseNotes, info.releaseDate)
          }
          const clearReady =
            this.status.state.kind === 'ready' &&
            this.stagedChannel !== null &&
            this.stagedChannel !== this.updateChannel()
          if (clearReady) {
            this.stagedChannel = null
            autoUpdater.autoInstallOnAppQuit = false
            void this.clearStagedPackage(autoUpdater)
          }
          this.recordCheck(app.getVersion())
          this.lastAvailable = null
          this.lastCheckedAt = Date.now()
          this.dispatch({ type: 'not-available', at: this.lastCheckedAt, clearReady })
        })
        autoUpdater.on('download-progress', (progress) => {
          if (
            this.activeDownloadGeneration !== null &&
            this.activeDownloadGeneration !== this.channelGeneration
          ) {
            return
          }
          if (
            !this.downloadActive ||
            this.cancellation?.cancelled ||
            this.activeAttemptCancelled ||
            this.activeAttemptId === null
          ) {
            return
          }
          this.dispatch({ type: 'progress', percent: progress.percent })
        })
        autoUpdater.on('update-downloaded', (info) => {
          if (
            this.activeDownloadGeneration !== null &&
            this.activeDownloadGeneration !== this.channelGeneration
          ) {
            log.info(
              `Discarded completed update ${info.version} because release channel changed mid-download`,
            )
            autoUpdater.autoInstallOnAppQuit = false
            void this.clearStagedPackage(autoUpdater)
            return
          }
          if (this.downloadActive) {
            if (
              this.cancellation?.cancelled ||
              this.activeAttemptCancelled ||
              this.activeAttemptId === null
            ) {
              log.info(
                `Ignored late update-downloaded event for ${info.version} from cancelled or superseded attempt`,
              )
              return
            }
          } else if (
            this.ignoreLateDownloadEvents ||
            this.abandonedDownloads.size > 0 ||
            (this.status.state.kind === 'ready' && !this.newerThanReady(info.version))
          ) {
            log.info(
              `Ignored late update-downloaded event for ${info.version} outside active download`,
            )
            return
          }
          if (this.stagedChannel === null) {
            this.stagedChannel = this.updateChannel()
          }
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
          if (
            this.activeCheckGeneration !== null &&
            this.activeCheckGeneration !== this.channelGeneration
          ) {
            return
          }
          if (isCancellationError(error, this.CancellationError)) {
            log.debug(`Ignored updater cancellation error: ${errorMessage(error)}`)
            return
          }
          if (this.checking === null) {
            const allowReadyError =
              this.status.state.kind === 'ready' &&
              (this.squirrelPreparing !== null || this.restartingPhase)
            if (!allowReadyError) {
              log.debug(`Ignored late updater error outside active step: ${errorMessage(error)}`)
              return
            }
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
    if (this.checking && this.activeCheckGeneration === this.channelGeneration) {
      // A manual check during an automatic one takes over its error reporting.
      if (manual) this.manual = true
      return this.checking
    }
    this.manual = manual
    const checkGen = this.channelGeneration
    this.activeCheckGeneration = checkGen
    this.activeCheckChannel = this.updateChannel()
    const errorsBefore = this.errorEvents
    let loaded = false
    const checkPromise = this.load()
      .then((updater) => {
        loaded = true
        if (checkGen !== this.channelGeneration) return null
        return updater.checkForUpdates()
      })
      .then(
        (result) => {
          if (checkGen !== this.channelGeneration) return
          if (
            !result?.isUpdateAvailable ||
            !this.autoDownload(this.deps.settings(), result.updateInfo.version)
          ) {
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
          if (checkGen !== this.channelGeneration) return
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
        if (this.checking === checkPromise) {
          this.checking = null
          this.activeCheckGeneration = null
          this.activeCheckChannel = null
        }
      })
    this.checking = checkPromise
    return checkPromise
  }

  private async startDownload(version: string, startedBy: StartedBy): Promise<void> {
    if (this.downloadActive) return
    this.downloadActive = true
    this.ignoreLateDownloadEvents = false
    this.activeAttemptCancelled = false
    const downloadGen = this.channelGeneration
    const downloadId = ++this.activeDownloadId
    this.activeDownloadGeneration = downloadGen
    if (this.stagedChannel === null) {
      this.stagedChannel = this.updateChannel()
    }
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
    if (startedBy === 'auto') {
      this.activeRequestId = null
      this.activeInitiator = null
    }
    this.cancellation = token
    if (replaces)
      log.info(`Downloading ${version} to replace ${replaces}, which waits for a restart`)
    this.dispatch({ type: 'download-started', version, manual: startedBy === 'user', replaces })
    let completedSuccessfully = false
    let run: Promise<void> | null = null
    run = (async (): Promise<void> => {
      try {
        const updater = await this.load()
        if (downloadGen !== this.channelGeneration) return
        if (!token && this.Token) {
          token = new this.Token()
          this.cancellation = token
        }
        this.applyInstallOnQuit(updater, this.deps.settings())
        if (this.mode === 'link') await this.downloadDiskImage(token)
        else await this.downloadFromSources(updater, token)
        completedSuccessfully = true
      } catch (error) {
        if (downloadGen !== this.channelGeneration) {
          return
        }
        if (token?.cancelled) {
          this.dispatch({ type: 'download-cancelled' })
          return
        }
        const message = errorMessage(error)
        log.warn(`${this.manual ? 'Manual' : 'Automatic'} update download failed: ${message}`)
        this.dispatch({ type: 'error', message, manual: this.manual })
        if (this.manual) throw new Error(message, { cause: error })
      } finally {
        if (this.activeDownloadId === downloadId) {
          this.downloadActive = false
          this.activeDownloadGeneration = null
          this.activeAttemptId = null
          this.activeAttemptCancelled = false
          if (!completedSuccessfully && this.abandonedDownloads.size > 0) {
            this.ignoreLateDownloadEvents = true
          }
        }
        if (this.activeDownloadPromise === run) this.activeDownloadPromise = null
        if (this.cancellation === token) this.cancellation = null
        if (token && typeof token.dispose === 'function') token.dispose()
      }
    })()
    this.activeDownloadPromise = run
    return run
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
    const attemptId = ++this.nextAttemptId
    this.activeAttemptId = attemptId
    this.activeAttemptCancelled = false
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
    let pendingInternalDownload: Promise<unknown> | null = null

    const startCancelGrace = (reason: () => Error): void => {
      if (settled || cancelGraceTimer !== undefined) return
      cancelGraceTimer = setTimeout(() => {
        if (settled) return
        log.warn('Updater download did not settle after cancellation; aborting wait')
        abandonUpdaterDownloadAttempt(updater)
        if (this.activeAttemptId === attemptId) {
          this.activeAttemptId = null
          this.activeAttemptCancelled = true
        }
        const internals = updater as unknown as AppUpdaterInternals
        if (pendingDownload) {
          const abandonedPromise = pendingDownload
          const abandonedInternalPromise = pendingInternalDownload ?? pendingDownload
          this.abandonedDownloads.add(abandonedPromise)
          const restoreActiveDownloadPromise = (): void => {
            if (this.activeUpdaterDownloadPromise && internals.downloadPromise === null) {
              internals.downloadPromise = this.activeUpdaterDownloadPromise
            }
          }
          const onAbandonedSettle = (): void => {
            this.abandonedDownloads.delete(abandonedPromise)
            restoreActiveDownloadPromise()
          }
          if (abandonedInternalPromise !== abandonedPromise) {
            void abandonedInternalPromise.then(
              restoreActiveDownloadPromise,
              restoreActiveDownloadPromise,
            )
          }
          void abandonedPromise.then(onAbandonedSettle, onAbandonedSettle)
          if (internals.downloadPromise === abandonedInternalPromise) {
            internals.downloadPromise = null
          }
        }
        forceReject?.(reason())
      }, CANCEL_SETTLE_GRACE_MS)
    }

    const cancelAttempt = (reason: () => Error): void => {
      clearTimeout(stallTimer)
      stallTimer = undefined
      if (this.activeAttemptId === attemptId) {
        this.activeAttemptCancelled = true
      }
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
      if (
        settled ||
        downloaded ||
        this.activeAttemptId !== attemptId ||
        this.activeAttemptCancelled
      )
        return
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
      if (settled || this.activeAttemptId !== attemptId || this.activeAttemptCancelled) return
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
        const internals = updater as unknown as AppUpdaterInternals
        const internalDownload: Promise<unknown> = internals.downloadPromise ?? download
        pendingDownload = download
        pendingInternalDownload = internalDownload
        this.activeUpdaterDownloadPromise = internalDownload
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
      if (this.activeAttemptId === attemptId) {
        this.activeAttemptId = null
      }
      if (this.activeUpdaterDownloadPromise === pendingInternalDownload) {
        this.activeUpdaterDownloadPromise = null
      }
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
      autoDownload: this.autoDownload(
        this.deps.settings(),
        event.type === 'available' ? event.version : null,
      ),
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
      case 'channel-reset':
        lifecycleChanged = true
        break
      case 'not-available':
        if (event.clearReady) {
          this.acceptedPhase = false
          this.outcome = null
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
      ...(base.offSystemVolume ? { offSystemVolume: true } : {}),
      current: base.current,
      updatedFrom: base.updatedFrom,
      dismissed: base.dismissed,
      skipped: this.skippedVersion(),
      ...(state.kind === 'ready' &&
      state.version === this.squirrelVersion &&
      this.isSkipped(state.version)
        ? { skippedInstallsOnQuit: true }
        : {}),
      restartWhenIdle: base.restartWhenIdle,
      phase,
      requestId: this.confirmation?.requestId ?? this.activeRequestId,
      initiator:
        this.confirmation?.initiator ?? this.hostConfirmation?.initiator ?? this.activeInitiator,
      confirmation: this.confirmation,
      hostConfirmation: this.hostConfirmation,
      outcome,
      channel: this.updateChannel(),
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
