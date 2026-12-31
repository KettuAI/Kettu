// Main-process active-usage tracker and beta verification client. Tracks local accumulated
// runtime minutes per app version in app-state.json (never sending session or usage details) and
// coordinates authenticated GET /api/v1/beta/status and POST /api/v1/beta/vote requests when
// signed in and cloud services are enabled.

import {
  BETA_VOTE_REASON_MAX,
  BETA_VOTING_CLOSED_ERROR_CODE,
  DEFAULT_BETA_PROMPT_SNOOZE_MINUTES,
  isBetaVerdict,
  isBetaVotingClosedError,
  isBetaVotingOpen,
  type BetaVerificationSnapshot,
  type BetaVerificationStatus,
  type BetaVoteInput,
  type BetaVoteRequest,
} from '@shared/updates'
import { AccountServiceError } from './account/service'
import { NotSignedIn } from './account'
import type { AppStateStore } from './app-state'
import type { Logger } from './log'

export const DEFAULT_BETA_INITIAL_FETCH_DELAY_MS = 30_000
export const DEFAULT_BETA_CACHE_TTL_MS = 10 * 60 * 1000
export const DEFAULT_BETA_TICK_INTERVAL_MS = 60_000
/** Minimum cache age before crossing `minActiveMinutes` forces a server revalidation first. */
export const DEFAULT_BETA_PROMPT_REVALIDATE_AGE_MS = 60_000
/** How often the counted minutes are saved: a crash loses fewer, and a quit or sleep none. */
const SAVE_EVERY_MINUTES = 10
/** Retry interval after a transient status fetch failure before re-attempting on tick/resume. */
export const DEFAULT_BETA_RETRY_DELAY_MS = 2 * 60 * 1000

export interface BetaVerificationDeps {
  appState: AppStateStore
  currentVersion: () => string
  platform?: string
  arch?: string
  isSignedIn: () => boolean
  isCloudEnabled: () => boolean
  /** Whether the local update channel is currently set to `beta`. */
  isBetaChannel?: () => boolean
  fetchStatus: (version: string) => Promise<BetaVerificationStatus>
  submitVote: (input: BetaVoteInput) => Promise<BetaVerificationStatus>
  /** Optional hook to build and upload a lightweight diagnostic report bundle for block votes. */
  submitDiagnosticReport?: (description: string) => Promise<string | null>
  onChanged?: (snapshot: BetaVerificationSnapshot) => void
  now?: () => number
  log?: Pick<Logger, 'debug' | 'info' | 'warn'>
  initialFetchDelayMs?: number
  cacheTtlMs?: number
  tickIntervalMs?: number
  promptRevalidateAgeMs?: number
  retryDelayMs?: number
}

interface CachedBetaStatus {
  version: string
  status: BetaVerificationStatus | null
  fetchedAt: number
}

