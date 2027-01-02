import { mkdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import type {
  AgentAccount,
  LimitsErrorAction,
  PlanLimit,
  ResetsError,
  ResetSpendCode,
} from '@shared/agent-host'
import {
  formatGrokAccount,
  GROK_CACHED_SIGN_IN,
  GROK_READS_VERSION,
  grokSignInProvider,
  parseGrokAuthInfo,
  parseGrokBilling,
  type GrokSignIn,
} from '../vendor-usage/grok'
import { parseMistralAccount } from '../vendor-usage/mistral-vibe'
import { readCodebuddyAccountId } from '../vendor-usage/codebuddy'
import {
  forgetKeychainRefusal,
  KeychainRefused,
  parseCursorAbout,
  type CursorSignIn,
} from '../vendor-usage/cursor'
import { storedSignInReader } from '../vendor-usage/readers'
import {
  readerOpen,
  SignInMissingError,
  UsageReadError,
  type StoredSignInReader,
} from '../vendor-usage/stored-sign-in'
import {
  CODEX_RESETS_VERSION,
  readCodexResets,
  spendCodexReset,
  type CodexPlace,
  type CodexWhamUsage,
} from '../vendor-usage/codex'
import {
  chatGptPlanLabel,
  isExhaustedPlanLimit,
  mergeCodexWhamSupplement,
  planName,
  pruneStaleCodexSpendLimits,
} from '../codex/account'
import type { VendorUsage } from '../vendor-usage/common'
import {
  ANTIGRAVITY_ACP_USAGE_VERSION,
  ANTIGRAVITY_USAGE_VERSION,
  antigravityAuthStateFile,
  antigravityLimitsExpectMultipleModels,
  antigravityLimitsRead,
  antigravityQuotaGroupsChanged,
  antigravityQuotaGroupsShrank,
  antigravityQuotaSignature,
  antigravitySignIn,
  antigravitySignInMethod,
  antigravityTierMultiple,
} from '../vendor-usage/antigravity'
import { parseCursorModelList, type CursorCliModel } from '../acp/cursor-config'
import { hermesConfigState, readHermesConfigOption } from '../acp/hermes-config'
import { hasEmptyAgyModelTable, validAgyModelChoices } from '../acp/agy-model'
import {
  antigravityAuthFailureKind,
  antigravityLimitsErrorAction,
  AntigravityRegionError,
  readAntigravityUsage,
  type AntigravityUsageResult,
} from '../antigravity-usage'
import {
  AGY_ISOLATION_MIN_VERSION,
  antigravityUsageProbeHome,
  hashAgyTokenFile,
  isAgyTransientNetworkError,
  readAgyHomeTokenSummary,
  readAgyLogIdentity,
  readDefaultAgyObservedIdentity,
  supportsAgyIsolation,
  type AgyObservedIdentity,
} from '../antigravity-token'
import { signsInWithKeyOnly } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import { runProgram, type ProgramRun } from '../adapter-install'
import { fingerprintZCodeProviderConfig, resolveZCodeConfigEnv } from '../zcode/credentials'
import { buildZCodeConfigOptions } from '../zcode/connection'
import { parseCodebuddyUserInfo } from '../codebuddy/user-settings'
import type { CommandWords, LaunchSpec } from '../catalog'
import { AgentRequestError, type AgentConnection, type AgentInit } from '../connection'
import type { AgentDriver } from '../driver'
import { HostError } from '../errors'
import { getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import type { HostNetwork } from '../network'
import { pathKey } from '../paths'
import { isTransientOrProxyNetworkError } from '../proxy-health'
import { hasContextReport, limitsReport, runReport, type LimitsReport } from '../reports'
import { coverWithExtraUsage, mergeReadLimits } from '../session-updates'
import { withHome } from '../shell-env'
import { compareVersions, versionAtLeast } from '../versions'
import {
  type CodexLocalSyncOptions,
  type CodexLocalSyncResult,
  type Harness,
  type Slot,
  runningVersion,
  type ZCodeConfigCheck,
} from './slot'
import type { AgentTimings, AgentSessionHooks, AgentManagerDeps, AgentRuntime } from './deps'
import {
  throughGateway,
  claudeWithoutSubscription,
  codexWithoutChatGptAuth,
  accountSnapshot,
  accountIdentityChanged,
  accountModelsMayHaveChanged,
  isPermanentLimitsError,
  sameLimitsErrorAction,
  sameEmail,
} from './accounts'
import {
  isAccountIdentitySwitch,
  readStandaloneCliLimits,
  usesStandaloneCliLimitsProbe,
} from './auth-refresh'
import { askLive, canAskLive, finishChildReadyRetry } from './antigravity-live'
import type { ClaudeConfiguredSyncOptions, ClaudeConfiguredSyncResult } from './claude-auth-sync'
import { prepareCodexLimitsRead } from './codex-auth-sync'
import {
  applyCursorSignInResult,
  readCodebuddyDiskState,
  readGrokCliIdentity as readGrokCliIdentityHelper,
  readGrokCliUsage as readGrokCliUsageHelper,
  type GrokCliHost,
} from './harness-auth-sync'
import { liveSessionCount, runInHiddenSession, withHiddenSession } from './hidden-activity'
import {
  accountMoved,
  awaitsRun,
  readForCurrentAccount,
  readForOther,
  runsOnOldAccount,
  settleLimitsOwner,
} from './limits-owner'
import {
  EXPIRED_LIMITS_DEBOUNCE_MS,
  LIMITS_BACKOFF_BASE_CAP_MS,
  LIMITS_BACKOFF_MAX_MS,
  RESETS_GAP_MS,
  RESETS_RETRY_MS,
  AGY_ACP_DEFER_COOLDOWN_MS,
  DEFERRED_LIMITS_LOG_INTERVAL_MS,
  SHARED_ACCOUNT_READ_MS,
} from './timings'
import { agentError, limitsErrorActionOf } from './errors'
import { OWN_EXTRA_USAGE } from './observed-limits'
import { endQuotaOnly } from './quota-only'
import { ReadTurns, type ReadTurn } from './read-turns'

/** What it needs of the agent manager. */
export interface UsageLimitsHost {
  readonly deps: AgentManagerDeps
  network(): HostNetwork
  readonly slots: Map<AgentId, Slot>
  readonly timings: AgentTimings
  readonly deferredLimitsHomes: Map<string, { triggerFresh: boolean; becameIdle: boolean }>
  stopped(): boolean
  hooks(): AgentSessionHooks
  has(agentId: AgentId): boolean
  registeredSlot(agentId: AgentId): Slot
  isDisabled(agentId: AgentId): boolean
  slot(agentId: AgentId): Slot
  detectAll(): Promise<void>
  /** `quotaOnly` leaves a process it starts marked as one nothing but the quota needs. */
  ensureReady(agentId: AgentId, quotaOnly: boolean): Promise<AgentRuntime>
  programVersion(h: Harness, spec?: LaunchSpec | null): string | null
  startEnv(slot: Slot): Env
  driver(slot: Slot): AgentDriver
  sessionsChanged(agentId: AgentId): void
  stopProcess(slot: Slot): Promise<void>
  setAccount(slot: Slot, account: AgentAccount, options?: { skipClaudeProfile?: boolean }): void
  syncClaudeConfiguredAccount(
    slot: Slot,
    options?: ClaudeConfiguredSyncOptions,
  ): Promise<ClaudeConfiguredSyncResult>
  syncCodexLocalAccount(slot: Slot, options?: CodexLocalSyncOptions): Promise<CodexLocalSyncResult>
  readClaudeAuthStatus(
    slot: Slot,
    options?: { force?: boolean; reportSignedOut?: boolean },
  ): Promise<void>
  isOfficialDisabled(agentId: AgentId): boolean
  resetCodexCreditsTracking(slot: Slot): void
  syncCodexExhaustionReset(slot: Slot): void
  resetCursorExtraUsage(slot: Slot): void
  afterOpenings(slot: Slot): Promise<void>
  scheduleOptionsRefresh(slot: Slot): void
  readOptions(agentId: AgentId, folder?: string): Promise<void>
  readInHiddenSession(
    slot: Slot,
    runtime: AgentRuntime,
    log: (message: string) => void,
    folder: string | undefined,
    options?: {
      allowAgyShrink?: boolean
      retryDegradedAgy?: boolean
      externalConfigChanged?: boolean
      limitsSnapshot?: readonly PlanLimit[]
      limitsAuthoritative?: boolean
    },
  ): Promise<ConfigOption[] | null>
  openCodeHome(env: Env): string
  openCodeEnv(slot: Slot): Env
  refreshProviders(slot: Slot, force: boolean): Promise<void>
  refreshBalance(slot: Slot, force: boolean): Promise<void>
  isProxyUnreachable(agentId: AgentId): boolean
  noteNetworkError(agentId: AgentId, error: unknown): void
  checkProxyUnreachable(agentId: AgentId, error?: unknown): Promise<boolean>
  guardAuthFlip(
    slot: Slot,
    apply: () => void,
    options?: { error?: unknown; localOnly?: boolean },
  ): void
  authRequired(agentId: AgentId, options?: { credentialExpired?: boolean; error?: unknown }): void
  signedIn(agentId: AgentId, options?: { verified?: boolean }): void
  binaryProgram(slot: Slot): string
  display(slot: Slot): CommandWords
  chosenFolder(slot: Slot): string | null
  ownHome(slot: Slot): string | null
  configFolder(agentId: AgentId): string | null
  emit(slot: Slot): void
}

/** Reading each agent's plan limits: when, from where and what to do when it fails. */
export class UsageLimits {
  private readonly turns = new ReadTurns()

  constructor(private readonly host: UsageLimitsHost) {}

  /** Applies what a read of Cursor's usage tells of on-demand spending to the windows just read. */
  private syncCursorExtraUsage(slot: Slot, usage: VendorUsage, now: number): void {
    if (usage.limits.length === 0) return
    const usedUp = [...slot.limits.values()].filter(isExhaustedPlanLimit).map((l) => l.window)
    for (const window of slot.cursorUsedUpSince.keys()) {
      if (!usedUp.includes(window)) slot.cursorUsedUpSince.delete(window)
    }
    for (const window of usedUp) {
      if (!slot.cursorUsedUpSince.has(window)) slot.cursorUsedUpSince.set(window, now)
    }
    if (usage.autoModels) slot.cursorAutoModels = usage.autoModels
    const left = usage.extraUsageLeft ?? null
    slot.cursorExtraLeft = left
    if (usedUp.length === 0) slot.cursorRefused = null
    if (left === null) return
    const refused = slot.cursorRefused
    if (refused) {
      refused.left ??= left
      if (left <= refused.left) return
      slot.cursorRefused = null
    }
    const covered = coverWithExtraUsage([...slot.limits.values()], now)
    slot.limits = new Map(covered.map((limit) => [limit.window, limit]))
  }

  /**
   * Reads the current use of every plan limit from the agent's report (`/usage`, `/status`), at
   * most once a minute, starting the agent if needed; the windows arrive in its status. Rate-limit
   * events report a window only when it changes, so without this most windows would stay unknown.
   * A `background` read, which nobody waits for, lets the others go first.
   */
  async refreshLimits(
    agentId: AgentId,
    options?: {
      force?: boolean
      probePlan?: boolean
      skipCooldown?: boolean
      background?: boolean
    },
  ): Promise<void> {
    if (!this.host.has(agentId) || this.host.isDisabled(agentId)) return
    if (this.host.isOfficialDisabled(agentId)) return
    const slot = this.host.slot(agentId)
    if (slot.def.id === 'opencode') return this.host.refreshProviders(slot, options?.force === true)
    if (slot.def.id === 'deepseek') return this.host.refreshBalance(slot, options?.force === true)
    if (!this.hasLimits(agentId)) return
    const force = options?.force === true
    const skipCooldown = options?.skipCooldown === true
    const probePlan = options?.probePlan ?? force
    const readFor = options?.background ? 'background' : force || skipCooldown ? 'asked' : 'shown'
    const turn = this.turns.ask(agentId, readFor)
    await this.host.detectAll()
    if (force) {
      this.resetLimitsBackoff(slot)
      if (slot.def.id === 'cursor') forgetKeychainRefusal()
    }
    // A forced read is how a finished sign-in clears "required": the last failure must not stick.
    if (!slot.runtime && slot.h.detection?.state !== 'available') return
    if (slot.def.id === 'claude-code' && slot.signIn === 'required') {
      // 外部重新启用第三方 API（如 Magpie 或编辑 settings.json/settings.local.json）后，先轻量同步配置以自愈。
      await this.host.syncClaudeConfiguredAccount(slot)
    }
    if (slot.def.id === 'antigravity' && slot.signIn === 'required') {
      const sync = await this.syncAntigravityIdentity(slot)
      if (sync.accountSwitched) await this.releaseAfterAntigravitySwitch(slot)
    }
    if (slot.def.id === 'codex' && !slot.limitsRun && (await this.prepareCodexRead(slot))) return
    if (!force && slot.signIn === 'required') {
      this.clearAntigravityLimitsDeferred(slot)
      return
    }
    if (slot.limitsRun) {
      this.turns.hurry(turn)
      // A read cancelled by an account switch brings nothing, so it is waited out, not shared.
      const cancelled = slot.agyUsageRead?.abort.signal.aborted === true
      if (
        !cancelled &&
        ((slot.def.id !== 'antigravity' && slot.def.id !== 'codex') ||
          !probePlan ||
          slot.limitsRunProbesPlan)
      ) {
        return slot.limitsRun
      }
      // 强制刷新到达时若已有非套餐探测请求在途，先等待其结束再继续探测最新套餐。
      await slot.limitsRun.catch(() => {})
      if (this.host.stopped() || !this.host.has(agentId) || this.host.isDisabled(agentId)) return
      if (slot.limitsRun) return slot.limitsRun
      if (slot.def.id === 'codex' && (await this.prepareCodexRead(slot))) return
    }
    let now = Date.now()
    let expired = this.hasExpiredLimits(slot, now)
    // 窗口重置时间已过，或调用方（如 Bot 无人值守配额保护核验）要求跳过常规冷却时，改用更短防抖间隔并仍保留忙碌避让保护。
    const minGapOf = (isExpired: boolean): number =>
      isExpired || skipCooldown
        ? Math.min(this.host.timings.limitsMs, EXPIRED_LIMITS_DEBOUNCE_MS)
        : this.host.timings.limitsMs
    const inCooldown =
      !force &&
      (slot.limitsUnsupported ||
        this.isLimitsInBackoff(slot, now, expired || skipCooldown) ||
        now - slot.limitsReadAt < minGapOf(expired))
    if (inCooldown && slot.def.id === 'antigravity') {
      // Check read-only local files/logs before honoring the cooldown so an external `agy` account
      // switch invalidates cached limits immediately without spawning `agy` when unchanged.
      await this.syncAntigravityIdentity(slot)
      if (slot.limitsRun) return slot.limitsRun
      if (slot.signIn === 'required') {
        this.clearAntigravityLimitsDeferred(slot)
        return
      }
      now = Date.now()
      expired = this.hasExpiredLimits(slot, now)
    }
    if (
      !force &&
      (slot.limitsUnsupported || this.isLimitsInBackoff(slot, now, expired || skipCooldown))
    ) {
      return
    }
    if (!force && now - slot.limitsReadAt < minGapOf(expired)) {
      this.clearAntigravityLimitsDeferred(slot)
      return
    }
    if (!force && this.shouldDeferAntigravityUsage(slot)) {
      if (!inCooldown && slot.def.id === 'antigravity' && !this.host.ownHome(slot)) {
        await this.syncAntigravityIdentity(slot)
        if (slot.limitsRun) return slot.limitsRun
        if (slot.signIn === 'required' || this.antigravityHasNoPlan(slot)) {
          this.clearAntigravityLimitsDeferred(slot)
          return
        }
      }
      if (this.shouldDeferAntigravityUsage(slot)) {
        this.deferAntigravityLimits(slot)
        return
      }
    }
    if (slot.limitsDeferredAfterAcpUntil > 0 && now >= slot.limitsDeferredAfterAcpUntil)
      slot.agyChildReadyRetried = false
    this.clearAntigravityLimitsDeferred(slot)
    const runEpoch = slot.accountEpoch
    const probesPlan = (slot.def.id === 'antigravity' || slot.def.id === 'codex') && probePlan
    slot.limitsRunProbesPlan = probesPlan
    slot.limitsRun = this.host
      .afterOpenings(slot)
      .then(() => this.askOrRead(slot, force, probesPlan, turn))
      .then(
        () => {
          if (this.host.isOfficialDisabled(slot.id)) return
          if (!slot.limitsDeferred && !slot.limitsUnsupported) {
            this.resetLimitsBackoff(slot)
            this.limitsReadEnded(slot, null)
          }
          const answered = slot.limitsReadAt >= now
          if (answered && slot.limits.size + slot.balances.length > 0) endQuotaOnly(slot, this.host)
        },
        (error: unknown) => {
          if (this.host.isOfficialDisabled(slot.id)) return
          this.host.noteNetworkError(slot.id, error)
          this.noteLimitsFailure(slot, error)
          this.limitsReadEnded(slot, agentError(error).message, limitsErrorActionOf(error))
          throw error
        },
      )
      .finally(() => {
        slot.limitsRun = null
        slot.limitsQueued = false
        slot.limitsRunProbesPlan = false
        if (!finishChildReadyRetry(this, slot, runEpoch) && slot.limitsDeferred)
          if (!this.antigravityUsageBusy(slot)) this.scheduleDeferredLimitsFlush(slot)
      })
    return slot.limitsRun
  }

  /** Asks the connection of a running agent that can tell its limits, else reads them in turn. */
  private async askOrRead(
    slot: Slot,
    force: boolean,
    probesPlan: boolean,
    turn: ReadTurn,
  ): Promise<void> {
    // While its home is busy, the read itself asks the connection or puts the question off.
    if (!force && !this.antigravityUsageBusy(slot) && (await askLive(this, slot)) === 'read') return
    const ended = (): boolean => this.host.stopped() || this.host.isDisabled(slot.id)
    const read = (): Promise<void> =>
      this.limitedRead(
        slot,
        readForCurrentAccount(slot, () => this.readLimits(slot, force, probesPlan), ended),
      )
    if (!this.startsProgram(slot, force)) return read()
    slot.limitsQueued = true
    await this.turns.run(turn, async () => {
      slot.limitsQueued = false
      if (!ended() && !slot.removing) await read()
    })
  }

  /** A place in line for a read of `slot`, which needs none while its program runs. */
  turnFor(slot: Slot, force: boolean): (read: () => Promise<void>) => Promise<void> {
    const turn = this.turns.ask(slot.id, force ? 'asked' : 'shown')
    return (read) => (slot.runtime ? read() : this.turns.run(turn, read))
  }

  /** Whether reading the limits now starts a program of the agent's. */
  private startsProgram(slot: Slot, force: boolean): boolean {
    const { id } = slot.def
    if (id === 'cursor' || usesStandaloneCliLimitsProbe(id)) return true
    if (storedSignInReader(id)) return false
    if (id === 'antigravity') return force || !this.antigravityUsageBusy(slot)
    if (id === 'claude-code') {
      return runsOnOldAccount(slot) || this.host.hooks().liveSessions(slot.id) === 0
    }
    return !slot.runtime || (force && id === 'grok')
  }

  resetLimitsBackoff(slot: Slot): void {
    slot.limitsFailures = 0
    slot.limitsNextReadAt = 0
    slot.limitsFailedAt = 0
    slot.limitsUnsupported = false
    slot.agyLimitsReason = null
    slot.agyChildReadyRetry = slot.agyChildReadyRetried = false
  }

  private noteLimitsFailure(slot: Slot, error: unknown): void {
    if (isPermanentLimitsError(error)) {
      slot.limitsUnsupported = true
      slot.limitsNextReadAt = 0
      slot.limitsFailedAt = 0
      return
    }
    slot.limitsFailures++
    // 瞬时失败从不超过 1 分钟起步做指数退避，上限 15 分钟，避免单次抖动把刷新锁死 1 小时。
    const base = Math.min(this.host.timings.limitsBackgroundMs, LIMITS_BACKOFF_BASE_CAP_MS)
    const wait = Math.min(base * 2 ** (slot.limitsFailures - 1), LIMITS_BACKOFF_MAX_MS)
    const failedAt = Date.now()
    slot.limitsFailedAt = failedAt
    slot.limitsNextReadAt = failedAt + wait
  }

  /** 检查槽位是否已有重置时刻已过但观测值仍停留在重置前的配额窗口。 */
  hasExpiredLimits(slot: Slot, now: number): boolean {
    for (const limit of slot.limits.values()) {
      if (limit.resetsAt !== null && limit.resetsAt <= now && limit.observedAt < limit.resetsAt) {
        return true
      }
    }
    return false
  }

  /** 判断当前是否处于失败退避期；若窗口已过期，距上次失败满退避基准间隔后即可重试。 */
  isLimitsInBackoff(slot: Slot, now: number, expired: boolean): boolean {
    if (now >= slot.limitsNextReadAt) return false
    if (!expired) return true
    const retryGap = Math.min(this.host.timings.limitsBackgroundMs, LIMITS_BACKOFF_BASE_CAP_MS)
    return now - slot.limitsFailedAt < retryGap
  }

  clearLimitsError(slot: Slot): void {
    slot.limitsAwaitRun = false
    slot.limitsError = null
    slot.limitsErrorAction = null
  }

  /**
   * Keeps how the last limits read ended, so a page tells a failed read from an agent that reports
   * no limits; the limits read before stay as they were.
   */
  limitsReadEnded(slot: Slot, error: string | null, action: LimitsErrorAction | null = null): void {
    if (this.host.isOfficialDisabled(slot.id)) return
    const nextAction = error ? action : null
    const waited = slot.limitsPending
    slot.limitsPending = false
    if (error) slot.limitsAwaitRun = false
    if (
      !waited &&
      slot.limitsError === error &&
      sameLimitsErrorAction(slot.limitsErrorAction, nextAction)
    ) {
      return
    }
    slot.limitsError = error
    slot.limitsErrorAction = nextAction
    this.host.emit(slot)
  }

  /**
   * A limits read that fails once `limitsReadMs` pass, so a read the agent never answers holds
   * the refreshes that share it only that long; a later refresh starts a read of its own.
   */
  limitedRead(slot: Slot, read: Promise<void>): Promise<void> {
    const ms = this.host.timings.limitsReadMs
    let timer: ReturnType<typeof setTimeout> | null = null
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void this.cancelAntigravityUsage(slot)
        reject(
          new HostError(
            'agent_error',
            t('agent.noLimits', { agent: slot.name, seconds: String(ms / 1000) }),
          ),
        )
      }, ms)
    })
    return Promise.race([read, late]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  /** Whether the agent tells its plan limits: from its connection, or from its report. */
  hasLimits(agentId: AgentId): boolean {
    const slot = this.host.slots.get(agentId)
    if (!slot) return false
    // Added Codebuddy Code agents sign in only with an API key (in-memory credentials) and never
    // read the default CLI sign-in file.
    if (slot.def.id === 'codebuddy' && signsInWithKeyOnly(slot.id)) return false
    return (
      slot.def.id === 'opencode' ||
      limitsReport(slot.def.id) !== null ||
      [
        'grok',
        'mistral-vibe',
        'copilot',
        'qoder',
        'qoder-cn',
        'kilo',
        'auggie',
        'antigravity',
      ].includes(slot.def.id) ||
      storedSignInReader(slot.def.id) !== null ||
      this.host.driver(slot).reads?.limits === true
    )
  }

  /** Whether the agent tells what fills a session's context: from its connection, or its report. */
  hasContext(agentId: AgentId): boolean {
    const slot = this.host.slots.get(agentId)
    return (
      !!slot &&
      (hasContextReport(slot.def.id) ||
        this.host.driver(slot).reads?.context === true ||
        slot.def.readsContext === true)
    )
  }

  /** The limits from the connection when it reads them, else from the agent's report. */
  private async readLimits(slot: Slot, force = false, probePlan = false): Promise<void> {
    const stored = storedSignInReader(slot.def.id)
    if (stored) {
      if (slot.def.id === 'codebuddy') {
        if (slot.credentialExpired) return
        if (signsInWithKeyOnly(slot.id) || slot.apiKey || throughGateway(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.clearLimitsError(slot)
          slot.limits.clear()
          slot.balances = []
          this.host.emit(slot)
          return
        }
      }
      return this.readWithStoredSignIn(slot, stored)
    }
    if (slot.def.id === 'antigravity') return this.readAntigravityLimits(slot, force, probePlan)
    if (slot.def.id === 'claude-code') {
      const { configured, cleared } = await this.host.syncClaudeConfiguredAccount(slot)
      if (configured) {
        // 自定义网关、API key 及第三方云厂商均无 Anthropic 订阅套餐配额，直接完成读取不拉起子进程。
        const now = Date.now()
        slot.limitsReadAt = now
        this.clearLimitsError(slot)
        slot.limits.clear()
        this.host.emit(slot)
        return
      }
      const hadNonSubscription = claudeWithoutSubscription(slot)
      const neverSignedIn = slot.account === null && slot.signIn !== 'signed-in'
      if (force && hadNonSubscription) {
        await this.host.readClaudeAuthStatus(slot, { force: true, reportSignedOut: true })
        if (slot.signIn === 'required' || claudeWithoutSubscription(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.clearLimitsError(slot)
          slot.limits.clear()
          this.host.emit(slot)
          return
        }
      } else if (!force && hadNonSubscription) {
        const now = Date.now()
        slot.limitsReadAt = now
        this.clearLimitsError(slot)
        slot.limits.clear()
        this.host.emit(slot)
        return
      } else if ((!force && neverSignedIn) || cleared) {
        // 后台或配额浮层刷新到从未登录的闲置实例（或刚移除自定义网关）时，先做无副作用 CLI 探测：
        // 已登录订阅或配了自定义网关则自动补齐；未登录则静默跳过，避免拉起 SDK 并误弹侧边栏「需要登录」。
        await this.host.readClaudeAuthStatus(slot, { force: cleared, reportSignedOut: false })
        if (claudeWithoutSubscription(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.clearLimitsError(slot)
          slot.limits.clear()
          this.host.emit(slot)
          return
        }
        if (slot.account === null || slot.account.kind === 'none') {
          slot.limitsReadAt = Date.now()
          return
        }
      }
    }
    if (slot.def.id === 'codex' && (await this.prepareCodexRead(slot, true))) return
    if (usesStandaloneCliLimitsProbe(slot.def.id)) {
      await readStandaloneCliLimits(slot, {
        platform: this.host.deps.platform,
        appVersion: this.host.deps.appVersion,
        runProgram: this.host.deps.runProgram,
        agentEnv: (id) => this.host.deps.env.agentEnv(id),
        display: (s) => this.host.display(s),
        ensureReady: (id) => this.host.ensureReady(id, true),
        logWarn: (message) => this.host.deps.diagnostics.log('warn', message),
        clearLimitsError: (s) => this.clearLimitsError(s),
        signedOut: (s, opts) => this.signedOut(s, opts),
        setAccount: (s, acct) => this.host.setAccount(s, acct),
        applyVendorUsage: (s, usage, now) => this.applyVendorUsage(s, usage, now),
        limitsError: (s, err) => this.limitsError(s, err),
      })
      return
    }
    const quotaOnly = !slot.runtime || slot.quotaOnly
    if (slot.def.id === 'grok' && force) {
      slot.grokIdentityCache = null
      if (slot.runtime && liveSessionCount(slot, this.host.hooks()) === 0) {
        await this.host.stopProcess(slot)
      }
    }
    const wasRunning = Boolean(slot.runtime && !slot.runtime.connection.isClosed)
    const runtime = await this.host.ensureReady(slot.id, quotaOnly)
    const { connection } = runtime
    if (slot.def.id === 'grok') return this.readGrokLimits(slot, runtime, force, wasRunning)
    if (connection.request && slot.def.id === 'mistral-vibe') {
      const now = Date.now()
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (!version || compareVersions(version, '3.1.0') < 0) return
      let reply: unknown
      try {
        reply = await runInHiddenSession(
          runtime,
          os.homedir(),
          'limits',
          (sessionId) => connection.request!<unknown>('_account/read', { sessionId }),
          this.host.timings.accountReadMs,
        )
      } catch (error) {
        if (this.isMethodNotFoundError(error)) {
          slot.limitsUnsupported = true
          throw this.limitsError(
            slot,
            new Error(t('agent.limitsMethodUnsupported', { agent: slot.name })),
          )
        }
        throw this.limitsError(slot, error)
      }
      const usage = parseMistralAccount(reply, now)
      if (!usage) throw this.limitsError(slot, new Error(t('agent.unknownUsageReply')))
      this.applyVendorUsage(slot, usage, now)
      return
    }
    const report = limitsReport(slot.def.id)
    if (!connection.readLimits && report) {
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (report.version !== undefined && !versionAtLeast(version, report.version)) return
      const epoch = slot.accountEpoch
      const read = await this.reportLimits(slot, runtime, report)
      if (read && !readForOther(slot, epoch)) this.applyVendorUsage(slot, read.usage, read.now)
      return
    }
    if (!connection.readLimits) return
    if (throughGateway(slot) || claudeWithoutSubscription(slot)) {
      const now = Date.now()
      slot.limitsReadAt = now
      this.clearLimitsError(slot)
      slot.limits.clear()
      slot.balances = []
      this.host.emit(slot)
      return
    }
    if (slot.def.id === 'codex' && probePlan && wasRunning && connection.readAuthStatus) {
      // 强制刷新已运行实例时刷新令牌以同步套餐变更；冷启/重启实例已在 launch() 读取最新凭据。
      try {
        await connection.readAuthStatus({ force: true })
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      }
    }
    if (slot.def.id === 'codex' && slot.signIn === 'required') {
      // 已明确未登录时直接收敛限额状态，避免强行调 account/rateLimits/read 产生多余报错。
      const hadLimits =
        slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null
      slot.limits.clear()
      slot.balances = []
      this.host.resetCodexCreditsTracking(slot)
      this.clearLimitsError(slot)
      if (hadLimits) this.host.emit(slot)
      return
    }
    if (codexWithoutChatGptAuth(slot)) {
      // API Key 认证的 Codex 没有 ChatGPT 套餐配额，无论是否强制刷新均直接收敛。
      const now = Date.now()
      slot.limitsReadAt = now
      slot.limitsUnsupported = true
      this.clearLimitsError(slot)
      slot.limits.clear()
      slot.balances = []
      this.host.resetCodexCreditsTracking(slot)
      this.host.emit(slot)
      return
    }
    let limits: PlanLimit[]
    const epoch = slot.accountEpoch
    try {
      const readOpts =
        slot.def.id === 'claude-code' && runsOnOldAccount(slot) ? { fresh: true } : undefined
      limits = await withHiddenSession(runtime, () => connection.readLimits!(readOpts))
    } catch (error) {
      if (readForOther(slot, epoch)) return
      throw this.limitsError(slot, error)
    }
    if (this.host.isOfficialDisabled(slot.id) || readForOther(slot, epoch)) return
    const now = Date.now()
    slot.limitsReadAt = now
    this.clearLimitsError(slot)
    const known = [...slot.limits.values()]
    const opts = slot.def.id === 'claude-code' ? { monotonic: true } : undefined
    const mergedRaw = throughGateway(slot) ? [] : mergeReadLimits(known, limits, now, opts)
    const merged =
      slot.def.id === 'codex' && limits.length === 0
        ? pruneStaleCodexSpendLimits(mergedRaw)
        : mergedRaw
    slot.limits.clear()
    for (const limit of merged) slot.limits.set(limit.window, limit)
    this.host.syncCodexExhaustionReset(slot)
    this.host.emit(slot)
    // The windows do not wait for the reset credits, which arrive in a status of their own.
    // 当 app-server 未返回任何窗口与余额（例如旧版 Codex CLI 企业版账号）时，等待一次 wham/usage 兜底。
    if (slot.def.id === 'codex') {
      if (slot.limits.size === 0 && slot.balances.length === 0) {
        await this.readResets(slot)
      } else {
        void this.readResets(slot)
      }
    }
  }

  private prepareCodexRead(slot: Slot, skipIdleApiKey = false): Promise<boolean> {
    return prepareCodexLimitsRead(slot, {
      syncCodexLocalAccount: (s, opts) => this.host.syncCodexLocalAccount(s, opts),
      clearLimitsError: (s) => this.clearLimitsError(s),
      resetCodexCreditsTracking: (s) => this.host.resetCodexCreditsTracking(s),
      emit: (s) => this.host.emit(s),
      runsOnOldAccount,
      skipIdleApiKey,
    })
  }

  /** Where Codex keeps its ChatGPT sign-in; null for another agent or an unchecked version. */
  private codexPlace(slot: Slot): CodexPlace | null {
    if (slot.def.id !== 'codex' || slot.account?.kind !== 'account') return null
    const version = slot.init?.version ?? slot.h.binaryVersion
    const folder = this.host.configFolder(slot.id)
    if (!folder || !version || !versionAtLeast(version, CODEX_RESETS_VERSION)) return null
    if (!/^[\w.+-]+$/.test(version)) return null
    return {
      env: this.host.deps.env.agentEnv(slot.id),
      fetch: this.host.network().fetchFor(slot.id),
      home: os.homedir(),
      platform: this.host.deps.platform,
      now: Date.now(),
      folder,
      version,
    }
  }

  /**
   * Reads Codex's reset credits with the windows, never twice within `RESETS_GAP_MS` however
   * often a refresh is pressed. Never rejects: what fell short is kept for the status.
   */
  private readResets(slot: Slot, retried = false): Promise<void> {
    if (slot.resetsRun) return slot.resetsRun
    if (Date.now() - slot.resetsReadAt < RESETS_GAP_MS) return Promise.resolve()
    slot.resetsRun = this.resetsRead(slot, retried).finally(() => {
      slot.resetsRun = null
    })
    return slot.resetsRun
  }

  private async resetsRead(slot: Slot, retried: boolean): Promise<void> {
    if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
    slot.resetsRetry = null
    if (this.host.isOfficialDisabled(slot.id)) return
    const place = this.codexPlace(slot)
    let resets = place ? slot.resets : null
    let error: ResetsError | null = null
    let whamUsage: CodexWhamUsage | null = null
    const epoch = slot.accountEpoch
    if (place) {
      slot.resetsReadAt = place.now
      try {
        const read = await readCodexResets(place)
        resets = read?.resets && read.resets.count > 0 ? read.resets : null
        whamUsage = read?.usage ?? null
        if (read && read.details !== 'read') {
          error = read.details === 'failed' ? 'details' : read.details
        }
      } catch (failed) {
        const status = failed instanceof UsageReadError ? failed.status : undefined
        // A failed count read is told only where credits were shown, or the sign-in ran out.
        error = status === 401 ? 'sign-in-expired' : resets ? 'failed' : null
        const message = failed instanceof Error ? failed.message : String(failed)
        this.host.deps.diagnostics.log(
          'warn',
          `${slot.name}: the reset credits read failed: ${message}`,
        )
      }
    }
    if (this.host.isOfficialDisabled(slot.id) || slot.accountEpoch !== epoch) return
    // The expiries are tried again sooner than the next regular read, once.
    if (!retried && !this.host.stopped() && (error === 'details' || error === 'failed')) {
      slot.resetsRetry = setTimeout(() => {
        slot.resetsRetry = null
        void this.readResets(slot, true)
      }, RESETS_RETRY_MS)
      slot.resetsRetry.unref?.()
    }
    let usageChanged = false
    let planChanged = false
    if (
      whamUsage &&
      !throughGateway(slot) &&
      !codexWithoutChatGptAuth(slot) &&
      slot.account?.kind === 'account'
    ) {
      const observedAt = place?.now ?? Date.now()
      if (whamUsage.creditsUnavailable) {
        slot.codexCreditsState = 'unavailable'
        slot.codexCreditsObservedAt = observedAt
        slot.codexExtraUsageConfirmedByTurnAt = 0
      } else if (whamUsage.creditsAvailable) {
        slot.codexCreditsState = 'available'
        slot.codexCreditsObservedAt = observedAt
      }
      if (!whamUsage.planBlocked && whamUsage.limits.some((item) => item.extraUsage === true)) {
        slot.codexWhamAllowedObserved = true
      }
      const beforeLimits = [...slot.limits.values()]
      const beforeBalances = slot.balances
      const merged = mergeCodexWhamSupplement(beforeLimits, beforeBalances, whamUsage, {
        preserveExtraUsageWhenCreditsAvailable:
          !slot.codexWhamAllowedObserved || slot.codexExtraUsageConfirmedByTurnAt > observedAt,
      })
      if (JSON.stringify(beforeLimits) !== JSON.stringify(merged.limits)) {
        slot.limits.clear()
        for (const limit of merged.limits) slot.limits.set(limit.window, limit)
        usageChanged = true
      }
      this.host.syncCodexExhaustionReset(slot)
      if (JSON.stringify(beforeBalances) !== JSON.stringify(merged.balances)) {
        slot.balances = merged.balances
        usageChanged = true
      }
      if (
        whamUsage.planType &&
        planName(whamUsage.planType) !== null &&
        slot.account.label === 'ChatGPT'
      ) {
        const nextAccount = { ...slot.account, label: chatGptPlanLabel(whamUsage.planType) }
        planChanged = accountModelsMayHaveChanged(slot, slot.account, nextAccount)
        slot.account = nextAccount
        usageChanged = true
      }
    }
    const resetsChanged =
      JSON.stringify(slot.resets) !== JSON.stringify(resets) || slot.resetsError !== error
    if (!resetsChanged && !usageChanged) {
      return
    }
    slot.resets = resets
    slot.resetsError = error
    this.host.emit(slot)
    if (planChanged) {
      this.host.scheduleOptionsRefresh(slot)
    }
  }

  /**
   * Spends one of Codex's reset credits, which cannot be undone, then reads the windows and the
   * credits again: both changed with it, so neither is edited here.
   */
  async spendReset(
    agentId: AgentId,
    creditId: string,
    requestId: string,
  ): Promise<{ code: ResetSpendCode }> {
    const slot = this.host.registeredSlot(agentId)
    const place = this.codexPlace(slot)
    if (!place) throw new HostError('agent_error', t('agent.noResets', { agent: slot.name }))
    let code: ResetSpendCode
    try {
      code = await spendCodexReset(place, creditId, requestId)
    } catch (error) {
      if (error instanceof UsageReadError && error.status === 401) {
        throw new HostError('agent_error', t('agent.resetSignInExpired', { agent: slot.name }))
      }
      throw agentError(error)
    }
    await slot.resetsRun?.catch(() => {})
    slot.resetsReadAt = 0
    await this.refreshLimits(agentId, { force: true }).catch(() => {})
    await this.readResets(slot)
    return { code }
  }

  /**
   * Reads the plan limits with the sign-in the harness keeps, which needs no agent running, at the
   * version a start runs: the running one's, else the installed package's or program's.
   */
  private async readWithStoredSignIn(slot: Slot, reader: StoredSignInReader): Promise<void> {
    slot.storedSignInMissing = false
    const detection = slot.h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const version =
      slot.init?.version ??
      (adapter
        ? (adapter.current?.version ?? adapter.version)
        : (detection?.cli?.version ?? slot.h.binaryVersion))
    if (!readerOpen(reader, version)) return
    // A signed-out Cursor is told by its CLI, before any sign-in of its own is looked for.
    if (
      slot.def.id === 'cursor' &&
      (await this.readCursorSignIn(slot))?.state === 'unauthenticated'
    )
      return
    const now = Date.now()
    const epoch = slot.accountEpoch
    let usage: VendorUsage
    try {
      usage = await reader.read({
        env: this.host.deps.env.agentEnv(slot.id),
        fetch: this.host.network().fetchFor(slot.id),
        home: this.host.deps.homeDir ?? os.homedir(),
        platform: this.host.deps.platform,
        now,
        ...(slot.def.id === 'cursor'
          ? {
              renew: async () => {
                await this.runCursorCli(slot, ['status'])
              },
            }
          : {}),
      })
    } catch (error) {
      if (readForOther(slot, epoch)) return
      if (awaitsRun(slot, error, now)) return this.host.emit(slot)
      if (error instanceof KeychainRefused) {
        throw new HostError('agent_error', t('agent.keychainRefused', { agent: slot.name }))
      }
      if (error instanceof SignInMissingError && this.needsStoredSignIn(slot)) {
        if (this.host.isOfficialDisabled(slot.id)) return
        slot.storedSignInMissing = true
        this.signedOut(slot, { localOnly: true })
        return
      }
      throw this.limitsError(slot, error)
    }
    if (readForOther(slot, epoch)) return
    this.applyVendorUsage(slot, usage, now)
  }

  /**
   * Whether the agent is signed out when it stores no sign-in: not with a key or a gateway, nor
   * while the process known to be signed in still runs.
   */
  private needsStoredSignIn(slot: Slot): boolean {
    const { account, authenticatedRun } = slot
    if (slot.apiKey || (account && account.kind !== 'account' && account.kind !== 'none')) {
      return false
    }
    return authenticatedRun === null || authenticatedRun !== slot.launched
  }

  /** Runs the user's Cursor CLI with `args` in place of `acp`, with the agent's environment. */
  private async runCursorCli(slot: Slot, args: string[], timeoutMs = 20_000): Promise<ProgramRun> {
    const command = this.host.display(slot)
    const run = this.host.deps.runProgram ?? runProgram
    return run({
      program: command.command,
      args: [...command.args.filter((arg) => arg !== 'acp'), ...args],
      cwd: os.homedir(),
      env: { ...this.host.deps.env.agentEnv(slot.id), ...command.env },
      platform: this.host.deps.platform,
      timeoutMs,
    })
  }

  /**
   * The models `cursor-agent --list-models` names, without an ACP session (Cursor ACP does not
   * support deleting probe sessions). Surfaces auth-required / timeout / failure states cleanly.
   */
  async listCursorModels(
    slot: Slot,
    log: (message: string) => void,
    { strict }: { strict: boolean },
  ): Promise<CursorCliModel[] | null> {
    const agentId = slot.id
    const timeoutMs = this.host.timings.optionsMs
    const noOptionsError = () =>
      new HostError(
        'agent_unavailable',
        t('agent.noOptions', {
          agent: slot.name,
          seconds: String(timeoutMs / 1000),
        }),
      )
    let run: ProgramRun
    try {
      run = await this.runCursorCli(slot, ['--list-models'], timeoutMs)
    } catch (error) {
      log(`could not list models via CLI: ${agentError(error).message}`)
      if (strict) throw agentError(error)
      return null
    }
    const stderr = run.output.toString()
    const authNeeded =
      /authentication required|not logged in|please log in|login required|sign in/i.test(
        `${run.stdout}\n${stderr}`,
      )
    if (run.timedOut) {
      log(`timed out listing models via CLI after ${timeoutMs}ms`)
      if (strict) throw noOptionsError()
      return null
    }
    if (run.code !== 0) {
      if (authNeeded) {
        const combined = `${run.stdout}\n${stderr}`
        if (await this.host.checkProxyUnreachable(agentId, combined)) {
          slot.proxySuppressedAuth = true
          if (strict) throw noOptionsError()
          return null
        }
        this.host.authRequired(agentId, { error: combined })
        return null
      }
      log(`--list-models exited with code ${run.code ?? 'null'}`)
      if (strict) throw noOptionsError()
      return null
    }
    const models = parseCursorModelList(run.stdout)
    if (models.length === 0) {
      if (authNeeded) {
        const combined = `${run.stdout}\n${stderr}`
        if (await this.host.checkProxyUnreachable(agentId, combined)) {
          slot.proxySuppressedAuth = true
          if (strict) throw noOptionsError()
          return null
        }
        this.host.authRequired(agentId, { error: combined })
        return null
      }
      log('--list-models returned no recognizable models')
      if (strict) throw noOptionsError()
      return null
    }
    this.host.signedIn(agentId)
    return models
  }

  hermesConfigOptions(slot: Slot) {
    const env = this.host.openCodeEnv(slot)
    return {
      env,
      home: this.host.openCodeHome(env),
      platform: this.host.deps.platform,
      chosen: this.host.chosenFolder(slot),
    }
  }

  async hasStaleHermesConfig(slot: Slot): Promise<boolean> {
    if (!this.host.hooks().optionsKnown(slot.id)) return false
    const last =
      slot.hermesConfigFingerprint ??
      this.host.hooks().optionsMeta?.(slot.id)?.configFingerprint ??
      null
    const current = await hermesConfigState(this.hermesConfigOptions(slot))
    if (last !== null) return current.fingerprint !== last
    // Options kept by a version of Kettu that did not note the file: its time says whether it
    // changed since they were read, and one that did not is noted now.
    const meta = this.host.hooks().optionsMeta?.(slot.id) ?? null
    if (!meta) return false
    // The file's time has parts of a millisecond, the other one has none.
    const changedAt = Math.floor(current.mtimeMs)
    if (changedAt > 0 && (meta.hasModelOption === false || changedAt > meta.observedAt)) return true
    slot.hermesConfigFingerprint = current.fingerprint
    this.host.hooks().optionsFingerprintSeen?.(slot.id, current.fingerprint)
    return false
  }

  /**
   * Populates Hermes Agent's cached `model` option directly from `config.yaml` without spawning
   * an unprompted ACP session. Degrades cleanly when `config.yaml` is missing, unreadable, or
   * malformed.
   */
  async readHermesConfigModels(
    slot: Slot,
    log: (message: string) => void,
  ): Promise<ConfigOption[] | null> {
    const read = await readHermesConfigOption(this.hermesConfigOptions(slot))
    if (!read.option) {
      if (read.path) {
        log(`no recognizable models found in ${read.path}`)
      }
      return null
    }
    // The file names the models alone, so what else a session offered stays.
    const kept = this.host.hooks().optionsMeta?.(slot.id)?.config ?? []
    const config = [read.option, ...kept.filter(({ category }) => category !== 'model')]
    this.host.hooks().optionsSeen(slot.id, config, this.host.deps.reportsDir)
    slot.hermesConfigFingerprint = read.fingerprint
    this.host.hooks().optionsFingerprintSeen?.(slot.id, read.fingerprint)
    return config
  }

  zcodeConfigContext(slot: Slot): { env: Env; home: string; platform: Platform } {
    const rawEnv = this.host.startEnv(slot)
    const chosen = this.host.chosenFolder(slot)
    const base: Env =
      chosen && slot.def.configVariable ? { ...rawEnv, [slot.def.configVariable]: chosen } : rawEnv
    const home =
      (this.host.deps.platform === 'win32'
        ? getEnv(base, 'USERPROFILE', this.host.deps.platform)
        : getEnv(base, 'HOME', this.host.deps.platform)
      )?.trim() ||
      this.host.deps.homeDir ||
      os.homedir()
    const detection = slot.h.detection
    const specEnv =
      slot.launchSpec?.env ?? (detection?.state === 'available' ? detection.spec?.env : undefined)
    const env = resolveZCodeConfigEnv({
      env: base,
      specEnv,
      home,
      platform: this.host.deps.platform,
    })
    return { env, home, platform: this.host.deps.platform }
  }

  /**
   * Checks whether ZCode's cached options lag behind `provider_config.json`, including legacy
   * non-provisional caches that stored only `mode` before `defaultModelSelection` was configured.
   */
  async inspectZCodeConfig(slot: Slot): Promise<ZCodeConfigCheck> {
    const snapshot = await fingerprintZCodeProviderConfig(this.zcodeConfigContext(slot))
    if (!this.host.hooks().optionsKnown(slot.id)) {
      return { ...snapshot, stale: false }
    }
    const meta = this.host.hooks().optionsMeta?.(slot.id) ?? null
    const last = slot.zcodeConfigFingerprint ?? meta?.configFingerprint ?? null
    if (last !== null && last.startsWith('zcode:')) {
      const stale = snapshot.fingerprint !== last
      if (!stale && slot.zcodeConfigFingerprint === null) {
        slot.zcodeConfigFingerprint = snapshot.fingerprint
      }
      return { ...snapshot, stale }
    }
    if (!meta) {
      return { ...snapshot, stale: false }
    }
    const missingModel = meta.hasModelOption === false
    const modifiedAfterObserved =
      snapshot.exists && meta.observedAt > 0 && snapshot.mtimeMs > meta.observedAt
    if (missingModel || modifiedAfterObserved) {
      return { ...snapshot, stale: true }
    }
    slot.zcodeConfigFingerprint = snapshot.fingerprint
    this.host.hooks().optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
    return { ...snapshot, stale: false }
  }

  /**
   * Populates ZCode's mode and active default model directly from `provider_config.json` without
   * spawning a CLI process, then persists the file fingerprint so unchanged model-less configs
   * are not re-probed in a tight loop.
   */
  async readZCodeConfigOptions(slot: Slot): Promise<ConfigOption[]> {
    const ctx = this.zcodeConfigContext(slot)
    const snapshot = await fingerprintZCodeProviderConfig(ctx)
    const config = await buildZCodeConfigOptions(ctx)
    this.host.hooks().optionsSeen(slot.id, config, this.host.deps.reportsDir)
    slot.zcodeConfigFingerprint = snapshot.fingerprint
    this.host.hooks().optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
    return config
  }

  /** Cursor's sign-in, account and plan from its CLI's `about`; null when that cannot be read. */
  async readCursorSignIn(slot: Slot): Promise<CursorSignIn | null> {
    const beforeAccount = slot.account
    const run = await this.runCursorCli(slot, ['about', '--format', 'json'])
    const signIn = parseCursorAbout({
      code: run.code,
      stdout: run.stdout,
      stderr: run.output.toString(),
    })
    if (!signIn) {
      this.host.deps.diagnostics.ignored(slot.id, null, 'about with an unknown answer')
      return null
    }
    await applyCursorSignInResult(
      {
        hooks: () => this.host.hooks(),
        setAccount: (s, acct) => this.host.setAccount(s, acct),
        signedOut: (s, opts) => this.signedOut(s, opts),
        stopProcess: (s) => this.host.stopProcess(s),
      },
      slot,
      beforeAccount,
      signIn,
    )
    return signIn
  }

  /**
   * Google Antigravity's quota groups, read via `agy usage --json` (1.5.22+) with automatic
   * fallback to `agy -p "/usage" --output-format json` on older CLI versions.
   * Respects version gates, busy-session deferral, and full multi-account file isolation:
   * - Added isolated accounts run with `sanitizeAgyIsolatedEnv`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`,
   *   and `HOME`/`USERPROFILE` pointing at their own folder, and never spawn `agy` when no local
   *   token file is present or when `agy < 1.5.16`.
   * - The default account strips `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` so it continues reading the
   *   system keyring, and probes sign-in via a hidden ACP session first when unknown so signed-out
   *   accounts never trigger a browser window on older `agy` versions.
   * - Non-forced reads stay deferred while sessions sharing the same account home are busy,
   *   because `agy usage --json` still starts the embedded language server and runs startup
   *   interrupted-conversation recovery (`antigravity-cli#1884`, verified on `agy 1.5.23`).
   */
  private async readAntigravityLimits(slot: Slot, force = false, probePlan = false): Promise<void> {
    await slot.h.binaryVersionAsked
    const { ownHome, home } = this.antigravityHome(slot)
    const detection = slot.h.detection
    const version =
      slot.init?.version ??
      this.host.programVersion(slot.h, detection?.state === 'available' ? detection.spec : null)
    if (ownHome && version && !supportsAgyIsolation(version)) {
      throw new HostError(
        'agent_unavailable',
        t('agent.agyIsolationTooOld', {
          version,
          minVersion: AGY_ISOLATION_MIN_VERSION,
        }),
      )
    }
    if (!versionAtLeast(version, ANTIGRAVITY_USAGE_VERSION)) return

    const beforeSync = await this.syncAntigravityIdentity(slot)
    let method = beforeSync.method
    if (beforeSync.accountSwitched || slot.agyPlanNeedsRefresh) {
      await this.releaseAfterAntigravitySwitch(slot)
    }
    // Isolated probe accounts (added accounts and file-backed default accounts) run `agy usage --json`
    // in a probe home without `conversations/`, avoiding races with active ACP sessions. Keyring-backed
    // default accounts prefer in-process ACP `/usage` on agy 1.5.31+ while busy, or defer.
    if (this.antigravityUsageBusy(slot)) {
      if (antigravityLimitsRead(method) === 'none') return
      if (!force && this.antigravityHasNoPlan(slot, method)) return
      let triedAcp = false
      if ((!force || !probePlan) && this.canReadAntigravityOverAcp(slot)) {
        triedAcp = true
        const epoch = slot.accountEpoch
        const liveLimits = await slot.runtime!.connection.readLiveLimits!([...slot.limits.values()])
        if (readForOther(slot, epoch)) return
        if (liveLimits) {
          if (liveLimits.length > 0) {
            this.applyVendorUsage(slot, { limits: liveLimits, balances: slot.balances }, Date.now())
            return
          }
          if (!force || slot.agyLimitsReason === 'administrator-managed') {
            this.noteAntigravityEmptyLiveLimits(slot)
            return
          }
        }
      }
      if (!force) {
        this.deferAntigravityLimits(slot, triedAcp)
        return
      }
    }
    let signInProbed = false
    if (ownHome) {
      if (antigravityLimitsRead(method) === 'none') return
      if (!slot.agyTokenPresent) {
        this.host.authRequired(slot.id)
        throw new HostError('auth_required', t('agent.antigravitySignedOut', { agent: slot.name }))
      }
    } else {
      if ((method === null && !slot.signInAnswered) || slot.signIn === 'required') {
        method = await this.askAntigravitySignIn(slot)
        signInProbed = true
      }
      const read = antigravityLimitsRead(method)
      if (read === 'none') return
      if (read === 'unknown') {
        if (!force) return
        throw new HostError('agent_error', t('agent.antigravityNoPlan', { agent: slot.name }))
      }
    }

    const command = this.host.display(slot)
    const program = this.host.binaryProgram(slot)
    const args: string[] = []
    for (let i = 0; i < command.args.length; i++) {
      const arg = command.args[i]!
      if (arg === 'acp') continue
      if (arg === '--gemini-dir' || arg === '--gemini_dir' || arg === '--app-data-dir') {
        i++
        continue
      }
      args.push(arg)
    }
    const baseEnv = { ...this.host.startEnv(slot), ...command.env }
    const env = ownHome ? withHome(baseEnv, ownHome, this.host.deps.platform) : baseEnv
    await mkdir(this.host.deps.reportsDir, { recursive: true })
    let isolatedTokenHome: string | null = ownHome
    if (!ownHome && this.antigravityUsesIsolatedProbe(slot)) {
      const tokenSummary = await readAgyHomeTokenSummary(home, this.host.deps.platform)
      if (tokenSummary.usable) {
        isolatedTokenHome = home
      } else {
        slot.agyUsesFileStorage = false
      }
    }
    // Re-check busy status right before spawning `agy usage --json` (including if a default-account
    // file token became unavailable above and fell back to the shared home).
    if (!force && this.antigravityUsageBusy(slot)) {
      let triedAcp = false
      if (this.canReadAntigravityOverAcp(slot)) {
        triedAcp = true
        const epoch = slot.accountEpoch
        const liveLimits = await slot.runtime!.connection.readLiveLimits!([...slot.limits.values()])
        if (readForOther(slot, epoch)) return
        if (liveLimits) {
          if (liveLimits.length > 0) {
            this.applyVendorUsage(slot, { limits: liveLimits, balances: slot.balances }, Date.now())
            return
          }
          this.noteAntigravityEmptyLiveLimits(slot)
          return
        }
      }
      this.deferAntigravityLimits(slot, triedAcp)
      return
    }
    // A read that ran out of time may still be removing its copies from the same probe home.
    while (slot.agyUsageRead) await slot.agyUsageRead.done
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    const now = Date.now()
    const epoch = slot.accountEpoch
    const abort = new AbortController()
    let usage: AntigravityUsageResult
    try {
      const reading = readAntigravityUsage(
        {
          name: slot.name,
          program,
          args,
          env,
          cwd: this.host.deps.reportsDir,
          platform: this.host.deps.platform,
          timeoutMs: 30_000,
          version,
          isolatedTokenHome,
          retryDelaysMs: this.host.timings.antigravityUsageRetryDelaysMs,
          signal: abort.signal,
          ...(this.host.deps.runProgram ? { run: this.host.deps.runProgram } : {}),
        },
        now,
      )
      const read = {
        abort,
        done: reading.then(
          () => {},
          () => {},
        ),
      }
      slot.agyUsageRead = read
      void read.done.then(() => {
        if (slot.agyUsageRead === read) slot.agyUsageRead = null
      })
      usage = await reading
    } catch (error) {
      if (abort.signal.aborted || readForOther(slot, epoch)) return
      // Numbers read before stay with the error beside them, and the backoff reads again.
      if (
        error instanceof AntigravityRegionError &&
        slot.limits.size === 0 &&
        slot.balances.length === 0
      ) {
        slot.limitsReadAt = now
        slot.agyLimitsReason = 'region-unavailable'
        slot.limitsUnsupported = true
        this.limitsReadEnded(slot, error.message)
        this.host.emit(slot)
        return
      }
      throw await this.antigravityLimitsError(slot, error, { force, ownHome })
    }
    if (abort.signal.aborted) return
    // `agy -p "/usage"` authenticates with the active keyring/file token and writes the observed
    // email into a fresh CLI log. An account found changed only now may have changed after the read
    // began, so its numbers are read again.
    if ((await this.syncAntigravityIdentity(slot)).accountSwitched) {
      await this.releaseAfterAntigravitySwitch(slot)
      slot.agyOptionsAllowShrink = true
    }
    if (readForOther(slot, epoch)) return
    const beforeLimits = [...slot.limits.values()]
    const adminManaged = usage.adminManaged === true
    if (adminManaged) {
      slot.limitsFailures = 0
      slot.limitsNextReadAt = 0
      slot.limitsFailedAt = 0
      slot.agyLimitsReason = 'administrator-managed'
      slot.limitsUnsupported = true
    } else if (usage.limits.length > 0 || usage.balances.length > 0) {
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
    }
    // 拿到最新配额后先立即推送给前端，避免被后续的套餐探测或空闲进程重启阻塞展示。
    this.applyVendorUsage(slot, usage, now, {
      skipOptionsRefresh: true,
      dropLimits: adminManaged,
    })
    const afterLimits = [...slot.limits.values()]
    const quotaChanged = antigravityQuotaGroupsChanged(beforeLimits, afterLimits)
    const quotaShrank = antigravityQuotaGroupsShrank(beforeLimits, afterLimits)
    const catalogStale = force
      ? this.isAntigravityCatalogStaleForLimits(slot)
      : this.shouldAutoReprobeStaleAntigravityCatalog(slot)
    const shouldProbePlan =
      slot.agyPlanNeedsRefresh || (probePlan && !signInProbed) || quotaChanged || catalogStale
    if (shouldProbePlan) {
      if (catalogStale) {
        slot.agyStaleCatalogProbedSignature = antigravityQuotaSignature(afterLimits)
      }
      const epochBeforeProbe = slot.agyStateEpoch
      const probed = await this.probeAntigravityPlan(slot, {
        restartIdle: probePlan,
        allowShrink: quotaShrank,
        limitsSnapshot: afterLimits,
        limitsAuthoritative: true,
      })
      if (!probed && slot.runtime?.init.capabilities.authStatus && (quotaChanged || catalogStale)) {
        if (quotaShrank) slot.agyOptionsAllowShrink = true
        this.host.scheduleOptionsRefresh(slot)
      }
      if (readForOther(slot, epoch)) return
      // Restore freshly read limits, balances, or admin-managed state if a plan change cleared them during the probe.
      if (
        (usage.limits.length > 0 || usage.balances.length > 0 || adminManaged) &&
        slot.signIn !== 'required' &&
        !throughGateway(slot) &&
        (slot.agyStateEpoch !== epochBeforeProbe ||
          (adminManaged
            ? slot.agyLimitsReason !== 'administrator-managed' || slot.limits.size > 0
            : slot.limits.size === 0 && slot.balances.length === 0))
      ) {
        if (adminManaged) {
          slot.agyLimitsReason = 'administrator-managed'
          slot.limitsUnsupported = true
        }
        this.applyVendorUsage(slot, usage, now, {
          skipOptionsRefresh: true,
          dropLimits: adminManaged,
        })
      }
    }
  }

  /**
   * Asks agy how it is signed in without opening a browser: a hidden ACP session names the Google
   * plan when signed in, and refuses the session when signed out.
   */
  private async askAntigravitySignIn(slot: Slot): Promise<string | null> {
    const runtime = await this.host.ensureReady(slot.id, true)
    if (!runtime.connection.unpromptedSessions) return slot.signInMethod
    const log = (message: string): void =>
      this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    try {
      if (
        await this.host.readInHiddenSession(slot, runtime, log, undefined, {
          retryDegradedAgy: true,
        })
      ) {
        this.host.signedIn(slot.id)
        await this.syncAntigravityIdentity(slot)
      }
    } catch (error) {
      if (
        error instanceof AgentRequestError &&
        error.kind === 'auth_required' &&
        (isAgyTransientNetworkError(error.message) ||
          (await this.host.checkProxyUnreachable(slot.id, error)))
      ) {
        slot.proxySuppressedAuth = true
        throw new HostError('agent_error', error.message)
      }
      throw this.limitsError(slot, error)
    }
    if (slot.signIn === 'required') {
      throw new HostError('auth_required', t('agent.antigravitySignedOut', { agent: slot.name }))
    }
    return slot.signInMethod
  }

  /**
   * Cancels the `agy usage` read in flight, whose answer would be for an account no longer used.
   * Resolves once its process has ended and its temporary token copies are removed.
   */
  async cancelAntigravityUsage(slot: Slot, reason?: Error): Promise<void> {
    const read = slot.agyUsageRead
    if (!read) return
    read.abort.abort(reason)
    await read.done
  }

  /**
   * 分类处理 Antigravity 限额读取失败：
   * - 明确凭据失效（`invalid_grant`/`unauthorized_client`/401/403/缺本地 Token 文件）才翻转 `signIn = 'required'`；
   * - 瞬态网络故障或后台轮询遇到无明确 OAuth 拒绝的裸登录提示时，保留既有登录态与账号信息，仅记录 `limitsError` 并退避重试。
   */
  private async antigravityLimitsError(
    slot: Slot,
    error: unknown,
    options: { force: boolean; ownHome: string | null },
  ): Promise<HostError> {
    if (!(error instanceof AgentRequestError) || error.kind !== 'auth_required') {
      const action = antigravityLimitsErrorAction(error)
      if (action) {
        return new HostError('agent_error', agentError(error).message, {
          limitsErrorAction: action,
        })
      }
      return agentError(error)
    }
    if (
      isTransientOrProxyNetworkError(error) ||
      (await this.host.checkProxyUnreachable(slot.id, error))
    ) {
      slot.proxySuppressedAuth = true
      return new HostError('agent_error', error.message)
    }
    const kind = antigravityAuthFailureKind(error)
    if (kind === 'confirmed') {
      this.host.authRequired(slot.id)
      return agentError(error)
    }
    if (kind === 'prompt') {
      if (options.ownHome) {
        const summary = await readAgyHomeTokenSummary(options.ownHome, this.host.deps.platform)
        if (!summary.usable) {
          slot.agyTokenPresent = false
          this.host.authRequired(slot.id)
          return agentError(error)
        }
        this.host.deps.diagnostics.log(
          'warn',
          `${slot.name}: agy usage printed a sign-in prompt while local token is still usable; keeping signed-in state for retry`,
        )
        return new HostError('agent_error', error.message)
      }
      const hadSignedIn =
        slot.signIn === 'signed-in' ||
        slot.account?.kind === 'account' ||
        antigravityLimitsRead(slot.signInMethod) === 'read'
      if (!options.force && hadSignedIn) {
        this.host.deps.diagnostics.log(
          'warn',
          `${slot.name}: background agy usage printed a sign-in prompt without explicit credential rejection; keeping signed-in state for retry`,
        )
        return new HostError('agent_error', error.message)
      }
      this.host.authRequired(slot.id)
      return agentError(error)
    }
    if (isAgyTransientNetworkError(error.message)) {
      return new HostError('agent_error', error.message)
    }
    this.host.authRequired(slot.id)
    return agentError(error)
  }

  antigravityHome(slot: Slot): { ownHome: string | null; home: string } {
    const ownHome = this.host.ownHome(slot)
    const defaultHome =
      getEnv(
        this.host.deps.env.agentEnv(slot.id),
        this.host.deps.platform === 'win32' ? 'USERPROFILE' : 'HOME',
        this.host.deps.platform,
      ) || os.homedir()
    return { ownHome, home: ownHome ?? defaultHome }
  }

  /**
   * Whether `slot` executes `agy usage --json` inside an isolated probe home
   * (`<home>/.kettu-usage-probe`, without `conversations/`), avoiding upstream
   * `antigravity-cli#1884` races with active ACP sessions.
   */
  private antigravityUsesIsolatedProbe(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.host.ownHome(slot) !== null) return true
    if (!slot.agyUsesFileStorage) return false
    const detection = slot.h.detection
    const version =
      slot.init?.version ??
      this.host.programVersion(slot.h, detection?.state === 'available' ? detection.spec : null)
    return version === null || supportsAgyIsolation(version)
  }

  /**
   * Whether any Antigravity slot sharing `slot`'s home directory currently has active ACP
   * conversation or turn activity that could race with `agy` CLI startup recovery.
   */
  antigravityBusy(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const busyCount = this.host.hooks().activeTurnSessions ?? this.host.hooks().busySessions
    if (!busyCount) return false
    if (busyCount(slot.id) > 0) return true
    const targetHome = pathKey(this.antigravityHome(slot).home, this.host.deps.platform)
    for (const peer of this.host.slots.values()) {
      if (peer === slot || peer.def.id !== 'antigravity') continue
      if (pathKey(this.antigravityHome(peer).home, this.host.deps.platform) !== targetHome) continue
      if (busyCount(peer.id) > 0) return true
    }
    return false
  }

  /**
   * Whether reading `agy usage --json` for `slot` must defer due to active sessions:
   * - Isolated probe accounts (added `antigravity~*` accounts and file-backed default accounts)
   *   run inside `<home>/.kettu-usage-probe` without `conversations/`, so they never trigger
   *   upstream `antigravity-cli#1884` and never defer for busy sessions (per-slot `limitsRun`,
   *   `limitsMs` cooldown, and `afterOpenings()` prevent overlap).
   * - Keyring-backed default accounts share the user's home directory, so they defer while
   *   active ACP turns/activity are running on that home.
   */
  private antigravityUsageBusy(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.antigravityUsesIsolatedProbe(slot)) return false
    return this.antigravityBusy(slot)
  }

  /** 判断该 Antigravity 槽位是否已满足后台静默读取配额的条件（不弹窗、不拉起常驻进程）。 */
  canReadAntigravityInBackground(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.host.isDisabled(slot.id) || slot.signIn === 'required') return false
    if (!slot.runtime && slot.h.detection && slot.h.detection.state !== 'available') return false
    const ownHome = this.host.ownHome(slot)
    if (ownHome) {
      // 独立账号在重启恢复后可能尚未同步 agyTokenPresent；只要已有本地 Token 或恢复自已登录快照，即可由 readAntigravityLimits 先验文件再静默读取。
      return (
        slot.agyTokenPresent ||
        slot.limits.size > 0 ||
        slot.balances.length > 0 ||
        slot.account?.kind === 'account' ||
        antigravityLimitsRead(slot.signInMethod) === 'read'
      )
    }
    return antigravityLimitsRead(slot.signInMethod) === 'read'
  }

  /**
   * Whether `slot` can read refreshed plan limits in-process via `agy acp` 1.5.31+'s `/usage`
   * slash command on an already-running session child without spawning a second `agy` process.
   */
  canReadAntigravityOverAcp(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const runtime = slot.runtime
    if (!runtime || runtime.connection.isClosed || !runtime.connection.readLiveLimits) return false
    if (this.host.hooks().liveSessions(slot.id) <= 0 || runsOnOldAccount(slot)) return false
    const version =
      runtime.init.version ??
      slot.init?.version ??
      this.host.programVersion(
        slot.h,
        slot.h.detection?.state === 'available' ? slot.h.detection.spec : null,
      )
    return versionAtLeast(version, ANTIGRAVITY_ACP_USAGE_VERSION)
  }

  /**
   * Whether an Antigravity slot is already known to have no Google subscription plan (for example
   * a gateway, API key, cloud project, or a default account whose ACP session answer named no
   * tier).
   */
  antigravityHasNoPlan(slot: Slot, method: string | null = slot.signInMethod): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (throughGateway(slot)) return true
    const read = antigravityLimitsRead(method)
    if (read === 'none') return true
    if (read === 'read') return false
    return !this.host.ownHome(slot) && slot.signInAnswered && slot.signIn !== 'required'
  }

  /**
   * Records an in-process ACP `/usage` response that succeeded without a quota section (such as a
   * third-party gateway) so cooldown applies instead of deferring into a skip-cooldown retry loop.
   */
  private noteAntigravityEmptyLiveLimits(slot: Slot): void {
    slot.limitsReadAt = Date.now()
    this.clearAntigravityLimitsDeferred(slot)
    if (
      slot.signInAnswered &&
      slot.answeredSignIn === null &&
      slot.limits.size === 0 &&
      slot.balances.length === 0 &&
      slot.account?.kind !== 'account'
    ) {
      slot.limitsUnsupported = true
    }
  }

  /**
   * Whether reading Antigravity limits right now must stay deferred due to busy sessions:
   * either ACP `/usage` is unavailable, or an earlier busy-period ACP `/usage` read returned
   * no usable limits and is still within its retry cooldown window.
   */
  shouldDeferAntigravityUsage(slot: Slot, now = Date.now()): boolean {
    if (!this.antigravityUsageBusy(slot)) return false
    return !this.canReadAntigravityOverAcp(slot) || now < slot.limitsDeferredAfterAcpUntil
  }

  clearAntigravityLimitsDeferred(slot: Slot): void {
    slot.limitsDeferred = false
    slot.limitsDeferredAfterAcpUntil = 0
    slot.limitsDeferredLoggedAt = 0
  }

  deferAntigravityLimits(slot: Slot, afterAcp = false): void {
    slot.agyWasBusy = true
    const now = Date.now()
    if (afterAcp) {
      slot.limitsDeferredAfterAcpUntil = slot.agyLiveHeldUntil = now + AGY_ACP_DEFER_COOLDOWN_MS
    }
    if (!slot.limitsDeferred) {
      slot.limitsDeferred = true
      slot.limitsDeferredLoggedAt = now
      this.host.deps.diagnostics.event(slot.id, 'limits read deferred', 'busy sessions')
      return
    }
    if (now - slot.limitsDeferredLoggedAt >= DEFERRED_LIMITS_LOG_INTERVAL_MS) {
      slot.limitsDeferredLoggedAt = now
      const detail =
        slot.limitsReadAt > 0
          ? `busy sessions (last read ${Math.max(0, Math.round((now - slot.limitsReadAt) / 60_000))}m ago)`
          : 'busy sessions'
      this.host.deps.diagnostics.event(slot.id, 'limits read still deferred', detail)
    }
  }

  canRetryAntigravityChildReady(slot: Slot): boolean {
    if (this.host.stopped() || this.host.isDisabled(slot.id)) return false
    return !throughGateway(slot) && !runsOnOldAccount(slot) && this.canReadAntigravityOverAcp(slot)
  }

  /**
   * 在微任务中补刷 Antigravity 配额，确保连续 turn 切换稳定后再触发：
   * - `triggerFresh = false`：仅补刷之前因忙碌被延后的读取；
   * - `triggerFresh = true`（会话活动状态变化时）：账号进入空闲瞬间，若此前被延后、刚从忙碌转空闲，或已有窗口过期/超冷却，立即跟进刷新。
   */
  scheduleDeferredLimitsFlush(slot: Slot, triggerFresh = false, becameIdle = false): void {
    if (this.host.stopped() || slot.def.id !== 'antigravity') return
    // Once its last session ends, the process from before a switch goes too.
    if (runsOnOldAccount(slot) && slot.runtime && !slot.signInAbort) {
      slot.unhealthyRestartPending = true
    }
    const targetHome = pathKey(this.antigravityHome(slot).home, this.host.deps.platform)
    let hasCandidate = triggerFresh || becameIdle
    if (!hasCandidate) {
      for (const peer of this.host.slots.values()) {
        if (peer.def.id !== 'antigravity' || !peer.limitsDeferred) continue
        if (pathKey(this.antigravityHome(peer).home, this.host.deps.platform) === targetHome) {
          hasCandidate = true
          break
        }
      }
    }
    if (!hasCandidate) return
    const existing = this.host.deferredLimitsHomes.get(targetHome)
    if (existing !== undefined) {
      if (triggerFresh) existing.triggerFresh = true
      if (becameIdle) existing.becameIdle = true
      return
    }
    this.host.deferredLimitsHomes.set(targetHome, { triggerFresh, becameIdle })
    queueMicrotask(() => {
      const pending = this.host.deferredLimitsHomes.get(targetHome)
      this.host.deferredLimitsHomes.delete(targetHome)
      if (this.host.stopped() || !pending) return
      const now = Date.now()
      for (const peer of this.host.slots.values()) {
        if (peer.def.id !== 'antigravity') continue
        if (pathKey(this.antigravityHome(peer).home, this.host.deps.platform) !== targetHome)
          continue
        if (this.host.isDisabled(peer.id) || peer.limitsRun) continue
        if (this.shouldDeferAntigravityUsage(peer)) continue
        const expired = this.hasExpiredLimits(peer, now)
        if (
          throughGateway(peer) ||
          this.antigravityHasNoPlan(peer) ||
          peer.limitsUnsupported ||
          peer.signIn === 'required' ||
          this.isLimitsInBackoff(peer, now, expired)
        ) {
          this.clearAntigravityLimitsDeferred(peer)
          continue
        }
        const shortDebounceMs = Math.min(this.host.timings.limitsMs, EXPIRED_LIMITS_DEBOUNCE_MS)
        const busy = this.antigravityUsageBusy(peer)
        const flushes = peer.limitsDeferred && !busy
        const skipCooldown =
          flushes ||
          (pending.becameIdle &&
            this.canReadAntigravityInBackground(peer) &&
            now - peer.limitsReadAt >= shortDebounceMs)
        const freshDue =
          pending.triggerFresh &&
          this.canReadAntigravityInBackground(peer) &&
          ((expired && now - peer.limitsReadAt >= shortDebounceMs) ||
            now - peer.limitsReadAt >= this.host.timings.limitsMs)
        if (!skipCooldown && !freshDue) continue
        // Any other read starts a program, so in between only a running connection is asked.
        const lastTry = Math.max(peer.limitsFailedAt, expired ? 0 : peer.limitsReadAt)
        const between = !busy && !flushes && now - lastTry < this.host.timings.limitsBackgroundMs
        if (between && !canAskLive(this, peer, now)) continue
        const run = between
          ? this.askBetweenReads(peer)
          : this.refreshLimits(peer.id, { skipCooldown, background: !flushes })
        run.catch((error: unknown) => {
          const message = (error as Error).message
          this.host.deps.diagnostics.log(
            'warn',
            `${peer.name}: the deferred plan limits read failed: ${message}`,
          )
        })
      }
    })
  }

  private async askBetweenReads(slot: Slot): Promise<void> {
    await this.host.afterOpenings(slot)
    if ((await askLive(this, slot)) !== 'moved') return
    await this.refreshLimits(slot.id, { background: true })
  }

  async captureAgyIdentityKey(slot: Slot): Promise<string | null> {
    if (slot.def.id !== 'antigravity' || this.host.ownHome(slot)) return null
    const { home } = this.antigravityHome(slot)
    const observed = await readDefaultAgyObservedIdentity(home, this.host.deps.platform).catch(
      () => ({
        email: null,
        usesFileStorage: null,
        sourceKey: null,
      }),
    )
    return observed.sourceKey
  }

  /**
   * Releases idle sessions and stops a stale idle Antigravity control process after an account
   * switch so the next plan probe spawns a fresh process with the new credentials.
   */
  async releaseAfterAntigravitySwitch(slot: Slot): Promise<void> {
    slot.agyChildReadyRetry = slot.agyChildReadyRetried = false
    void this.cancelAntigravityUsage(slot)
    await this.host.hooks().accountChanged(slot.id)
    // Only count user sessions: hidden sessions run on the old account.
    if (slot.runtime && this.host.hooks().liveSessions(slot.id) === 0) {
      await this.host.stopProcess(slot)
    }
  }

  /**
   * Returns true when Antigravity's cached model catalog has at most one model (e.g. a pre-upgrade
   * or degraded Hydrogen-only snapshot) while its observed quota groups already prove multi-model access.
   */
  isAntigravityCatalogStaleForLimits(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const cachedConfig = this.host.hooks().optionsMeta?.(slot.id)?.config
    if (!cachedConfig) return false
    const limits = [...slot.limits.values()]
    return (
      antigravityLimitsExpectMultipleModels(limits) &&
      validAgyModelChoices(cachedConfig).length <= 1
    )
  }

  /**
   * Returns true when an automatic (non-forced) refresh should re-probe a stale Antigravity model
   * catalog, throttled to once per observed quota signature to avoid retry loops on persistent flakes.
   */
  private shouldAutoReprobeStaleAntigravityCatalog(slot: Slot): boolean {
    if (!this.isAntigravityCatalogStaleForLimits(slot)) return false
    const signature = antigravityQuotaSignature([...slot.limits.values()])
    return slot.agyStaleCatalogProbedSignature !== signature
  }

  /**
   * Opens a short-lived hidden ACP session to refresh Google Antigravity's plan tier (`label` /
   * `tier`), available model catalog, and observed email. Never interrupts live sessions (restarts
   * only an idle runtime with zero live sessions, and defers while active turns run) and never
   * throws so callers keep any email and limits already read.
   */
  async probeAntigravityPlan(
    slot: Slot,
    options?: {
      restartIdle?: boolean
      allowShrink?: boolean
      limitsSnapshot?: readonly PlanLimit[]
      limitsAuthoritative?: boolean
    },
  ): Promise<boolean> {
    if (slot.def.id !== 'antigravity' || this.host.isDisabled(slot.id)) return false
    if (slot.runtime?.init.capabilities.authStatus) return false
    await this.host.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) {
      return false
    }
    const ownHome = this.host.ownHome(slot)
    if (ownHome && !slot.agyTokenPresent) return false
    if (antigravityLimitsRead(slot.signInMethod) === 'none') return false
    if (this.antigravityBusy(slot)) {
      slot.agyOptionsRefreshPending = true
      if (options?.allowShrink) slot.agyOptionsAllowShrink = true
      return false
    }
    if (slot.runtime && !slot.runtime.connection.unpromptedSessions) return false
    const wasRunning = Boolean(slot.runtime)
    const quotaOnly = !wasRunning || slot.quotaOnly
    if (options?.restartIdle && slot.runtime && liveSessionCount(slot, this.host.hooks()) === 0) {
      // A long-lived idle `agy acp` process keeps pre-upgrade tier metadata cached; restart it
      // only when no live sessions are attached so existing sessions are never interrupted.
      await this.host.stopProcess(slot)
      if (this.antigravityBusy(slot)) {
        slot.agyOptionsRefreshPending = true
        if (options?.allowShrink) slot.agyOptionsAllowShrink = true
        return false
      }
    }
    slot.agyPlanNeedsRefresh = false
    const log = (message: string): void =>
      this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    const prevState = slot.state
    const prevDetail = slot.detail
    const prevFailures = [...slot.failures]
    try {
      const runtime = await this.host.ensureReady(slot.id, quotaOnly)
      if (!runtime.connection.unpromptedSessions) return false
      const read = await this.host.readInHiddenSession(slot, runtime, log, undefined, {
        allowAgyShrink: options?.allowShrink === true,
        retryDegradedAgy: true,
        limitsSnapshot: options?.limitsSnapshot,
        limitsAuthoritative: options?.limitsAuthoritative === true,
      })
      if (read === null) return false
      await this.syncAntigravityIdentity(slot)
      return true
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        if (
          !isAgyTransientNetworkError(error.message) &&
          !(await this.host.checkProxyUnreachable(slot.id, error))
        ) {
          this.host.authRequired(slot.id, { error })
        }
        return false
      }
      // A failed best-effort plan probe must not leave the agent wedged in `failed` when cached
      // account metadata and `/usage` readings should stay usable.
      if (!slot.runtime && prevState !== 'failed' && slot.state === 'failed') {
        slot.failures = prevFailures
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = prevDetail
        this.host.emit(slot)
      }
      log(`could not refresh its plan tier: ${agentError(error).message}`)
      return false
    } finally {
      if (
        !wasRunning &&
        slot.runtime &&
        liveSessionCount(slot, this.host.hooks()) === 0 &&
        !slot.idleTimer
      ) {
        this.host.sessionsChanged(slot.id)
      }
    }
  }

  /** The default Antigravity agent, whose sign-in is the one the Antigravity app and `agy` use. */
  sharesAntigravitySignIn(slot: Slot): boolean {
    return slot.def.id === 'antigravity' && !this.host.ownHome(slot)
  }

  /** The Google account the default Antigravity agent runs on; null when none is known. */
  sharedAntigravityEmail(slot: Slot): string | null {
    if (!this.sharesAntigravitySignIn(slot) || slot.signIn === 'required') return null
    if (slot.account ? slot.account.kind !== 'account' : slot.signInMethod === 'gemini-api-key') {
      return null
    }
    return slot.account?.email ?? slot.agyEmail
  }

  /** The user signed in through Kettu, so the account there now needs no confirmation. */
  acceptSharedAccount(slot: Slot): void {
    if (!this.sharesAntigravitySignIn(slot)) return
    slot.agyAcceptedEmail = this.sharedAntigravityEmail(slot)
  }

  /**
   * The account the default Antigravity agent's shared sign-in was changed to outside Kettu, until
   * the user accepts it with `accept`; null when it is the one they know. An agent with a sign-in
   * of its own never has one. Clients ask before they send a message.
   */
  async checkSharedAccount(agentId: AgentId, accept?: string): Promise<string | null> {
    const slot = this.host.registeredSlot(agentId)
    if (!this.sharesAntigravitySignIn(slot) || this.host.isDisabled(agentId)) return null
    const connection = slot.runtime?.connection
    if (connection && !connection.isClosed && slot.runtime?.init.capabilities.authStatus) {
      let timer: ReturnType<typeof setTimeout> | undefined
      // A message waits for this, so a slow or failed answer leaves the account last known.
      await Promise.race([
        connection.readAuthStatus?.().catch(() => {}),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, SHARED_ACCOUNT_READ_MS))),
      ])
      clearTimeout(timer)
    }
    const { accountSwitched } = await this.syncAntigravityIdentity(slot)
    if (accountSwitched) {
      await this.releaseAfterAntigravitySwitch(slot)
      this.refreshLimits(agentId).catch(() => {})
    }
    const email = this.sharedAntigravityEmail(slot)
    // Only the account the user was shown is accepted: it may have changed again since.
    if (email !== null && accept !== undefined && sameEmail(accept, email)) {
      slot.agyAcceptedEmail = email
    }
    this.host.emit(slot)
    const known = slot.agyAcceptedEmail
    return email !== null && known !== null && !sameEmail(known, email) ? email : null
  }

  /**
   * The method a `sharesSignIn` agent is signed in with, its own files read again; it may have
   * changed outside Kettu, in its terminal sign-in or its app.
   */
  async readSignInMethod(slot: Slot): Promise<string | null> {
    return (await this.syncAntigravityIdentity(slot)).method
  }

  async syncAntigravityIdentity(
    slot: Slot,
  ): Promise<{ method: string | null; accountSwitched: boolean }> {
    if (slot.def.id !== 'antigravity') return { method: null, accountSwitched: false }
    const epoch = slot.agyStateEpoch
    const { ownHome, home } = this.antigravityHome(slot)
    const text = await readFile(antigravityAuthStateFile(home), 'utf8').catch(() => '')
    if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
    slot.signInFile = antigravitySignInMethod(text)
    let method = this.decideSignIn(slot)
    const beforeSnapshot = accountSnapshot(slot)
    const beforeEmail =
      slot.account?.kind === 'account' ? (slot.account.email ?? slot.agyEmail) : slot.agyEmail
    let changed = false
    let accountSwitched = false

    const tokenTier = (meta: {
      tierDisplayName?: string
      userTier?: string
    }): string | undefined => {
      if (!meta.tierDisplayName && !meta.userTier) return undefined
      return (
        antigravityTierMultiple({
          antigravity: {
            tier: {
              ...(meta.userTier ? { id: meta.userTier } : {}),
              ...(meta.tierDisplayName ? { name: meta.tierDisplayName } : {}),
            },
          },
        }) ?? undefined
      )
    }

    if (ownHome) {
      const summary = await readAgyHomeTokenSummary(ownHome, this.host.deps.platform)
      let email = summary.email
      if (!email) {
        const logInfo = await readAgyLogIdentity(ownHome, this.host.deps.platform).catch(() => ({
          email: null,
          usesFileStorage: null,
        }))
        email = logInfo.email
      }
      // 独立账号的 `agy usage --json` 跑在隔离探针目录内，若 Token 与主目录日志均未记录邮箱，则补充检查探针目录日志。
      if (!email) {
        const probeHome = antigravityUsageProbeHome(ownHome, this.host.deps.platform)
        const probeLog = await readAgyLogIdentity(probeHome, this.host.deps.platform).catch(() => ({
          email: null,
          usesFileStorage: null,
        }))
        email = probeLog.email
      }
      if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
      if (slot.agyTokenPresent !== summary.usable) {
        slot.agyTokenPresent = summary.usable
        changed = true
      }
      if (slot.agyEmail !== email) {
        slot.agyEmail = email
        changed = true
      }
      const hasExplicitApiKey =
        !!slot.def.keySignIn &&
        this.host.deps.envKeyIsSet?.(slot.id, slot.def.keySignIn.variable) === true
      if (slot.runtime?.init.capabilities.authStatus) {
        // Live `auth/status` is authoritative when the process supports it; avoid clearing its
        // account or toggling sign-in state based on absent local token files.
      } else if (summary.usable) {
        const tokenHash = await hashAgyTokenFile(summary.path)
        if (slot.agyStateEpoch !== epoch) {
          return { method: slot.signInMethod, accountSwitched: false }
        }
        const prevTokenHash = slot.agyOwnHomeTokenHash
        const tokenRenewed =
          prevTokenHash !== null && tokenHash !== null && tokenHash !== prevTokenHash
        const switched = Boolean(beforeEmail && email && beforeEmail !== email)
        if (slot.credentialExpired && !switched && !tokenRenewed) {
          if (prevTokenHash === null && tokenHash !== null) slot.agyOwnHomeTokenHash = tokenHash
        } else {
          slot.agyOwnHomeTokenHash = tokenHash
          const label = summary.tierDisplayName ?? ''
          const tier = tokenTier(summary)
          if (slot.credentialExpired) {
            slot.credentialExpired = false
            changed = true
          }
          if (slot.signIn !== 'signed-in') {
            slot.signIn = 'signed-in'
            changed = true
          }
          const clearedBlock =
            !switched &&
            !tokenRenewed &&
            beforeEmail === null &&
            email !== null &&
            (slot.limitsUnsupported || slot.agyLimitsReason !== null)
          if (switched || tokenRenewed) {
            accountSwitched = true
            slot.account = {
              kind: 'account',
              label,
              email: email ?? slot.account?.email ?? null,
              ...(tier ? { tier } : {}),
            }
            accountMoved(slot)
            this.resetLimitsBackoff(slot)
            slot.answeredSignIn = null
            slot.signInAnswered = false
            slot.agyPlanNeedsRefresh = true
            slot.agyStaleCatalogProbedSignature = null
            method = this.decideSignIn(slot)
            changed = true
          } else {
            if (clearedBlock) {
              this.resetLimitsBackoff(slot)
              slot.limitsReadAt = 0
              changed = true
            }
            if (slot.account) {
              const nextEmail = email && slot.account.email !== email ? email : slot.account.email
              const fillLabel =
                slot.account.kind === 'account' && !slot.account.label && Boolean(label)
              const nextLabel = fillLabel ? label : slot.account.label
              const nextTier = fillLabel && !slot.account.tier && tier ? tier : slot.account.tier
              if (
                nextEmail !== slot.account.email ||
                nextLabel !== slot.account.label ||
                nextTier !== slot.account.tier
              ) {
                slot.account = {
                  ...slot.account,
                  email: nextEmail,
                  label: nextLabel,
                  ...(nextTier ? { tier: nextTier } : {}),
                }
                changed = true
              }
            } else if (!hasExplicitApiKey) {
              slot.account = { kind: 'account', label, email, ...(tier ? { tier } : {}) }
              changed = true
            }
          }
        }
      } else if (!hasExplicitApiKey) {
        const hadSignIn =
          slot.signIn === 'signed-in' ||
          slot.account?.kind === 'account' ||
          slot.agyOwnHomeTokenHash !== null
        slot.agyOwnHomeTokenHash = null
        if (slot.signIn !== 'required') {
          slot.signIn = 'required'
          changed = true
        }
        if (slot.account && slot.account.kind !== 'api_key') {
          slot.account = null
          changed = true
        }
        if (hadSignIn) {
          slot.credentialExpired = false
          accountMoved(slot)
          slot.limitsPending = false
          this.resetLimitsBackoff(slot)
          accountSwitched = true
          changed = true
        }
      }
    } else {
      // Default Antigravity agent: read-only local log/file lookup so external `agy` switches
      // refresh cached identity (and detect file-backed token storage) without triggering OS
      // keychain prompts or overriding live `auth/status` identity.
      const observed = await readDefaultAgyObservedIdentity(home, this.host.deps.platform).catch(
        (): AgyObservedIdentity => ({
          email: null,
          usesFileStorage: null,
          sourceKey: null,
          tokenUsable: false,
        }),
      )
      if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
      slot.agyUsesFileStorage = observed.usesFileStorage === true && observed.tokenUsable === true
      if (!slot.runtime?.init.capabilities.authStatus) {
        const stalePreLogout =
          observed.sourceKey !== null && observed.sourceKey === slot.agyClearedIdentityKey
        const sameExpiredObservation =
          slot.credentialExpired &&
          observed.sourceKey !== null &&
          observed.sourceKey === slot.agyIdentityKey
        if (!stalePreLogout && observed.email) {
          const prevIdentityKey = slot.agyIdentityKey
          const prevClearedKey = slot.agyClearedIdentityKey
          // The first identity seen after Kettu itself signed in or out is the user's own doing.
          if (prevClearedKey !== null) slot.agyAcceptedEmail = observed.email
          slot.agyClearedIdentityKey = null
          slot.agyIdentityKey = observed.sourceKey
          if (slot.agyEmail !== observed.email) {
            slot.agyEmail = observed.email
            changed = true
          }
          const isApiKey = slot.account?.kind === 'api_key' || method === 'gemini-api-key'
          const freshIdentity =
            !sameExpiredObservation &&
            (observed.tokenUsable === true ||
              (beforeEmail !== null && beforeEmail !== observed.email) ||
              (prevIdentityKey !== null &&
                observed.sourceKey !== null &&
                observed.sourceKey !== prevIdentityKey) ||
              (prevClearedKey !== null && observed.sourceKey !== prevClearedKey))
          if (!isApiKey && (slot.signIn !== 'required' || freshIdentity)) {
            const label = observed.tierDisplayName ?? ''
            const tier = tokenTier(observed)
            const healedRequired = slot.signIn === 'required' && freshIdentity
            const switched =
              healedRequired || Boolean(beforeEmail && beforeEmail !== observed.email)
            if (switched) {
              if (healedRequired) {
                slot.signIn = 'signed-in'
                slot.credentialExpired = false
              }
              accountSwitched = true
              slot.account = {
                kind: 'account',
                label,
                email: observed.email,
                ...(tier ? { tier } : {}),
              }
              accountMoved(slot)
              this.resetLimitsBackoff(slot)
              slot.answeredSignIn = null
              slot.signInAnswered = false
              slot.agyPlanNeedsRefresh = true
              slot.agyStaleCatalogProbedSignature = null
              method = this.decideSignIn(slot)
              changed = true
            } else {
              if (
                beforeEmail === null &&
                (slot.limitsUnsupported || slot.agyLimitsReason !== null)
              ) {
                this.resetLimitsBackoff(slot)
                slot.limitsReadAt = 0
                changed = true
              }
              if (slot.account?.kind === 'account') {
                const nextEmail =
                  slot.account.email !== observed.email ? observed.email : slot.account.email
                const fillLabel = !slot.account.label && Boolean(label)
                const nextLabel = fillLabel ? label : slot.account.label
                const nextTier = fillLabel && !slot.account.tier && tier ? tier : slot.account.tier
                if (
                  nextEmail !== slot.account.email ||
                  nextLabel !== slot.account.label ||
                  nextTier !== slot.account.tier
                ) {
                  slot.account = {
                    ...slot.account,
                    email: nextEmail,
                    label: nextLabel,
                    ...(nextTier ? { tier: nextTier } : {}),
                  }
                  changed = true
                }
              } else if (!slot.account && slot.signIn === 'signed-in') {
                slot.account = {
                  kind: 'account',
                  label,
                  email: observed.email,
                  ...(tier ? { tier } : {}),
                }
                changed = true
              }
            }
          }
        }
      }
    }

    if (settleLimitsOwner(slot)) changed = true
    if (changed) this.host.emit(slot)
    if (accountSwitched || accountIdentityChanged(beforeSnapshot, accountSnapshot(slot))) {
      void this.host.hooks().accountChanged(slot.id)
    }
    return { method, accountSwitched }
  }

  /**
   * Google Antigravity's sign-in from what agy showed and the key Kettu holds for it: agy writes
   * its auth state file only when an ACP client calls `authenticate`, so a sign-in in its app or
   * terminal leaves none.
   */
  decideSignIn(slot: Slot): string | null {
    const key = slot.def.keySignIn
    const method = antigravitySignIn({
      answered: slot.answeredSignIn,
      file: slot.signInFile,
      key: !!key && this.host.deps.envKeyIsSet?.(slot.id, key.variable) === true,
    })
    if (method !== slot.signInMethod) {
      slot.signInMethod = method
      this.host.emit(slot)
    }
    return method
  }

  /**
   * Queries Grok's `x.ai/auth/info` without mutating the slot. A running Grok never sees a
   * sign-in made in a terminal, so `reload` has it load the cached token first; null when the
   * reply cannot be read.
   */
  private async queryGrokSignIn(
    slot: Slot,
    connection: AgentConnection,
    reload: boolean,
  ): Promise<GrokSignIn | null> {
    const request = connection.request?.bind(connection)
    if (!request || !versionAtLeast(runningVersion(slot), GROK_READS_VERSION)) return null
    const ask = async () => parseGrokAuthInfo(await request<unknown>('_x.ai/auth/info', {}))
    if (reload) {
      // Without a cached token it ends within seconds and opens no browser (1.0.88).
      await connection.authenticate(GROK_CACHED_SIGN_IN).catch(() => {})
    }
    const signIn = await ask()
    if (!signIn)
      this.host.deps.diagnostics.ignored(slot.id, null, 'x.ai/auth/info with an unknown shape')
    return signIn
  }

  /** 通过 CodeBuddy ACP 扩展方法 `_codebuddy.ai/getUserInfo` 读取当前登录账号信息。 */
  async readCodebuddySignIn(slot: Slot, connection: AgentConnection): Promise<void> {
    const request = connection.request?.bind(connection)
    if (!request) return
    let reply: unknown
    try {
      reply = await request<unknown>('_codebuddy.ai/getUserInfo', {})
    } catch (error) {
      // 旧版本 CodeBuddy 未实现 `_codebuddy.ai/getUserInfo` 时静默忽略。
      if (this.isMethodNotFoundError(error)) return
      throw error
    }
    const account = parseCodebuddyUserInfo(reply)
    const disk = await readCodebuddyDiskState({
      env: this.host.deps.env.agentEnv(slot.id),
      home: this.host.deps.homeDir ?? os.homedir(),
      platform: this.host.deps.platform,
    })
    if (slot.codebuddyCredHash === null) {
      slot.codebuddyCredHash = disk.hash
    }
    if (account) {
      const id = await readCodebuddyAccountId({
        env: this.host.deps.env.agentEnv(slot.id),
        home: this.host.deps.homeDir ?? os.homedir(),
        platform: this.host.deps.platform,
        now: Date.now(),
      })
      if (id) {
        account.id = id
        account.nicknameLabel = true
      }
      // `_codebuddy.ai/getUserInfo` reads cached local session metadata without validating the
      // cloud token; while 401 credential expiry is active, never flip back to `'signed-in'`.
      if (slot.credentialExpired) return
      slot.authenticatedRun = slot.launched
      this.host.setAccount(slot, account)
      if (slot.signIn !== 'signed-in') this.host.signedIn(slot.id)
    } else if (!slot.apiKey && slot.account?.kind === 'account') {
      if (slot.credentialExpired) {
        slot.account = null
        this.host.emit(slot)
        return
      }
      // Previously signed in via subscription with no API key, and getUserInfo is now empty.
      this.signedOut(slot)
    }
  }

  /** Reads Grok's sign-in from `x.ai/auth/info` and applies it to `slot`. */
  async readGrokSignIn(
    slot: Slot,
    connection: AgentConnection,
    init: AgentInit,
    reload: boolean,
  ): Promise<GrokSignIn | null> {
    const signIn = await this.queryGrokSignIn(slot, connection, reload)
    if (!reload) {
      slot.grokFreshSignIn = signIn ? { run: slot.launched, signIn } : null
    }
    if (signIn?.account) {
      if (isAccountIdentitySwitch(slot.account, signIn.account)) {
        slot.grokIdentityCache = null
        slot.limitsUnsupported = false
      }
      if (signIn.account.kind === 'api_key') {
        slot.limits.clear()
        slot.balances = []
      }
      const enriched = await this.enrichGrokAccount(slot, init, signIn.account)
      this.host.setAccount(slot, enriched)
    } else if (signIn) {
      this.signedOut(slot)
    }
    return signIn
  }

  /** 结合 `initialize.authMethods` 与已知套餐名补全 Grok 账号展示信息。 */
  private grokAccountFor(
    slot: Slot,
    init: AgentInit,
    account: AgentAccount,
    tier?: string | null,
  ): AgentAccount {
    if (account.kind !== 'account') return account
    const provider = grokSignInProvider(init.authMethods)
    const previousLabel = slot.account?.kind === 'account' ? slot.account.label : null
    return formatGrokAccount(account, {
      provider,
      tier: tier && !throughGateway(slot) ? tier : null,
      previousLabel: throughGateway(slot) ? null : previousLabel,
    })
  }

  private grokCliHost(): GrokCliHost {
    return {
      platform: this.host.deps.platform,
      runProgram: this.host.deps.runProgram,
      agentEnv: (id) => this.host.deps.env.agentEnv(id),
      display: (slot) => this.host.display(slot),
      logWarn: (message) => this.host.deps.diagnostics.log('warn', message),
    }
  }

  /**
   * 当 `_x.ai/auth/info` 返回已登录但缺少真实邮箱（如 Sign in with Cursor）时，
   * 回退调用带缓存与超时保护的 `grok whoami` / `grok about` 补全邮箱与套餐等级。
   */
  private async enrichGrokAccount(
    slot: Slot,
    init: AgentInit,
    account: AgentAccount,
    tier?: string | null,
    options: { force?: boolean } = {},
  ): Promise<AgentAccount> {
    if (account.kind !== 'account' || account.email || throughGateway(slot)) {
      return this.grokAccountFor(slot, init, account, tier)
    }
    const identity = await readGrokCliIdentityHelper(this.grokCliHost(), slot, options)
    const email = identity?.email ?? account.email
    const mergedTier = tier ?? identity?.tier ?? null
    return this.grokAccountFor(slot, init, { ...account, email }, mergedTier)
  }

  /** 判断 ACP RPC 错误是否为 JSON-RPC Method not found（-32601）。 */
  private isMethodNotFoundError(error: unknown): boolean {
    if (!(error instanceof AgentRequestError)) return false
    return error.code === -32601 || /\bmethod not found\b/i.test(error.message)
  }

  /** Grok's plan from `x.ai/billing`, with CLI `grok usage` fallback when billing RPC is absent. */
  private async readGrokLimits(
    slot: Slot,
    runtime: AgentRuntime,
    force: boolean,
    wasRunning = true,
  ): Promise<void> {
    const { connection, init } = runtime
    if (!connection.request || !versionAtLeast(runningVersion(slot), GROK_READS_VERSION)) return
    const fresh =
      !wasRunning && slot.grokFreshSignIn && slot.grokFreshSignIn.run === slot.launched
        ? slot.grokFreshSignIn.signIn
        : null
    slot.grokFreshSignIn = null
    const signIn = fresh ?? (await this.queryGrokSignIn(slot, connection, force))
    if (signIn?.account && isAccountIdentitySwitch(slot.account, signIn.account)) {
      slot.grokIdentityCache = null
      slot.limitsUnsupported = false
    }
    if (signIn?.state === 'unauthenticated') {
      this.signedOut(slot)
      return
    }
    // API key sign-ins have no subscription plan, and Grok rejects `_x.ai/billing` with
    // auth_required (-32000) for them; calling it would falsely sign the agent out.
    if (signIn?.account?.kind === 'api_key' || (!signIn && slot.account?.kind === 'api_key')) {
      const hadUsage = slot.limits.size > 0 || slot.balances.length > 0
      slot.limits.clear()
      slot.balances = []
      slot.limitsReadAt = Date.now()
      this.clearLimitsError(slot)
      if (signIn?.account) this.host.setAccount(slot, signIn.account)
      else if (hadUsage) this.host.emit(slot)
      if (slot.signIn !== 'signed-in') this.host.signedIn(slot.id)
      return
    }
    const now = Date.now()
    const epoch = slot.accountEpoch
    let usage: VendorUsage | null
    try {
      const reply = await connection.request<unknown>('_x.ai/billing', {})
      if (readForOther(slot, epoch)) return
      usage = parseGrokBilling(reply, now)
      if (!usage) {
        if (signIn?.account) {
          this.host.setAccount(
            slot,
            await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
          )
        }
        if (signIn && slot.signIn !== 'signed-in') this.host.signedIn(slot.id)
        throw this.limitsError(slot, new Error(t('agent.unknownUsageReply')))
      }
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        this.signedOut(slot)
        return
      }
      if (this.isMethodNotFoundError(error)) {
        const cli = await readGrokCliUsageHelper(this.grokCliHost(), slot, now)
        if (cli.kind === 'unauthenticated') {
          this.signedOut(slot)
          return
        }
        if (cli.kind === 'usage') {
          usage = cli.usage
        } else {
          // 团队托管或当前版本无用量接口：保留已确认的登录态与身份，仅在套餐限额区显示友好说明，不再向账号栏抛错。
          if (signIn?.account) {
            this.host.setAccount(
              slot,
              await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
            )
          }
          if (cli.kind === 'team_managed') {
            slot.limits.clear()
            slot.balances = []
          }
          slot.limitsReadAt = now
          slot.limitsUnsupported = true
          this.limitsReadEnded(
            slot,
            t(
              cli.kind === 'team_managed'
                ? 'agent.grokTeamManagedUsage'
                : 'agent.grokUsageUnavailable',
            ),
          )
          if (signIn && slot.signIn !== 'signed-in') this.host.signedIn(slot.id)
          return
        }
      } else {
        if (signIn?.account) {
          this.host.setAccount(
            slot,
            await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
          )
        }
        throw error
      }
    }
    const baseAccount = signIn?.account ?? (slot.account?.kind === 'account' ? slot.account : null)
    const account = baseAccount
      ? await this.enrichGrokAccount(slot, init, baseAccount, usage.tier, { force })
      : null
    if (account) this.host.setAccount(slot, account)
    const applied =
      account?.kind === 'account'
        ? { ...usage, ...(account.label ? { tier: account.label } : {}), account }
        : usage
    this.applyVendorUsage(slot, applied, now)
    if (slot.signIn !== 'signed-in') this.host.signedIn(slot.id)
  }

  /** The agent says it is signed out: its account and the plan it read are gone. */
  signedOut(slot: Slot, options?: { localOnly?: boolean; error?: unknown }): void {
    this.host.guardAuthFlip(
      slot,
      () => {
        const before = accountSnapshot(slot)
        slot.signIn = 'required'
        slot.credentialExpired = false
        slot.account = null
        slot.claudeTokenIdentityAuthoritative = false
        slot.claudeAuthStatusOAuthToken = false
        slot.grokIdentityCache = null
        accountMoved(slot)
        slot.limitsPending = false
        this.resetLimitsBackoff(slot)
        this.host.resetCursorExtraUsage(slot)
        this.clearAntigravityLimitsDeferred(slot)
        slot.agyOptionsAllowShrink = false
        slot.agyStaleCatalogProbedSignature = null
        this.host.emit(slot)
        if (accountIdentityChanged(before, accountSnapshot(slot))) {
          void this.host.hooks().accountChanged(slot.id)
        }
      },
      options,
    )
  }

  applyVendorUsage(
    slot: Slot,
    usage: VendorUsage,
    now: number,
    options?: { skipOptionsRefresh?: boolean; dropLimits?: boolean },
  ): void {
    if (this.host.isOfficialDisabled(slot.id)) return
    const wasRequired = slot.signIn === 'required'
    const beforeAccount = slot.account
    const beforeLimits = [...slot.limits.values()]
    if (usage.limits.length > 0 || usage.balances.length > 0) {
      slot.agyLimitsReason = null
    }
    const gateway = throughGateway(slot)
    // Another account's sign-in: the name and email known are those of the one before.
    if (usage.accountId && slot.account?.id && slot.account.id !== usage.accountId) {
      slot.account = null
    }
    if (usage.account && !gateway) {
      slot.account = {
        ...usage.account,
        email: usage.account.email ?? (slot.def.id === 'antigravity' ? slot.agyEmail : null),
      }
    } else if (usage.tier && !gateway) {
      slot.account =
        slot.account && slot.account.kind !== 'none'
          ? { ...slot.account, label: usage.tier, email: slot.account.email ?? slot.agyEmail }
          : { kind: 'account', label: usage.tier, email: slot.agyEmail }
      if (slot.def.id === 'codebuddy') {
        delete slot.account.nicknameLabel
        if (beforeAccount?.label !== usage.tier) delete slot.account.tier
      }
    } else if (slot.account?.kind === 'none') {
      slot.account = null
    }
    if (slot.def.id === 'antigravity' && !gateway && !slot.account && slot.agyEmail) {
      slot.account = { kind: 'account', label: '', email: slot.agyEmail }
    }
    if (usage.accountId && !gateway && (!slot.account || slot.account.kind === 'account')) {
      slot.account = {
        ...(slot.account ?? { kind: 'account', label: '', email: null }),
        id: usage.accountId,
      }
    }
    const moved = settleLimitsOwner(slot)
    if (!moved && isAccountIdentitySwitch(beforeAccount, slot.account)) {
      accountMoved(slot)
    }
    slot.limitsPending = false
    const dropLimits =
      options?.dropLimits === true ||
      gateway ||
      usage.authoritativeEmpty === true ||
      (usage.account?.kind === 'api_key' && usage.limits.length === 0) ||
      (usage.limits.length === 0 && usage.balances.length > 0)
    // Keep previously valid balances only when a non-authoritative read returns empty limits and balances.
    if (dropLimits || usage.balances.length > 0 || usage.limits.length > 0) {
      slot.balances = gateway ? [] : usage.balances
    }
    // 成功读到厂商配额即证明当前凭据有效，需同步翻转登录态避免卡在「需要登录」。
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    slot.limitsReadAt = now
    this.clearAntigravityLimitsDeferred(slot)
    this.clearLimitsError(slot)
    const nextLimits = dropLimits
      ? []
      : OWN_EXTRA_USAGE.has(slot.def.id) && usage.limits.length > 0
        ? usage.limits
        : mergeReadLimits([...slot.limits.values()], usage.limits, now)
    slot.limits = new Map(nextLimits.map((item) => [item.window, item]))
    if (slot.def.id === 'cursor') this.syncCursorExtraUsage(slot, usage, now)
    this.host.emit(slot)
    if (wasRequired) this.host.hooks().signedIn(slot.id)
    if (!options?.skipOptionsRefresh) {
      const modelsChangedByAccount = accountModelsMayHaveChanged(slot, beforeAccount, slot.account)
      if (slot.def.id === 'antigravity') {
        const afterLimits = [...slot.limits.values()]
        const quotaChanged = antigravityQuotaGroupsChanged(beforeLimits, afterLimits)
        const quotaShrank = antigravityQuotaGroupsShrank(beforeLimits, afterLimits)
        const catalogStale = this.shouldAutoReprobeStaleAntigravityCatalog(slot)
        if (modelsChangedByAccount || quotaChanged || catalogStale) {
          if (catalogStale) {
            slot.agyStaleCatalogProbedSignature = antigravityQuotaSignature(afterLimits)
          }
          if (quotaShrank) slot.agyOptionsAllowShrink = true
          if (slot.runtime || slot.starting) {
            this.host.scheduleOptionsRefresh(slot)
          } else if (quotaChanged || catalogStale) {
            void this.probeAntigravityPlan(slot, {
              allowShrink: quotaShrank,
              limitsSnapshot: afterLimits,
              limitsAuthoritative: true,
            })
          }
        }
      } else if (slot.def.id === 'devin') {
        const missingModels =
          !this.host.hooks().optionsKnown(slot.id) ||
          this.host.hooks().optionsMeta?.(slot.id)?.hasModelOption === false
        if (wasRequired || modelsChangedByAccount || missingModels) {
          slot.genericOptionsProbedAt = 0
          slot.genericOptionsProbedFingerprint = null
          if (slot.runtime || slot.starting) {
            this.host.scheduleOptionsRefresh(slot)
          } else if (
            !this.host.stopped() &&
            !this.host.isDisabled(slot.id) &&
            !slot.optionsRun &&
            !slot.firstOptionsRun
          ) {
            void this.host.readOptions(slot.id)
          }
        }
      } else if (modelsChangedByAccount) {
        this.host.scheduleOptionsRefresh(slot)
      }
    }
  }

  /**
   * Runs the agent's report in a hidden session; null when the agent cannot run one. A report
   * Kettu cannot read is a failed read, whose error never quotes the agent's reply.
   */
  private async reportLimits(
    slot: Slot,
    runtime: AgentRuntime,
    report: LimitsReport,
  ): Promise<{ usage: VendorUsage; now: number } | null> {
    const dir = this.host.deps.reportsDir
    await mkdir(dir, { recursive: true })
    const log = (message: string): void => this.host.deps.diagnostics.log('warn', message)
    let messages: string[]
    try {
      messages = await runReport(
        runtime,
        async () => {
          const setup = await runtime.connection.newSession(dir, { hidden: 'limits' })
          const degradedAgy =
            slot.def.id === 'antigravity' &&
            (hasEmptyAgyModelTable(setup.config, { requireModelOption: true }) ||
              runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
          // Only while none are known: the empty folder's defaults never replace a session's.
          if (!this.host.hooks().optionsKnown(slot.id) && !degradedAgy) {
            this.host
              .hooks()
              .optionsSeen(slot.id, setup.config, dir, setup.modelLevels, setup.modelSpeeds)
          }
          return setup.sessionId
        },
        report,
        log,
      )
    } catch (error) {
      throw this.limitsError(slot, error)
    }
    const now = Date.now()
    slot.limitsReadAt = now
    const usage = messages
      .map((text) => report.parse(text, now))
      .findLast((parsed) => parsed !== null)
    if (usage) return { usage, now }
    // No hidden session ran the report, which `runReport` logged.
    if (!runtime.connection.hiddenSessions) return null
    log(`${slot.name}: ${report.command} gave no report Kettu can read`)
    throw new HostError(
      'agent_error',
      t('agent.unreadableLimits', { agent: slot.name, command: report.command }),
    )
  }

  private limitsError(slot: Slot, error: unknown): HostError {
    if (error instanceof AgentRequestError && error.kind === 'auth_required') {
      if (isTransientOrProxyNetworkError(error) || this.host.isProxyUnreachable(slot.id)) {
        slot.proxySuppressedAuth = true
        this.host.noteNetworkError(slot.id, error)
        return new HostError('agent_error', error.message, error.data)
      }
      this.host.authRequired(slot.id, { error })
    } else {
      this.host.noteNetworkError(slot.id, error)
    }
    return agentError(error)
  }
}