/** Parses untrusted IPC arguments for `update:beta-vote`. */
export function parseBetaVoteRequest(raw: unknown): BetaVoteRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid beta vote payload')
  }
  const input = raw as Record<string, unknown>
  if (!isBetaVerdict(input.verdict)) {
    throw new Error('Invalid beta vote verdict')
  }
  let reason: string | null = null
  if (input.reason !== undefined && input.reason !== null) {
    if (typeof input.reason !== 'string') {
      throw new Error('Beta vote reason must be a string')
    }
    const trimmed = input.reason.trim()
    if (trimmed.length > BETA_VOTE_REASON_MAX) {
      throw new Error(`Beta vote reason exceeds ${BETA_VOTE_REASON_MAX} characters`)
    }
    reason = trimmed.length > 0 ? trimmed : null
  }
  if (input.verdict === 'block' && !reason) {
    throw new Error('Please describe the issue before submitting')
  }
  const attachReport = input.attachReport === true
  return {
    verdict: input.verdict,
    reason: input.verdict === 'block' ? reason : null,
    attachReport: input.verdict === 'block' ? attachReport : false,
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class BetaVerificationService {
  private readonly platform: string
  private readonly arch: string
  private readonly now: () => number
  private readonly initialFetchDelayMs: number
  private readonly cacheTtlMs: number
  private readonly tickIntervalMs: number
  private readonly promptRevalidateAgeMs: number
  private readonly retryDelayMs: number
  private cached: CachedBetaStatus | null = null
  private lastAttemptAt: number | null = null
  private lastError: string | null = null
  private inflight: Promise<BetaVerificationSnapshot> | null = null
  private initialTimer: ReturnType<typeof setTimeout> | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private paused = false
  private started = false
  private stopped = false
  private generation = 0
  private voteSeq = 0

  constructor(private readonly deps: BetaVerificationDeps) {
    this.platform = deps.platform ?? process.platform
    this.arch = deps.arch ?? process.arch
    this.now = deps.now ?? Date.now
    this.initialFetchDelayMs = deps.initialFetchDelayMs ?? DEFAULT_BETA_INITIAL_FETCH_DELAY_MS
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_BETA_CACHE_TTL_MS
    this.tickIntervalMs = deps.tickIntervalMs ?? DEFAULT_BETA_TICK_INTERVAL_MS
    this.promptRevalidateAgeMs = deps.promptRevalidateAgeMs ?? DEFAULT_BETA_PROMPT_REVALIDATE_AGE_MS
    this.retryDelayMs = deps.retryDelayMs ?? DEFAULT_BETA_RETRY_DELAY_MS
    this.ensureCurrentVersionMinutes()
  }

  /** Starts the 1-minute active-usage ticker and schedules the lazy initial beta status fetch. */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.ensureCurrentVersionMinutes()
    this.tickTimer = setInterval(() => {
      if (!this.paused && !this.stopped) this.recordActiveMinute()
    }, this.tickIntervalMs)
    this.tickTimer.unref?.()

    if (this.initialFetchDelayMs >= 0) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = null
        if (this.stopped) return
        if (this.deps.isCloudEnabled() && this.deps.isSignedIn()) {
          void this.getStatus(true)
        }
      }, this.initialFetchDelayMs)
      this.initialTimer.unref?.()
    }
  }

  /** Stops all timers during application shutdown. */
  stop(): void {
    this.stopped = true
    this.generation += 1
    if (this.initialTimer) {
      clearTimeout(this.initialTimer)
      this.initialTimer = null
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
  }

  /** Pauses active-minute counting while the OS is suspended, and saves what was counted. */
  pause(): void {
    this.paused = true
    // The computer may not wake up again. A write that fails is logged and tried again.
    void this.deps.appState.flush().catch(() => {})
  }

  /** Resumes active-minute counting after OS wake and refreshes stale or failed beta status. */
  resume(): void {
    this.paused = false
    if (this.stopped || !this.deps.isCloudEnabled() || !this.deps.isSignedIn()) return
    const version = this.deps.currentVersion()
    const cached = this.cached && this.cached.version === version ? this.cached : null
    if (!cached) {
      if (this.shouldRetryMissingCache()) {
        void this.getStatus(true)
      }
      return
    }
    if (this.now() - cached.fetchedAt >= this.cacheTtlMs && this.shouldRevalidateCache(cached)) {
      void this.getStatus(true)
    }
  }

  /** Increments the local active minutes counter for the currently running version by 1. */
  recordActiveMinute(): BetaVerificationSnapshot {
    const version = this.deps.currentVersion()
    const current = this.ensureCurrentVersionMinutes()
    const nextMinutes = current + 1
    this.deps.appState.update(
      { versionActiveMinutes: { version, minutes: nextMinutes } },
      { saveLater: nextMinutes % SAVE_EVERY_MINUTES !== 0 },
    )
    const cached = this.cached && this.cached.version === version ? this.cached : null
    const cachedStatus = cached?.status ?? null
    const canFetch = !this.stopped && this.deps.isCloudEnabled() && this.deps.isSignedIn()
    if (canFetch) {
      if (!cached) {
        if (this.shouldRetryMissingCache()) {
          void this.getStatus(true)
        }
      } else if (isBetaVotingOpen(cachedStatus)) {
        const ageMs = this.now() - cached.fetchedAt
        const expired = ageMs >= this.cacheTtlMs
        const dismissedPrompt = this.deps.appState.get().dismissedBetaPromptVersion === version
        const promptThreshold = Math.max(
          cachedStatus!.minActiveMinutes,
          this.snoozedUntilFor(version) ?? 0,
        )
        const crossingPromptThreshold =
          !dismissedPrompt &&
          cachedStatus!.myVote === null &&
          current < promptThreshold &&
          nextMinutes >= promptThreshold
        if (crossingPromptThreshold && (expired || ageMs >= this.promptRevalidateAgeMs)) {
          // Revalidate before surfacing the bottom-left voting card so a beta that already closed
          // or settled never pops up from a stale cached status.
          this.cached = null
          void this.getStatus(true)
          return this.snapshot()
        }
        if (expired) {
          void this.getStatus(true)
        }
      } else if (
        this.now() - cached.fetchedAt >= this.cacheTtlMs &&
        this.shouldRevalidateCache(cached)
      ) {
        void this.getStatus(true)
      }
    }
    const snapshot = this.snapshot()
    this.deps.onChanged?.(snapshot)
    return snapshot
  }

  /** Returns the current in-memory snapshot without triggering network requests. */
  snapshot(): BetaVerificationSnapshot {
    const version = this.deps.currentVersion()
    const activeMinutes = this.ensureCurrentVersionMinutes()
    const cloudEnabled = this.deps.isCloudEnabled()
    const signedIn = cloudEnabled && this.deps.isSignedIn()
    const dismissedPrompt = this.deps.appState.get().dismissedBetaPromptVersion === version
    const snoozedUntilMinutes = this.snoozedUntilFor(version)
    const status =
      cloudEnabled && signedIn && this.cached?.version === version ? this.cached.status : null
    return {
      version,
      activeMinutes,
      dismissedPrompt,
      snoozedUntilMinutes,
      signedIn,
      cloudEnabled,
      status,
      ...(cloudEnabled && signedIn && this.lastError ? { error: this.lastError } : {}),
    }
  }

  /**
   * Returns beta verification status, fetching lazily from the account service when signed in and
   * cloud services are enabled. Network and 404 errors resolve cleanly without throwing.
   */
  async getStatus(revalidate = false): Promise<BetaVerificationSnapshot> {
    const version = this.deps.currentVersion()
    this.ensureCurrentVersionMinutes()
    if (!this.deps.isCloudEnabled() || !this.deps.isSignedIn()) {
      this.cached = null
      this.lastError = null
      return this.snapshot()
    }
    if (
      !revalidate &&
      this.cached &&
      this.cached.version === version &&
      this.now() - this.cached.fetchedAt < this.cacheTtlMs
    ) {
      return this.snapshot()
    }
    if (this.inflight) return this.inflight
    const generation = this.generation
    this.lastAttemptAt = this.now()
    let run: Promise<BetaVerificationSnapshot> | null = null
    run = (async (): Promise<BetaVerificationSnapshot> => {
      try {
        const status = await this.deps.fetchStatus(version)
        if (generation !== this.generation || this.stopped) return this.snapshot()
        this.cached = { version, status, fetchedAt: this.now() }
        this.lastError = null
        const next = this.snapshot()
        this.deps.onChanged?.(next)
        return next
      } catch (error) {
        if (generation !== this.generation || this.stopped) return this.snapshot()
        if (error instanceof NotSignedIn) {
          this.cached = null
          this.lastError = null
          return this.snapshot()
        }
        if (error instanceof AccountServiceError && error.status === 404) {
          this.cached = { version, status: null, fetchedAt: this.now() }
          this.lastError = null
          const next = this.snapshot()
          this.deps.onChanged?.(next)
          return next
        }
        const message = errorText(error)
        this.deps.log?.debug(`Could not fetch beta verification status: ${message}`)
        const changed = this.lastError !== message
        this.lastError = message
        const next = this.snapshot()
        if (changed) this.deps.onChanged?.(next)
        return next
      } finally {
        if (this.inflight === run) this.inflight = null
      }
    })()
    this.inflight = run
    return run
  }

  /** Submits or updates the user's beta verification verdict, optionally attaching a report. */
  async vote(rawInput: unknown): Promise<BetaVerificationSnapshot> {
    const input = parseBetaVoteRequest(rawInput)
    if (!this.deps.isCloudEnabled()) {
      throw new Error('Beta verification is unavailable in Local mode')
    }
    if (!this.deps.isSignedIn()) {
      throw new NotSignedIn()
    }
    const generation = this.generation
    const voteSeq = ++this.voteSeq
    const isCurrent = (): boolean =>
      generation === this.generation && !this.stopped && voteSeq === this.voteSeq
    const version = this.deps.currentVersion()
    const activeMinutes = this.ensureCurrentVersionMinutes()
    let reportId: string | null = null
    if (
      input.verdict === 'block' &&
      input.attachReport &&
      input.reason &&
      this.deps.submitDiagnosticReport
    ) {
      try {
        reportId = await this.deps.submitDiagnosticReport(input.reason)
      } catch (error) {
        this.deps.log?.warn(`Diagnostic report upload skipped for beta vote: ${errorText(error)}`)
        reportId = null
      }
      if (!isCurrent()) return this.snapshot()
    }
    try {
      const status = await this.deps.submitVote({
        version,
        verdict: input.verdict,
        os: this.platform,
        arch: this.arch,
        activeMinutes,
        reason: input.verdict === 'block' ? (input.reason ?? null) : null,
        ...(reportId ? { reportId } : {}),
      })
      if (!isCurrent()) return this.snapshot()
      this.cached = { version, status, fetchedAt: this.now() }
      this.lastError = null
      const next = this.snapshot()
      this.deps.onChanged?.(next)
      return next
    } catch (error) {
      if (!isCurrent()) return this.snapshot()
      const looksClosed = isBetaVotingClosedError(error)
      const isClientRejection =
        error instanceof AccountServiceError &&
        (error.status === 400 ||
          error.status === 403 ||
          error.status === 404 ||
          error.status === 409 ||
          error.status === 410)
      if (looksClosed || isClientRejection) {
        this.cached = null
        const refreshed = await this.getStatus(true)
        if (!isCurrent()) return this.snapshot()
        if (refreshed.status === null && refreshed.error) {
          this.deps.onChanged?.(refreshed)
        }
        if (looksClosed || (!refreshed.error && !isBetaVotingOpen(refreshed.status))) {
          throw new Error(BETA_VOTING_CLOSED_ERROR_CODE, { cause: error })
        }
      }
      throw error
    }
  }

  /** Permanently dismisses the bottom-left beta confirmation prompt for the running version. */
  dismissPrompt(): BetaVerificationSnapshot {
    const version = this.deps.currentVersion()
    this.ensureCurrentVersionMinutes()
    this.deps.appState.update({ dismissedBetaPromptVersion: version })
    const next = this.snapshot()
    this.deps.onChanged?.(next)
    return next
  }

  /** Snoozes the bottom-left beta confirmation prompt by additional active minutes. */
  snoozePrompt(minutes = DEFAULT_BETA_PROMPT_SNOOZE_MINUTES): BetaVerificationSnapshot {
    const version = this.deps.currentVersion()
    const activeMinutes = this.ensureCurrentVersionMinutes()
    const delay = Math.max(1, Math.floor(minutes))
    this.deps.appState.update({
      betaPromptSnooze: { version, untilMinutes: activeMinutes + delay },
    })
    const next = this.snapshot()
    this.deps.onChanged?.(next)
    return next
  }

  /** Refreshes beta status when switching into the beta channel and no open beta is cached. */
  onChannelChanged(): void {
    if (this.stopped || !this.deps.isCloudEnabled() || !this.deps.isSignedIn()) return
    if (!this.deps.isBetaChannel?.()) return
    const version = this.deps.currentVersion()
    const cached = this.cached && this.cached.version === version ? this.cached : null
    if (!cached || cached.status === null || cached.status.gateStatus === null) {
      void this.getStatus(true)
    }
  }

  /** Resets cache and refreshes or clears beta state when sign-in or Local mode changes. */
  onAccountOrCloudChanged(): void {
    this.generation += 1
    this.cached = null
    this.lastAttemptAt = null
    this.lastError = null
    this.inflight = null
    const next = this.snapshot()
    this.deps.onChanged?.(next)
    if (!this.stopped && next.cloudEnabled && next.signedIn) {
      void this.getStatus(true)
    }
  }

  private snoozedUntilFor(version: string): number | null {
    const snooze = this.deps.appState.get().betaPromptSnooze
    if (!snooze || snooze.version !== version) return null
    return Math.max(1, Math.floor(snooze.untilMinutes))
  }

  private shouldRetryMissingCache(): boolean {
    if (this.lastAttemptAt !== null) {
      return this.now() - this.lastAttemptAt >= this.retryDelayMs
    }
    return this.started && this.initialTimer === null
  }

  private shouldRevalidateCache(cached: CachedBetaStatus): boolean {
    if (isBetaVotingOpen(cached.status)) return true
    // A newly published pre-release may not appear in release_gate for a few minutes; keep
    // re-checking untracked versions while on the beta channel without polling finalized releases.
    return (
      Boolean(this.deps.isBetaChannel?.()) &&
      (cached.status === null || cached.status.gateStatus === null)
    )
  }

  private ensureCurrentVersionMinutes(): number {
    const version = this.deps.currentVersion()
    const stored = this.deps.appState.get().versionActiveMinutes
    if (!stored || stored.version !== version) {
      this.deps.appState.update({ versionActiveMinutes: { version, minutes: 0 } })
      return 0
    }
    return Math.max(0, Math.floor(stored.minutes))
  }
}
