// The desktop app's Kettu account: signing in through the system browser with a loopback redirect
// and PKCE (RFC 8252), refreshing tokens when needed, and signing out. Main alone holds the tokens:
// the access token only in memory, the refresh token as `store.ts` keeps it.

import type {
  AccountPlan,
  AccountRefreshProblem,
  AccountStatus,
  AccountUsage,
  SignedOutReason,
  SignInFailure,
} from '@shared/account'
import type { Locale } from '@shared/locale'
import { parseAccountRelayGroups, relayTokenGroups, type RelayGroup } from '@shared/remote/relay'
import type { ReportSubmitFailure } from '@shared/report'
import type { BetaVerificationStatus, BetaVoteInput } from '@shared/updates'
import type { Logger } from '../log'
import type { IdentityCipher } from '../remote-identity'
import { listenLoopback, type Loopback } from './loopback'
import {
  AccountNetworkError,
  AccountServiceError,
  DAEMON_CLIENT,
  DESKTOP_CLIENT,
  DEVICE_LIMIT,
  isRevokedRefreshError,
  isTransientRefreshError,
  newPkce,
  newState,
  normalizeClientField,
  normalizeClientName,
  normalizeDeviceId,
  REFRESH_FAILURE_COOLDOWN_MS,
  REFRESH_RETRY_WINDOW_MS,
  REFRESH_TIMEOUT_MS,
  retryRefresh,
  revokedReason,
  signInFailure,
  submitFailure,
  type AccountApi,
  type AccountClient,
  type ClientInfo,
  type DaemonDelegationMode,
  type DelegatedDaemon,
  type Me,
  type ReportUpload,
  type TokenSet,
} from './service'
import {
  AccountRefreshLockError,
  openToken,
  peekAccount,
  readAccount,
  removeAccount,
  sealToken,
  withAccountRefreshLock,
  writeAccount,
  type AccountRefreshLockOptions,
  type StoredAccount,
} from './store'
import { readJsonFile, UnreadFileError } from '../json-file'
import { noteUnread } from '../unread-files'

/** How long the browser has to come back before the loopback port closes. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60_000
/** 账号头像拉取失败后的默认重试冷却时间（毫秒），避免窗口频繁聚焦反复发起请求。 */
export const AVATAR_RETRY_COOLDOWN_MS = 30_000
/** Short backoff delays (ms) when retrying a failed atomic write of a rotated refresh token. */
const PERSIST_RETRY_DELAYS_MS: readonly number[] = [50, 150]
/** Escalating backoff delays (ms) for background retries when flushing an unpersisted rotated token. */
const PENDING_PERSIST_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 30_000, 60_000]
/** Default upper bound (ms) for waiting on local persistence during shutdown. */
export const DEFAULT_FLUSH_TIMEOUT_MS = 3_000

export interface StoredSignIn {
  stored: StoredAccount | null
  /** Its file is there and did not read, which does not mean signed out. */
  unread: boolean
}

export interface AccountOptions {
  file: string
  api: AccountApi
  /** The OAuth client this sign-in belongs to, the desktop app's unless the daemon runs it. */
  client?: string
  cipher: IdentityCipher
  clientInfo: () => Promise<ClientInfo>
  /** Current host display name (custom name if set, else system hostname) to sync on the service. */
  deviceName?: () => string
  locale: () => Locale
  openBrowser: (url: string) => Promise<void>
  bringToFront: () => void
  /** The picture at an avatar URL as a data: URL; null when it is none or did not load. */
  avatar: (url: string) => Promise<string | null>
  /** 清理底层头像失败/404 退避缓存并中止挂起请求，便于刷新恢复、切代理或重连时立即重试。 */
  resetAvatarRetry?: () => void
  /** What the browser shows when the sign-in failed after it came back to Kettu. */
  failureText: () => string
  /** Whether Kettu's services are on for this computer; while off, nothing here reaches them. */
  cloud: () => boolean
  changed: (status: AccountStatus) => void
  log: Logger
  timeoutMs?: number
  now?: () => number
  /** Backoff delays (ms) for retrying transient refresh failures within the server grace window. */
  refreshRetryDelaysMs?: readonly number[]
  /** Maximum elapsed time (ms) from first refresh attempt in which retries may start. */
  refreshRetryWindowMs?: number
  /** Escalating cooldowns (ms) after an exhausted transient refresh round. */
  refreshCooldownMs?: readonly number[]
  /** 返回当前已知的代理配置阻断原因（例如 Electron 不支持的带账密 SOCKS 代理），用于精确归因刷新失败。 */
  proxyWarning?: () => 'socks-proxy-auth' | null
  /** Last passive sign-out reason persisted from a previous run (applied when signed out on load). */
  initialSignedOutReason?: SignedOutReason | null
  /** Notifies the host to persist or clear the last passive sign-out reason across restarts. */
  onSignedOutReasonChanged?: (reason: SignedOutReason | null) => void
  /** Optional `writeAccount` override for deterministic persistence-failure tests. */
  writeAccount?: (path: string, stored: StoredAccount) => Promise<void>
  /** Backoff delays (ms) when retrying a failed `writeAccount` during refresh rotation. */
  persistRetryDelaysMs?: readonly number[]
  /** Backoff delays (ms) for background retries when flushing an unpersisted rotated token. */
  pendingPersistRetryDelaysMs?: readonly number[]
  /** Optional loopback listener override, mainly for observing server lifecycle in tests. */
  listenLoopback?: typeof listenLoopback
  /** Optional cross-process refresh lock tuning for deterministic tests. */
  refreshLock?: AccountRefreshLockOptions
}

const PROXY_ERROR_PATTERN =
  /ERR_SOCKS_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_AUTH_UNSUPPORTED|ERR_MANDATORY_PROXY_CONFIGURATION_FAILED/i

/**
 * 结合当前已知代理告警与底层错误信息，识别账号刷新是否被失效代理阻断；
 * 普通瞬态网络波动或上游 5xx 返回 null，避免短暂抖动误报代理故障。
 */
function classifyRefreshProblem(
  error: unknown,
  proxyWarning: 'socks-proxy-auth' | null,
): AccountRefreshProblem | null {
  if (proxyWarning === 'socks-proxy-auth') return 'socks-proxy-auth'
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 4 && current; depth++) {
    if (current instanceof Error) {
      if (current.message) parts.push(current.message)
      current = current.cause
    } else {
      parts.push(String(current))
      break
    }
  }
  if (PROXY_ERROR_PATTERN.test(parts.join(' '))) return 'proxy'
  return null
}

function isBetaAuthRefused(error: unknown): boolean {
  return (
    error instanceof AccountServiceError &&
    (error.status === 401 || error.code === 'unauthorized' || error.code === 'invalid_token')
  )
}

/** The stored sign-in went while a request was out, as by Sign out. */
class SignedOut extends Error {}

/** Shutdown already started before a new refresh request was dispatched. */
class AccountStopped extends Error {}

/** The refresh token could not be decrypted, as in a data folder copied from another computer. */
class TokenUnreadable extends Error {}

interface ClientMetadataTarget {
  generation: number
  accountId: string
  name: string
  version: string | null
  os: string | null
  arch: string | null
  deviceId: string | null
}

interface ReportedClientState {
  generation: number
  accountId: string
  name: string
  version: string | null
  os: string | null
}

interface PendingSignIn {
  loopback: Loopback
  url: string | null
  opening: boolean
  exchanging: boolean
}

interface PendingTokenPersist {
  generation: number
  accountId: string
  /** Plaintext rotated refresh token retained in memory until disk catches up or is superseded. */
  refreshToken: string
  /** True once `this.stored` holds the sealed form of `refreshToken`. */
  sealed: boolean
  retryAttempts: number
}

type DiskWriteCheck =
  | { kind: 'writable' }
  | { kind: 'already-persisted' }
  | { kind: 'external'; account: StoredAccount }
  | { kind: 'stale' }

/** A call that needs the Kettu account found the client signed out, or the service ended it. */
export class NotSignedIn extends Error {
  constructor() {
    super('Not signed in to a Kettu account')
    this.name = 'NotSignedIn'
  }
}

export class Account {
  private access: { token: string; expiresAt: number } | null = null
  private refreshing: Promise<string> | null = null
  private reloadPending: Promise<void> | null = null
  private reloading: Promise<void> | null = null
  private refreshBackoffAbort: AbortController | null = null
  private refreshStartedAt: number | null = null
  private refreshPhase: 'idle' | 'starting' | 'request' | 'persisting' = 'idle'
  private refreshAttemptStartedAt: number | null = null
  private lastPersistedToken: string | null = null
  private pendingPersist: PendingTokenPersist | null = null
  private pendingPersistTimer: ReturnType<typeof setTimeout> | null = null
  private flushingPendingPersist: Promise<void> | null = null
  private proxyChangeSeq = 0
  private refreshFailures = 0
  private refreshCooldownUntil = 0
  private lastTransientError: Error | null = null
  /** 最近一次刷新账号凭证或拉取账号信息失败的原因，用于界面透出并避免静默失联。 */
  private refreshProblem: AccountRefreshProblem | null = null
  /** Serializes writes and removals of `account.json` so profile updates never clobber a rotation. */
  private persisting: Promise<void> = Promise.resolve()
  private signingIn: PendingSignIn | null = null
  private startingSignIn: { cancelled: boolean } | null = null
  private signedOut: { reason: SignedOutReason | null; failure: SignInFailure | null } = {
    reason: null,
    failure: null,
  }
  /** 已成功加载的账号头像缓存（绝不保存空图占位，失败状态仅由 avatarFailed 记录）。 */
  private avatar: { url: string; picture: string } | null = null
  /** 当前正在拉取的账号头像元数据，用于并发去重与过期回调丢弃。 */
  private avatarLoading: { url: string; generation: number; attempt: number } | null = null
  /** 上次头像拉取失败的 URL 与时间戳，用于控制短 TTL 自动重试退避。 */
  private avatarFailed: { url: string; at: number } | null = null
  /** 每次头像拉取递增的序号，避免旧请求晚到覆盖新请求状态。 */
  private avatarAttempt = 0
  /** 上一次账号信息检查是否因网络/服务异常失败，用于恢复连通时自动清理头像失败缓存并重试。 */
  private lastCheckFailed = false
  /** From the last read of the account; not written down, since it changes on the service. */
  private limits: { plan: AccountPlan | null; usage: AccountUsage | null; points: number | null } =
    { plan: null, usage: null, points: null }
  /** Entitled cloud relay pools learned from `/api/v1/me` or `/api/v1/relay/token`. */
  private relayGroupsCache: RelayGroup[] | null = null
  /** Changes whenever the stored sign-in is replaced or forgotten, so late answers are dropped. */
  private generation = 0
  /** Sign-ins ended here; a request sent before the last one gets no token of a later sign-in. */
  private endedSignIns = 0
  private stopped = false
  /** Last client metadata confirmed by PATCH for the active sign-in generation. */
  private syncedClientMetadata: ClientMetadataTarget | null = null
  /** Last current client metadata observed from `GET /api/v1/me/clients`. */
  private reportedClientState: ReportedClientState | null = null
  private desiredClientMetadata: ClientMetadataTarget | null = null
  private inFlightClientMetadata: ClientMetadataTarget | null = null
  private syncingClientMetadata: Promise<void> | null = null
  private clientMetadataSyncUnsupportedGeneration: number | null = null
  private clientMetadataSyncVersion = 0
  private readonly now: () => number
  private readonly client: string

  private constructor(
    private readonly options: AccountOptions,
    private stored: StoredAccount | null,
  ) {
    this.now = options.now ?? Date.now
    this.client = options.client ?? DESKTOP_CLIENT
    this.lastPersistedToken = stored?.token ?? null
    if (!stored && options.initialSignedOutReason) {
      this.signedOut = { reason: options.initialSignedOutReason, failure: null }
    } else if (stored && options.initialSignedOutReason) {
      options.onSignedOutReasonChanged?.(null)
    }
  }

  /** Reads the stored sign-in. */
  static async read(file: string, log: Logger): Promise<StoredSignIn> {
    let unread = false
    const stored = await readAccount(file, (message) => log.warn(message)).catch(
      (error: unknown) => {
        log.error(`Could not read ${file}`, error)
        unread = error instanceof UnreadFileError
        return null
      },
    )
    return { stored, unread }
  }

  /**
   * Uses the stored sign-in, `signIn` when it is read already, without the network or decrypting
   * its token.
   */
  static async load({
    signIn,
    ...options
  }: AccountOptions & { signIn?: StoredSignIn }): Promise<Account> {
    const { stored, unread } = signIn ?? (await Account.read(options.file, options.log))
    const account = new Account(options, stored)
    if (unread) {
      noteUnread(options.file, async () => {
        if ((await readJsonFile(options.file)).kind === 'failed') return false
        await account.reload()
        return true
      })
    }
    return account
  }

  status(): AccountStatus {
    if (this.signingIn) return { state: 'signing-in' }
    const stored = this.stored
    if (!stored) {
      return {
        state: 'signed-out',
        ...this.signedOut,
        ...(this.signedOut.failure === 'device-limit'
          ? { devicesUrl: this.page('/account/devices/') }
          : {}),
      }
    }
    const avatar = this.avatar?.url === stored.profile.avatarUrl ? this.avatar.picture : null
    return {
      state: 'signed-in',
      account: {
        id: stored.profile.id,
        email: stored.profile.email,
        name: stored.profile.name,
        avatar,
      },
      subscription: stored.subscription,
      ...this.limits,
      manageUrl: this.page('/account/'),
      pointsUrl: this.page('/account/points/'),
      plainText: stored.plainText,
      ...(this.relayGroupsCache ? { relayGroups: [...this.relayGroupsCache] } : {}),
      ...(this.refreshProblem ? { refreshProblem: this.refreshProblem } : {}),
    }
  }

  /** Effective cloud relay groups for the signed-in account, or empty when signed out. */
  relayGroups(): RelayGroup[] {
    if (!this.stored || !this.options.cloud()) return []
    return this.relayGroupsCache ? [...this.relayGroupsCache] : ['community']
  }

  /**
   * Cloud relay groups actually learned from `/api/v1/me` or `/api/v1/relay/token`, or null
   * while signed out or before the account service has reported them.
   */
  knownRelayGroups(): RelayGroup[] | null {
    if (!this.stored || !this.options.cloud()) return null
    return this.relayGroupsCache ? [...this.relayGroupsCache] : null
  }

  /** The signed-in account's id and email, for what it publishes; null when signed out. */
  signedIn(): { id: string; email: string } | null {
    const profile = this.stored?.profile
    return profile ? { id: profile.id, email: profile.email } : null
  }

  /**
   * Runs `call` with an access token of the signed-in account, for another of the account's
   * services: when `refused` says the service did not take the token, it is refreshed and `call`
   * runs once more. Throws `NotSignedIn` when signed out or once the service ended the sign-in.
   */
  async withAccessToken<T>(
    call: (token: string) => Promise<T>,
    refused: (error: unknown) => boolean,
  ): Promise<T> {
    if (!this.stored || !this.options.cloud()) throw new NotSignedIn()
    const generation = this.generation
    const ended = this.endedSignIns
    const token = await this.serviceToken(null, generation, ended)
    try {
      return await call(token)
    } catch (error) {
      if (!refused(error)) throw error
    }
    const fresh = await this.serviceToken(token, generation, ended)
    try {
      return await call(fresh)
    } catch (error) {
      // Refused right after a refresh: reading the account tells whether the sign-in is gone.
      if (refused(error)) void this.check()
      throw error
    }
  }

  /** An access token for `withAccessToken`, signing out here when the service ended the sign-in. */
  private async serviceToken(
    refused: string | null,
    generation: number,
    ended: number,
  ): Promise<string> {
    if (ended !== this.endedSignIns) throw new NotSignedIn()
    try {
      const token = await this.accessToken(refused)
      if (ended !== this.endedSignIns) throw new NotSignedIn()
      return token
    } catch (error) {
      if (ended !== this.endedSignIns) throw new NotSignedIn()
      if (isTransientRefreshError(error)) throw error
      await this.failed(error, generation)
      throw this.stored ? error : new NotSignedIn()
    }
  }

  /** 代理配置更新或手动重连后清除刷新失败退避与头像失败缓存，立即重试拉取头像并校验账号状态。 */
  onProxyChanged(): void {
    this.refreshBackoffAbort?.abort()
    this.resetRefreshCooldown()
    this.avatarFailed = null
    this.lastCheckFailed = false
    this.options.resetAvatarRetry?.()
    if (this.stopped || !this.stored || this.signingIn || !this.options.cloud()) return
    this.loadAvatar(true)
    const inflight = this.refreshing ?? this.reloadPending
    if (!inflight) {
      void this.check()
      return
    }
    // Wait for any in-flight refresh or reload to settle before starting a fresh check so two
    // refresh exchanges never overlap on the same refresh token.
    const seq = ++this.proxyChangeSeq
    const generation = this.generation
    void inflight
      .catch(() => undefined)
      .then(() => {
        if (
          this.stopped ||
          !this.stored ||
          this.signingIn ||
          !this.options.cloud() ||
          generation !== this.generation ||
          seq !== this.proxyChangeSeq
        ) {
          return
        }
        this.resetRefreshCooldown()
        void this.check()
      })
  }

  /** Aborts scheduled retry backoff before sleep so stale retries do not fire after suspend. */
  onSuspend(): void {
    this.refreshBackoffAbort?.abort()
  }

  /**
   * Aborts retry backoff after wake or a forward wall-clock jump when the current retry round has
   * outlived the server grace window, without cancelling an in-flight HTTP request.
   */
  onResume(jumpMs?: number): void {
    if (this.refreshStartedAt === null || !this.refreshBackoffAbort) return
    const windowMs = this.options.refreshRetryWindowMs ?? REFRESH_RETRY_WINDOW_MS
    const elapsed = this.now() - this.refreshStartedAt
    if (elapsed < 0 || elapsed >= windowMs || (jumpMs !== undefined && jumpMs >= windowMs)) {
      this.refreshBackoffAbort.abort()
    }
  }

  /**
   * Reads the account again, refreshing the access token when needed, as Settings › Account does
   * when it shows. A sign-in the service ended signs out here and says why.
   */
  async check(): Promise<AccountStatus> {
    if (!this.stored || this.signingIn || !this.options.cloud()) return this.status()
    const generation = this.generation
    let forceAvatar = false
    try {
      const me = await this.withToken((token) => this.options.api.me(token))
      if (generation === this.generation) {
        const recovered = this.lastCheckFailed || this.refreshProblem !== null
        const avatarChanged = this.stored?.profile.avatarUrl !== me.account.avatarUrl
        this.lastCheckFailed = false
        forceAvatar = recovered || avatarChanged
        await this.update(me)
        if (this.options.deviceName) void this.syncClientName()
      }
    } catch (error) {
      if (generation === this.generation) {
        this.lastCheckFailed = true
      }
      await this.failed(error, generation)
    }
    this.loadAvatar(forceAvatar)
    return this.status()
  }

  /**
   * Opens the browser at the sign-in page and resolves once it opened; the browser hands back to
   * the loopback port later, and the status follows.
   */
  async signIn(): Promise<AccountStatus> {
    if (this.stopped) return this.status()
    if (this.stored) {
      this.options.log.debug('Ignored sign-in: already signed in')
      return this.status()
    }
    if (!this.options.cloud()) {
      this.options.log.info('Ignored sign-in: Kettu cloud services are off')
      return this.status()
    }
    if (this.startingSignIn) return this.status()
    if (this.signingIn) {
      const active = this.signingIn
      if (active.opening || active.exchanging || !active.url) return this.status()
      active.opening = true
      try {
        await this.options.openBrowser(active.url)
      } catch (error) {
        if (this.signingIn === active && !active.exchanging && !this.stopped) {
          if (!this.options.cloud()) {
            this.cancelSignIn()
            return this.status()
          }
          this.options.log.error('Could not open the browser to sign in', error)
          this.signingIn = null
          active.loopback.close()
          return this.fail('local')
        }
        return this.status()
      } finally {
        active.opening = false
      }
      if (this.signingIn === active && !active.exchanging && !this.options.cloud()) {
        this.cancelSignIn()
      }
      return this.status()
    }
    const pkce = newPkce()
    const state = newState()
    let loopback: Loopback
    const starting = { cancelled: false }
    this.startingSignIn = starting
    try {
      const bindLoopback = this.options.listenLoopback ?? listenLoopback
      loopback = await bindLoopback({
        state,
        timeoutMs: this.options.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
      })
    } catch (error) {
      if (this.startingSignIn === starting) this.startingSignIn = null
      if (!starting.cancelled && !this.stopped && !this.stored && this.options.cloud()) {
        this.options.log.error('Could not listen for the sign-in to come back', error)
        return this.fail('local')
      }
      return this.status()
    }
    if (this.startingSignIn === starting) this.startingSignIn = null
    if (
      starting.cancelled ||
      this.signingIn !== null ||
      this.stopped ||
      this.stored ||
      !this.options.cloud()
    ) {
      loopback.close()
      return this.status()
    }
    const active: PendingSignIn = { loopback, url: null, opening: true, exchanging: false }
    this.signingIn = active
    this.signedOut = { reason: null, failure: null }
    this.emit()
    let info: ClientInfo
    try {
      info = await this.options.clientInfo()
    } catch (error) {
      active.opening = false
      if (this.signingIn === active && !this.stopped) {
        if (!this.options.cloud()) {
          this.cancelSignIn()
          return this.status()
        }
        this.options.log.error('Could not gather client info to sign in', error)
        this.signingIn = null
        loopback.close()
        return this.fail('local')
      }
      loopback.close()
      return this.status()
    }
    if (this.signingIn !== active || this.stopped || !this.options.cloud()) {
      active.opening = false
      if (this.signingIn === active) this.cancelSignIn()
      else loopback.close()
      return this.status()
    }
    const url = new URL(this.page('/signin/app/'))
    url.search = new URLSearchParams({
      client_id: DESKTOP_CLIENT,
      redirect_uri: loopback.redirectUri,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state,
      client_info: JSON.stringify(info),
    }).toString()
    active.url = url.href
    try {
      await this.options.openBrowser(url.href)
    } catch (error) {
      if (this.signingIn === active && !this.stopped) {
        if (!this.options.cloud()) {
          this.cancelSignIn()
          return this.status()
        }
        this.options.log.error('Could not open the browser to sign in', error)
        this.signingIn = null
        loopback.close()
        return this.fail('local')
      }
      loopback.close()
      return this.status()
    } finally {
      active.opening = false
    }
    if (this.signingIn !== active || this.stopped) {
      loopback.close()
      return this.status()
    }
    if (!this.options.cloud()) {
      this.cancelSignIn()
      return this.status()
    }
    void loopback.result.then((result) => this.cameBack(active, result, pkce.verifier))
    return this.status()
  }

  cancelSignIn(): void {
    if (this.startingSignIn) {
      this.startingSignIn.cancelled = true
      this.startingSignIn = null
    }
    const active = this.signingIn
    if (!active) return
    this.signingIn = null
    active.loopback.close()
    this.emit()
  }

  /**
   * Forgets the sign-in here at once, then ends it at the service, even when that is away or slow;
   * with Kettu's services off, here alone. Whatever a request of the sign-in still brings back,
   * such as a refusal because of the revocation, finds it gone and changes nothing.
   */
  async signOut(): Promise<AccountStatus> {
    if (this.signingIn || this.startingSignIn) {
      this.cancelSignIn()
      return this.status()
    }
    // Signed out so far, but a reload may be about to bring in a sign-in.
    if (!this.stored) await this.reloadPending?.catch(() => undefined)
    const stored = this.stored
    if (!stored) return this.status()
    const unsaved =
      this.pendingPersist?.generation === this.generation ? this.pendingPersist.refreshToken : null
    const refreshing = this.refreshing
    const forgotten = this.forget(null)
    if (this.options.cloud()) {
      try {
        await this.options.api.revoke(
          this.client,
          unsaved ?? (await openToken(stored, this.options.cipher)),
        )
      } catch (error) {
        this.options.log.warn(
          `Signed out here, but could not sign out at the account service: ${(error as Error).message}`,
        )
      }
    }
    // A refresh still out revokes the token it brings back, which needs the services on: callers
    // that turn them off next wait for this.
    await refreshing?.catch(() => undefined)
    await forgotten
    return this.status()
  }

  /**
   * An access token to send to Kettu's services and when to stop using it, refreshed when needed
   * (or when `refused` matches the cached access token); null while signed out, or when none can
   * be had now, as without the network. A sign-in the service ended signs out here, which
   * `changed` reports.
   */
  async currentToken(
    refused?: string | null,
  ): Promise<{ token: string; expiresAt: number } | null> {
    if (!this.stored || this.signingIn || !this.options.cloud()) return null
    const generation = this.generation
    try {
      const token = await this.accessToken(refused ?? null)
      const access = this.access
      return access?.token === token ? { token, expiresAt: access.expiresAt } : null
    } catch (error) {
      await this.failed(error, generation)
      return null
    }
  }

  /**
   * A relay token of the signed-in account, which only the relays take, for about an hour.
   * Rejects when none can be had now; throws `NotSignedIn` when signed out.
   */
  async relayToken(): Promise<{ token: string; expiresAt: number; relayGroups?: RelayGroup[] }> {
    const generation = this.generation
    const result = await this.withAccessToken(
      (token) => this.options.api.relayToken(token),
      (error) => error instanceof AccountServiceError && error.code === 'invalid_token',
    )
    if (generation === this.generation && this.stored) {
      const nextGroups =
        parseAccountRelayGroups(result.relayGroups) ?? relayTokenGroups(result.token)
      if (nextGroups && this.setRelayGroups(nextGroups)) {
        this.emit()
      }
    }
    return result
  }

  /** The clients signed in to the account; throws `NotSignedIn` when signed out. */
  async clients(): Promise<AccountClient[]> {
    const generation = this.generation
    const accountId = this.stored?.profile.id ?? null
    const syncVersion = this.clientMetadataSyncVersion
    const list = await this.withAccessToken(
      (token) => this.options.api.clients(token),
      (error) => error instanceof AccountServiceError && error.code === 'invalid_token',
    )
    if (
      accountId &&
      generation === this.generation &&
      syncVersion === this.clientMetadataSyncVersion &&
      this.stored?.profile.id === accountId
    ) {
      const current = list.find((client) => client.current)
      const reportedName = current ? normalizeClientName(current.name) : null
      if (current && reportedName) {
        this.reportedClientState = {
          generation,
          accountId,
          name: reportedName,
          version: normalizeClientField(current.version),
          os: normalizeClientField(current.os),
        }
      }
    }
    return list
  }

  /**
   * Syncs this computer's effective display name, app version, OS, arch, and installation deviceId
   * to the account service (`PATCH /api/v1/me/clients/current`), deduplicating identical metadata
   * snapshots and degrading quietly when the service is older or unreachable.
   */
  async syncClientName(name?: string): Promise<void> {
    if (this.stopped || !this.stored || this.signingIn || !this.options.cloud()) return
    const generation = this.generation
    const accountId = this.stored.profile.id
    if (this.clientMetadataSyncUnsupportedGeneration === generation) return
    const target = await this.resolveClientMetadata(generation, accountId, name)
    if (!target) return
    if (
      this.stopped ||
      !this.stored ||
      this.signingIn ||
      !this.options.cloud() ||
      this.generation !== generation ||
      this.stored.profile.id !== accountId ||
      this.clientMetadataSyncUnsupportedGeneration === generation
    ) {
      return
    }
    if (this.isClientMetadataSynced(target)) return
    if (
      this.syncingClientMetadata &&
      this.desiredClientMetadata === null &&
      this.sameClientMetadata(this.inFlightClientMetadata, target)
    ) {
      await this.syncingClientMetadata
      return
    }
    this.desiredClientMetadata = target
    if (this.syncingClientMetadata) {
      await this.syncingClientMetadata
      return
    }
    const run = this.drainClientMetadataSync()
    this.syncingClientMetadata = run
    try {
      await run
    } finally {
      if (this.syncingClientMetadata === run) this.syncingClientMetadata = null
    }
  }

  /** 以当前已登录账号为未登录的 daemon 代签发独立凭证；未登录时抛出 `NotSignedIn`。 */
  delegateDaemon(info: ClientInfo, mode: DaemonDelegationMode = 'new'): Promise<DelegatedDaemon> {
    return this.withAccessToken(
      (token) => this.options.api.delegateDaemon(token, info, mode),
      (error) => error instanceof AccountServiceError && error.code === 'invalid_token',
    )
  }

  /** 撤销已代签发但未成功挂载的 daemon 凭证，立即归还设备额度。 */
  async revokeDaemon(refreshToken: string): Promise<void> {
    if (!this.options.cloud()) return
    await this.options.api.revoke(DAEMON_CLIENT, refreshToken)
  }

  /** Reads the stored sign-in again, as after `kettu login` or `kettu logout` wrote it. */
  async reload(): Promise<void> {
    if (this.signingIn) return
    if (this.reloadPending) return this.reloadPending
    const run = (async () => {
      this.refreshBackoffAbort?.abort()
      // Drain any active refresh or pending-persist flush before entering the disk-read phase;
      // setting `this.reloading` only after `this.refreshing` is null keeps lock ordering acyclic
      // with `accessToken()`.
      while (this.refreshing || this.flushingPendingPersist) {
        await (this.refreshing ?? this.flushingPendingPersist)?.catch(() => undefined)
      }
      const apply = (async () => {
        // A sign-out may still be removing the file, or happen while it is read.
        await this.persisting
        const generation = this.generation
        const stored = await readAccount(this.options.file, (message) =>
          this.options.log.warn(message),
        ).catch((error: unknown) => (error instanceof UnreadFileError ? 'unread' : null))
        // A file that could not be read does not say the sign-in is gone.
        if (stored === 'unread' || generation !== this.generation) return
        const same =
          stored?.profile.id === this.stored?.profile.id && stored?.token === this.stored?.token
        if (same && (!this.hasPendingPersist() || this.pendingPersist?.sealed)) {
          this.lastPersistedToken = stored?.token ?? null
          this.clearPendingPersist()
          return
        }
        // Disk still holds the pre-rotation token from before a failed write: retain the rotated
        // in-memory credentials and retry flushing them instead of reverting to the consumed token.
        if (
          this.hasPendingPersist() &&
          stored !== null &&
          this.stored !== null &&
          stored.profile.id === this.stored.profile.id &&
          stored.token === this.lastPersistedToken
        ) {
          await this.flushPendingPersist({ retries: false })
          return
        }
        this.generation++
        this.stored = stored
        this.lastPersistedToken = stored?.token ?? null
        this.clearPendingPersist()
        this.access = null
        if (!stored || this.avatar?.url !== stored.profile.avatarUrl) this.avatar = null
        this.avatarLoading = null
        this.avatarFailed = null
        this.lastCheckFailed = false
        this.refreshProblem = null
        this.relayGroupsCache = null
        if (stored) {
          this.signedOut = { reason: null, failure: null }
          this.options.onSignedOutReasonChanged?.(null)
        }
        this.resetRefreshCooldown()
        this.resetClientNameSync()
        this.emit()
        if (stored) {
          this.loadAvatar(true)
          if (this.options.deviceName) void this.syncClientName()
        }
      })().finally(() => {
        this.reloading = null
      })
      this.reloading = apply
      await apply
    })().finally(() => {
      this.reloadPending = null
    })
    this.reloadPending = run
    return run
  }

  /**
   * 立即重试拉取当前已登录账号的头像（如代理设置变更后调用）。
   * 若头像已加载成功则直接跳过；若上次失败或旧请求仍在挂起，则绕过冷却重新拉取。
   */
  retryAvatar(): void {
    this.loadAvatar(true)
  }

  stop(): void {
    this.stopped = true
    this.refreshBackoffAbort?.abort()
    this.clearPendingPersistTimer()
    this.resetClientNameSync()
    this.cancelSignIn()
  }

  /**
   * Aborts any scheduled retry backoff and waits for an in-flight refresh exchange and pending
   * `account.json` write to finish so shutdown or update restarts do not strand a rotated refresh
   * token in memory. When `timeoutMs` is omitted, an idle or local-only drain uses
   * `DEFAULT_FLUSH_TIMEOUT_MS`, while an active refresh exchange extends the bound to cover the
   * remaining refresh request timeout plus `DEFAULT_FLUSH_TIMEOUT_MS` for persistence.
   */
  async flush(timeoutMs?: number): Promise<void> {
    this.refreshBackoffAbort?.abort()
    this.clearPendingPersistTimer()
    const effectiveTimeoutMs = timeoutMs ?? this.defaultFlushTimeoutMs()
    const flushAbort = new AbortController()
    const drain = async (): Promise<void> => {
      await this.reloadPending?.catch(() => undefined)
      await this.refreshing?.catch(() => undefined)
      await this.flushingPendingPersist?.catch(() => undefined)
      await this.persisting.catch(() => undefined)
      if (this.hasPendingPersist()) {
        await this.flushPendingPersist({ retries: true, signal: flushAbort.signal })
      }
      await this.persisting.catch(() => undefined)
    }
    if (effectiveTimeoutMs <= 0) {
      await drain()
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        drain(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            flushAbort.abort()
            resolve()
          }, effectiveTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      flushAbort.abort()
      if (timer !== null) clearTimeout(timer)
    }
  }

  private defaultFlushTimeoutMs(): number {
    const configured = this.options.api.refreshTimeoutMs
    const refreshTimeoutMs =
      typeof configured === 'number' && Number.isFinite(configured)
        ? Math.max(0, configured)
        : REFRESH_TIMEOUT_MS
    if (this.refreshPhase === 'request' && this.refreshAttemptStartedAt !== null) {
      const elapsed = Math.max(0, this.now() - this.refreshAttemptStartedAt)
      return Math.max(0, refreshTimeoutMs - elapsed) + DEFAULT_FLUSH_TIMEOUT_MS
    }
    if (this.refreshPhase === 'starting' && !this.stopped) {
      return refreshTimeoutMs + DEFAULT_FLUSH_TIMEOUT_MS
    }
    return DEFAULT_FLUSH_TIMEOUT_MS
  }

  private async cameBack(
    pending: PendingSignIn,
    result: Awaited<Loopback['result']>,
    verifier: string,
  ): Promise<void> {
    const { loopback } = pending
    let answered = false
    const answer = (reply: Parameters<Loopback['answer']>[0]): void => {
      answered = true
      loopback.answer(reply)
    }
    const isCurrent = (): boolean => this.signingIn === pending && !this.stopped
    try {
      if (!isCurrent()) return
      // Kettu's services were turned off while the browser had the sign-in page.
      if (!this.options.cloud()) {
        this.cancelSignIn()
        return
      }
      switch (result.kind) {
        case 'closed':
          this.signingIn = null
          this.emit()
          return
        case 'timeout':
          this.signingIn = null
          this.fail('timeout')
          return
        case 'denied':
          this.signingIn = null
          answer({ location: this.page('/signin/app/?cancelled=1') })
          this.emit()
          this.options.bringToFront()
          return
        case 'error':
          // The website hands this back when the user leaves its full-devices step.
          if (result.error === DEVICE_LIMIT) {
            this.signingIn = null
            answer({ location: this.page('/signin/app/?cancelled=1') })
            this.fail('device-limit')
            this.options.bringToFront()
            return
          }
          this.options.log.warn(`The sign-in came back with ${result.error}`)
          this.signingIn = null
          answer({ status: 400, text: this.options.failureText() })
          this.fail('service')
          this.options.bringToFront()
          return
        case 'code':
          pending.exchanging = true
          break
      }
      const { api } = this.options
      let tokens: TokenSet | null = null
      let committedGeneration: number | null = null
      try {
        tokens = await api.exchangeCode({
          code: result.code,
          redirectUri: loopback.redirectUri,
          verifier,
        })
        if (!isCurrent() || !this.options.cloud()) throw new SignedOut()
        const me = await api.me(tokens.accessToken)
        // Cancelled while the code was exchanged: the new sign-in is ended at once.
        if (!isCurrent() || !this.options.cloud()) throw new SignedOut()
        committedGeneration = await this.keep(tokens, me, () => isCurrent() && this.options.cloud())
      } catch (error) {
        if (tokens && this.options.cloud()) {
          void api.revoke(DESKTOP_CLIENT, tokens.refreshToken).catch(() => undefined)
        }
        if (!isCurrent()) return
        if (!this.options.cloud() || error instanceof SignedOut) {
          this.cancelSignIn()
          return
        }
        this.options.log.error('Could not finish signing in', error)
        this.signingIn = null
        answer({ status: 502, text: this.options.failureText() })
        this.fail(signInFailure(error))
        this.options.bringToFront()
        return
      }
      answer({ location: this.page('/signin/app/?done=1') })
      if (this.generation !== committedGeneration || this.stopped) return
      this.loadAvatar(true)
      this.emit()
      if (this.options.deviceName) void this.syncClientName()
      this.options.bringToFront()
    } finally {
      if (!answered) loopback.close()
    }
  }

  /** A page of the website, in the app's language. */
  private page(path: string): string {
    const prefix = this.options.locale() === 'zh-CN' ? '/zh-CN' : ''
    return `${this.options.api.base}${prefix}${path}`
  }

  private async keep(tokens: TokenSet, me: Me, isActive: () => boolean): Promise<number> {
    const stored: StoredAccount = {
      profile: me.account,
      subscription: me.subscription,
      ...(await sealToken(tokens.refreshToken, this.options.cipher)),
    }
    if (!isActive()) throw new SignedOut()
    const generation = await this.enqueuePersist(async () => {
      if (!isActive()) return null
      await this.writeStoredAccount(stored)
      if (!isActive()) {
        if (!this.stored) {
          await removeAccount(this.options.file).catch((error: unknown) =>
            this.options.log.error(`Could not remove ${this.options.file}`, error),
          )
        }
        return null
      }
      this.generation++
      this.stored = stored
      this.lastPersistedToken = stored.token
      this.clearPendingPersist()
      this.limits = { plan: me.plan, usage: me.usage, points: me.points }
      this.relayGroupsCache = parseAccountRelayGroups(me.relayGroups) ?? null
      this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
      if (this.avatar?.url !== stored.profile.avatarUrl) this.avatar = null
      this.avatarLoading = null
      this.avatarFailed = null
      this.lastCheckFailed = false
      this.refreshProblem = null
      this.signedOut = { reason: null, failure: null }
      this.options.onSignedOutReasonChanged?.(null)
      this.resetRefreshCooldown()
      this.resetClientNameSync()
      this.signingIn = null
      return this.generation
    })
    if (generation === null) throw new SignedOut()
    return generation
  }

  /** The account as the service has it now, kept when it changed. */
  private async update(me: Me): Promise<void> {
    const stored = this.stored
    if (!stored) return
    const generation = this.generation
    const { profile, subscription } = stored
    const limits = { plan: me.plan, usage: me.usage, points: me.points }
    const limitsChanged = JSON.stringify(limits) !== JSON.stringify(this.limits)
    const nextGroups = parseAccountRelayGroups(me.relayGroups)
    const groupsChanged = nextGroups !== undefined && this.setRelayGroups(nextGroups)
    const problemCleared = this.refreshProblem !== null
    this.limits = limits
    this.refreshProblem = null
    if (
      profile.id === me.account.id &&
      profile.email === me.account.email &&
      profile.name === me.account.name &&
      profile.avatarUrl === me.account.avatarUrl &&
      subscription === me.subscription
    ) {
      if (limitsChanged || groupsChanged || problemCleared) this.emit()
      if (this.hasPendingPersist()) {
        await this.flushPendingPersist({ retries: false })
      }
      return
    }
    if (profile.avatarUrl !== me.account.avatarUrl) {
      this.avatar = null
      this.avatarLoading = null
      this.avatarFailed = null
    }
    this.stored = { ...stored, profile: me.account, subscription: me.subscription }
    this.emit()
    let needsRetry = false
    await withAccountRefreshLock(
      this.options.file,
      () =>
        this.enqueuePersist(async () => {
          if (generation !== this.generation || !this.stored) return
          const pending =
            this.pendingPersist && this.pendingPersist.generation === generation
              ? this.pendingPersist
              : null
          const disk = await this.inspectDiskBeforeWrite(generation, null, this.stored.token)
          if (generation !== this.generation || !this.stored) return
          if (disk.kind === 'stale') {
            if (pending && this.pendingPersist === pending) this.clearPendingPersist()
            return
          }
          // Re-read `this.stored` inside the write queue so a concurrent refresh rotation is
          // preserved, and adopt a newer token written by another process instead of clobbering it.
          let base = this.stored
          let adoptedExternal = false
          if (disk.kind === 'external') {
            adoptedExternal = true
            base = disk.account
            this.lastPersistedToken = disk.account.token
            this.clearPendingPersist()
          } else if (pending && !pending.sealed) {
            try {
              const sealed = await sealToken(pending.refreshToken, this.options.cipher)
              if (generation !== this.generation || !this.stored) return
              base = { ...this.stored, ...sealed }
              pending.sealed = true
            } catch (error) {
              this.options.log.error(
                `Could not encrypt rotated refresh token for ${this.options.file}`,
                error,
              )
              this.stored = { ...this.stored, profile: me.account, subscription: me.subscription }
              needsRetry = true
              return
            }
          }
          const next: StoredAccount = {
            ...base,
            profile: me.account,
            subscription: me.subscription,
          }
          this.stored = next
          let persisted = true
          await this.writeStoredAccount(next).catch((error: unknown) => {
            persisted = false
            this.options.log.error(`Could not write ${this.options.file}`, error)
          })
          if (persisted && generation === this.generation && this.stored) {
            this.lastPersistedToken = next.token
            if (!adoptedExternal && pending && this.pendingPersist === pending) {
              this.clearPendingPersist()
            }
          } else if (!persisted && this.hasPendingPersist()) {
            needsRetry = true
          }
        }),
      this.refreshLockOptions(),
    ).catch((error: unknown) => {
      this.options.log.error(`Could not write ${this.options.file}`, error)
      if (this.hasPendingPersist()) needsRetry = true
    })
    if (needsRetry) this.schedulePendingPersistRetry()
  }

  /** Submits a problem report with this sign-in: its id, or why not. */
  async submitReport(
    upload: ReportUpload,
  ): Promise<{ ok: true; id: string } | { ok: false; reason: ReportSubmitFailure }> {
    if (!this.stored || !this.options.cloud()) return { ok: false, reason: 'signed_out' }
    const generation = this.generation
    const submit = (token: string): Promise<string> => this.options.api.submitReport(token, upload)
    try {
      const token = await this.accessToken(null)
      try {
        return { ok: true, id: await submit(token) }
      } catch (error) {
        // Reports name a token the service does not take `unauthorized`; a fresh one may do.
        if (!(error instanceof AccountServiceError) || error.code !== 'unauthorized') throw error
        return { ok: true, id: await submit(await this.accessToken(token)) }
      }
    } catch (error) {
      if (error instanceof SignedOut) return { ok: false, reason: 'signed_out' }
      if (error instanceof TokenUnreadable || isRevokedRefreshError(error)) {
        await this.failed(error, generation)
      } else {
        this.options.log.warn(`Could not submit a problem report: ${(error as Error).message}`)
      }
      return { ok: false, reason: submitFailure(error) }
    }
  }

  /** Reads beta verification status for `version` with the signed-in account. */
  betaStatus(version: string): Promise<BetaVerificationStatus> {
    return this.withAccessToken(
      (token) => this.options.api.betaStatus(token, version),
      isBetaAuthRefused,
    )
  }

  /** Submits or updates the signed-in account's beta verification verdict. */
  betaVote(input: BetaVoteInput): Promise<BetaVerificationStatus> {
    return this.withAccessToken(
      (token) => this.options.api.betaVote(token, input),
      isBetaAuthRefused,
    )
  }

  /** Runs `call` with an access token, refreshing it once more if the service refused it. */
  private async withToken<T>(call: (token: string) => Promise<T>): Promise<T> {
    const token = await this.accessToken(null)
    try {
      return await call(token)
    } catch (error) {
      if (!(error instanceof AccountServiceError) || error.code !== 'invalid_token') throw error
      return call(await this.accessToken(token))
    }
  }

  /** The access token, refreshed when it expired or is the one the service just refused. */
  private accessToken(refused: string | null): Promise<string> {
    // Not even a token held from before: it is sent only to Kettu's services.
    if (!this.options.cloud()) return Promise.reject(new SignedOut())
    // One refresh at a time: each use of the refresh token replaces it, and a second use of the
    // old one makes the service sign this client out. Join an active refresh before inspecting
    // `this.access` so concurrent callers never receive a token that is already being replaced.
    if (this.refreshing) return this.refreshing
    if (!this.reloading) {
      const access = this.access
      if (access && access.token !== refused && access.expiresAt > this.now()) {
        if (this.hasPendingPersist()) {
          return this.flushPendingPersist({ retries: false }).then(() => {
            if (!this.options.cloud() || !this.stored || this.access?.token !== access.token) {
              throw new SignedOut()
            }
            return access.token
          })
        }
        return Promise.resolve(access.token)
      }
      if (this.refreshCooldownUntil > this.now()) {
        return Promise.reject(
          this.lastTransientError ??
            new AccountNetworkError('Could not reach the account service; retrying shortly'),
        )
      }
    }
    if (this.stopped) return Promise.reject(new AccountStopped())
    this.refreshPhase = 'starting'
    const run = (async () => {
      if (this.reloading) {
        await this.reloading.catch(() => undefined)
        if (!this.options.cloud()) throw new SignedOut()
        const reloadedAccess = this.access
        if (
          reloadedAccess &&
          reloadedAccess.token !== refused &&
          reloadedAccess.expiresAt > this.now()
        ) {
          if (this.hasPendingPersist()) {
            this.refreshPhase = 'persisting'
            await this.flushPendingPersist({ retries: false })
            if (
              !this.options.cloud() ||
              !this.stored ||
              this.access?.token !== reloadedAccess.token
            ) {
              throw new SignedOut()
            }
          }
          return reloadedAccess.token
        }
        if (this.refreshCooldownUntil > this.now()) {
          throw (
            this.lastTransientError ??
            new AccountNetworkError('Could not reach the account service; retrying shortly')
          )
        }
      }
      return await this.refresh(refused)
    })().finally(() => {
      if (this.refreshing === run) this.resetRefreshing()
    })
    this.refreshing = run
    return run
  }

  private resetRefreshing(): void {
    this.refreshing = null
    this.refreshPhase = 'idle'
    this.refreshAttemptStartedAt = null
  }

  /**
   * Re-reads `account.json` before a refresh attempt or retry so a refresh token rotated or
   * removed by another local process is observed before spending a stale token.
   */
  private async loadLatestRefreshToken(generation: number): Promise<string> {
    if (!this.options.cloud() || generation !== this.generation || !this.stored) {
      throw new SignedOut()
    }
    const peek = await peekAccount(this.options.file)
    if (!this.options.cloud() || generation !== this.generation || !this.stored) {
      throw new SignedOut()
    }
    if (peek.kind === 'missing') {
      if (this.lastPersistedToken !== null) throw new SignedOut()
    } else if (peek.kind === 'newer-version') {
      throw new SignedOut()
    } else if (peek.kind === 'ok') {
      const disk = peek.account
      if (disk.profile.id !== this.stored.profile.id) throw new SignedOut()
      if (disk.token !== this.lastPersistedToken && disk.token !== this.stored.token) {
        this.stored = disk
        this.lastPersistedToken = disk.token
        this.clearPendingPersist()
      } else if (
        this.pendingPersist &&
        this.pendingPersist.generation === generation &&
        this.pendingPersist.sealed &&
        disk.token === this.stored.token
      ) {
        this.lastPersistedToken = disk.token
        this.clearPendingPersist()
      }
    }
    if (this.pendingPersist && this.pendingPersist.generation === generation) {
      return this.pendingPersist.refreshToken
    }
    try {
      return await openToken(this.stored, this.options.cipher)
    } catch (error) {
      throw new TokenUnreadable((error as Error).message)
    }
  }

  private refreshLockOptions(signal?: AbortSignal): AccountRefreshLockOptions {
    const base = this.options.refreshLock
    const combinedSignal =
      base?.signal && signal ? AbortSignal.any([base.signal, signal]) : (signal ?? base?.signal)
    return {
      now: this.now,
      ...base,
      ...(combinedSignal ? { signal: combinedSignal } : {}),
    }
  }

  private async refresh(refused: string | null): Promise<string> {
    if (!this.stored) throw new SignedOut()
    if (this.stopped) throw new AccountStopped()
    const generation = this.generation
    let scheduleRetry = false
    const abort = new AbortController()
    this.refreshBackoffAbort = abort
    let accessToken: string
    try {
      accessToken = await withAccountRefreshLock(
        this.options.file,
        async () => {
          if (!this.options.cloud() || generation !== this.generation || !this.stored) {
            throw new SignedOut()
          }
          const cached = this.access
          if (cached && cached.token !== refused && cached.expiresAt > this.now()) {
            return cached.token
          }
          if (this.stopped) throw new AccountStopped()
          this.refreshStartedAt = this.now()
          let result: { kind: 'cached'; token: string } | { kind: 'rotated'; tokens: TokenSet }
          try {
            result = await retryRefresh(
              async () => {
                if (!this.options.cloud() || generation !== this.generation || !this.stored) {
                  throw new SignedOut()
                }
                const currentAccess = this.access
                if (
                  currentAccess &&
                  currentAccess.token !== refused &&
                  currentAccess.expiresAt > this.now()
                ) {
                  return { kind: 'cached' as const, token: currentAccess.token }
                }
                if (this.stopped) throw new AccountStopped()
                const token = await this.loadLatestRefreshToken(generation)
                if (this.stopped) throw new AccountStopped()
                let rotated = false
                this.refreshPhase = 'request'
                this.refreshAttemptStartedAt = this.now()
                try {
                  const tokens = await this.options.api.refresh(this.client, token)
                  rotated = true
                  return { kind: 'rotated' as const, tokens }
                } finally {
                  if (generation === this.generation) {
                    this.refreshAttemptStartedAt = null
                    this.refreshPhase = rotated ? 'persisting' : 'starting'
                  }
                }
              },
              {
                delaysMs: this.options.refreshRetryDelaysMs,
                windowMs: this.options.refreshRetryWindowMs,
                now: this.now,
                signal: abort.signal,
              },
            )
          } catch (error) {
            // An account signed in meanwhile may have joined this refresh; its error is not theirs.
            if (generation !== this.generation) throw new SignedOut()
            if (isTransientRefreshError(error) && this.stored) {
              this.recordTransientRefreshFailure(error)
            }
            throw error
          }
          if (result.kind === 'cached') return result.token
          const { tokens } = result
          if (generation !== this.generation || !this.stored) {
            if (this.options.cloud()) {
              void this.options.api.revoke(this.client, tokens.refreshToken).catch(() => undefined)
            }
            throw new SignedOut()
          }
          let sealed: Pick<StoredAccount, 'token' | 'encrypted' | 'plainText'> | null = null
          let sealError: unknown = null
          try {
            sealed = await sealToken(tokens.refreshToken, this.options.cipher)
          } catch (error) {
            sealError = error
          }
          const committed = await this.enqueuePersist(async () => {
            if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
            const disk = await this.inspectDiskBeforeWrite(
              generation,
              sealed?.token ?? null,
              this.stored.token,
            )
            if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
            if (disk.kind === 'stale') {
              this.clearPendingPersist()
              return { kind: 'stale' as const }
            }
            if (disk.kind === 'external') {
              this.stored = disk.account
              this.lastPersistedToken = disk.account.token
              this.clearPendingPersist()
              return { kind: 'external' as const }
            }
            if (!sealed) {
              this.options.log.error(
                `Could not encrypt rotated refresh token for ${this.options.file}; keeping rotated credentials in memory for retry`,
                sealError,
              )
              this.setPendingPersist(generation, this.stored.profile.id, tokens.refreshToken, false)
              return { kind: 'retained' as const }
            }
            const next: StoredAccount = { ...this.stored, ...sealed }
            if (disk.kind === 'already-persisted') {
              this.stored = next
              this.lastPersistedToken = next.token
              this.clearPendingPersist()
              return { kind: 'ok' as const }
            }
            // Persist the rotated refresh token atomically before exposing the new access token or
            // releasing the single-flight lock, so concurrent callers and restarts stay aligned with
            // disk. Once the server has rotated the token, a local write failure must never discard
            // the new pair or fall back to the already-consumed refresh token.
            try {
              await this.persistAccountWithRetry(next)
            } catch (error) {
              this.options.log.error(
                `Could not persist rotated refresh token to ${this.options.file}; keeping rotated credentials in memory for retry`,
                error,
              )
              if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
              this.stored = next
              this.setPendingPersist(generation, next.profile.id, tokens.refreshToken, true)
              return { kind: 'retained' as const }
            }
            if (generation !== this.generation || !this.stored) return { kind: 'stale' as const }
            this.stored = next
            this.lastPersistedToken = next.token
            this.clearPendingPersist()
            return { kind: 'ok' as const }
          })
          if (committed.kind === 'stale' || generation !== this.generation) {
            if (this.options.cloud()) {
              void this.options.api.revoke(this.client, tokens.refreshToken).catch(() => undefined)
            }
            throw new SignedOut()
          }
          this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
          this.resetRefreshCooldown()
          this.setRefreshProblem(null)
          if (committed.kind === 'retained') {
            scheduleRetry = true
          }
          return tokens.accessToken
        },
        this.refreshLockOptions(abort.signal),
      )
    } catch (error) {
      if (error instanceof AccountRefreshLockError && error.code === 'ELOCKABORTED') {
        if (generation !== this.generation || !this.stored || !this.options.cloud()) {
          throw new SignedOut()
        }
        if (this.stopped) throw new AccountStopped()
      }
      throw error
    } finally {
      if (this.refreshBackoffAbort === abort) {
        this.refreshBackoffAbort = null
        this.refreshStartedAt = null
      }
    }
    if (scheduleRetry) {
      this.schedulePendingPersistRetry()
    }
    return accessToken
  }

  private hasPendingPersist(): boolean {
    return (
      this.pendingPersist !== null &&
      this.stored !== null &&
      this.pendingPersist.generation === this.generation &&
      this.pendingPersist.accountId === this.stored.profile.id
    )
  }

  private clearPendingPersistTimer(): void {
    if (this.pendingPersistTimer !== null) {
      clearTimeout(this.pendingPersistTimer)
      this.pendingPersistTimer = null
    }
  }

  private clearPendingPersist(): void {
    this.pendingPersist = null
    this.clearPendingPersistTimer()
  }

  private setPendingPersist(
    generation: number,
    accountId: string,
    refreshToken: string,
    sealed: boolean,
  ): void {
    this.clearPendingPersistTimer()
    this.pendingPersist = {
      generation,
      accountId,
      refreshToken,
      sealed,
      retryAttempts: 0,
    }
  }

  private schedulePendingPersistRetry(): void {
    if (this.stopped || this.pendingPersistTimer !== null || !this.hasPendingPersist()) return
    const pending = this.pendingPersist!
    const delays = this.options.pendingPersistRetryDelaysMs ?? PENDING_PERSIST_RETRY_DELAYS_MS
    if (delays.length === 0) return
    const delay = delays[Math.min(pending.retryAttempts, delays.length - 1)]!
    // Avoid rescheduling a zero-delay timer indefinitely when tests pass zero backoff.
    if (delay <= 0 && pending.retryAttempts >= delays.length) return
    const generation = pending.generation
    const timer = setTimeout(
      () => {
        if (this.pendingPersistTimer === timer) this.pendingPersistTimer = null
        if (
          this.stopped ||
          !this.hasPendingPersist() ||
          this.pendingPersist?.generation !== generation
        ) {
          return
        }
        this.pendingPersist.retryAttempts++
        void this.flushPendingPersist({ retries: false })
      },
      Math.max(0, delay),
    )
    timer.unref?.()
    this.pendingPersistTimer = timer
  }

  private async inspectDiskBeforeWrite(
    generation: number,
    targetToken: string | null,
    currentStoredToken: string,
  ): Promise<DiskWriteCheck> {
    if (generation !== this.generation || !this.stored) return { kind: 'stale' }
    const peek = await peekAccount(this.options.file)
    if (generation !== this.generation || !this.stored) return { kind: 'stale' }
    if (peek.kind === 'missing') {
      return this.lastPersistedToken !== null ? { kind: 'stale' } : { kind: 'writable' }
    }
    if (peek.kind === 'newer-version') return { kind: 'stale' }
    if (peek.kind === 'unreadable') return { kind: 'writable' }
    const disk = peek.account
    if (disk.profile.id !== this.stored.profile.id) return { kind: 'stale' }
    if (targetToken !== null && disk.token === targetToken) return { kind: 'already-persisted' }
    if (disk.token !== this.lastPersistedToken && disk.token !== currentStoredToken) {
      return { kind: 'external', account: disk }
    }
    return { kind: 'writable' }
  }

  private flushPendingPersist(options: { retries: boolean; signal?: AbortSignal }): Promise<void> {
    if (!this.hasPendingPersist()) return Promise.resolve()
    if (this.flushingPendingPersist) {
      if (!options.retries) return this.flushingPendingPersist
      return this.flushingPendingPersist.then(() =>
        this.hasPendingPersist() ? this.flushPendingPersist(options) : undefined,
      )
    }
    let reschedule = false
    const run = this.runPendingPersistFlush(options.retries, options.signal)
      .then((stillPending) => {
        reschedule = stillPending
      })
      .finally(() => {
        if (this.flushingPendingPersist === run) this.flushingPendingPersist = null
        if (reschedule) this.schedulePendingPersistRetry()
      })
    this.flushingPendingPersist = run
    return run
  }

  private async runPendingPersistFlush(
    withRetries: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.hasPendingPersist()) return false
    try {
      return await withAccountRefreshLock(
        this.options.file,
        () =>
          this.enqueuePersist(async () => {
            if (!this.hasPendingPersist() || !this.stored) return false
            const pending = this.pendingPersist!
            const { generation } = pending
            const targetToken = pending.sealed ? this.stored.token : null
            const disk = await this.inspectDiskBeforeWrite(
              generation,
              targetToken,
              this.stored.token,
            )
            if (!this.hasPendingPersist() || !this.stored || this.pendingPersist !== pending) {
              return false
            }
            if (disk.kind === 'stale') {
              this.clearPendingPersist()
              return false
            }
            if (disk.kind === 'external') {
              this.stored = disk.account
              this.lastPersistedToken = disk.account.token
              this.clearPendingPersist()
              return false
            }
            if (disk.kind === 'already-persisted') {
              this.lastPersistedToken = this.stored.token
              this.clearPendingPersist()
              return false
            }
            if (!pending.sealed) {
              try {
                const sealed = await sealToken(pending.refreshToken, this.options.cipher)
                if (!this.hasPendingPersist() || !this.stored || this.pendingPersist !== pending) {
                  return false
                }
                this.stored = { ...this.stored, ...sealed }
                pending.sealed = true
              } catch (error) {
                this.options.log.error(
                  `Could not encrypt rotated refresh token for ${this.options.file}; keeping rotated credentials in memory for retry`,
                  error,
                )
                return this.pendingPersist === pending
              }
            }
            const next = this.stored
            try {
              if (withRetries) {
                await this.persistAccountWithRetry(next)
              } else {
                await this.writeStoredAccount(next)
              }
            } catch (error) {
              this.options.log.error(
                `Could not persist rotated refresh token to ${this.options.file}; keeping rotated credentials in memory for retry`,
                error,
              )
              return this.pendingPersist === pending
            }
            if (generation === this.generation && this.stored) {
              this.lastPersistedToken = next.token
              if (this.pendingPersist === pending) {
                this.clearPendingPersist()
              }
            }
            return false
          }),
        this.refreshLockOptions(signal),
      )
    } catch (error) {
      this.options.log.error(
        `Could not acquire refresh lock to persist rotated refresh token to ${this.options.file}; keeping rotated credentials in memory for retry`,
        error,
      )
      return this.hasPendingPersist()
    }
  }

  private writeStoredAccount(stored: StoredAccount): Promise<void> {
    return (this.options.writeAccount ?? writeAccount)(this.options.file, stored)
  }

  private async persistAccountWithRetry(stored: StoredAccount): Promise<void> {
    const delays = this.options.persistRetryDelaysMs ?? PERSIST_RETRY_DELAYS_MS
    for (let attempt = 0; ; attempt++) {
      try {
        await this.writeStoredAccount(stored)
        return
      } catch (error) {
        if (attempt >= delays.length) throw error
        const delay = delays[attempt]!
        if (delay > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay)
            timer.unref?.()
          })
        }
      }
    }
  }

  /** Acts on the error of a request sent in sign-in `generation`; a sign-in since is left alone. */
  private async failed(error: unknown, generation: number): Promise<void> {
    if (generation !== this.generation) return
    if (error instanceof SignedOut || error instanceof AccountStopped) return
    if (error instanceof TokenUnreadable) {
      // Keep the stored sign-in intact: OS keychain / DPAPI decryption can fail transiently after
      // wake, lock screen, or early startup, and will recover once unlocked.
      this.options.log.error(
        `The sign-in in ${this.options.file} could not be decrypted; keeping saved credentials for retry`,
        error,
      )
      if (this.stored) this.setRefreshProblem('keychain')
      return
    }
    if (isRevokedRefreshError(error)) {
      this.options.log.warn(
        `The account service ended the sign-in (code=${error.code}, status=${error.status}, reason=${error.reason ?? 'none'}): ${error.message}`,
      )
      await this.forget(revokedReason(error))
      return
    }
    if (isTransientRefreshError(error) && this.stored) {
      this.setRefreshProblem(classifyRefreshProblem(error, this.options.proxyWarning?.() ?? null))
    }
    this.options.log.warn(`Could not read the account: ${(error as Error).message}`)
  }

  private setRefreshProblem(next: AccountRefreshProblem | null): void {
    if (this.refreshProblem === next) return
    this.refreshProblem = next
    if (this.stored && !this.signingIn) this.emit()
  }

  private setRelayGroups(next: readonly RelayGroup[]): boolean {
    const normalized = parseAccountRelayGroups(next)
    if (!normalized) return false
    const prev = this.relayGroupsCache
    if (prev && prev.length === normalized.length && prev.every((g, i) => g === normalized[i])) {
      return false
    }
    this.relayGroupsCache = normalized
    return true
  }

  private async forget(reason: SignedOutReason | null): Promise<void> {
    this.refreshBackoffAbort?.abort()
    this.clearPendingPersist()
    this.refreshProblem = null
    this.resetRefreshCooldown()
    this.resetClientNameSync()
    if (!this.stored && this.signedOut.reason === reason && this.signedOut.failure === null) return
    this.generation++
    this.endedSignIns++
    this.stored = null
    // The next sign-in must not join a refresh of this one.
    this.resetRefreshing()
    this.lastPersistedToken = null
    this.access = null
    this.avatar = null
    this.avatarLoading = null
    this.avatarFailed = null
    this.lastCheckFailed = false
    this.limits = { plan: null, usage: null, points: null }
    this.relayGroupsCache = null
    this.signedOut = { reason, failure: null }
    this.options.onSignedOutReasonChanged?.(reason)
    this.emit()
    await this.enqueuePersist(() =>
      removeAccount(this.options.file).catch((error: unknown) =>
        this.options.log.error(`Could not remove ${this.options.file}`, error),
      ),
    )
  }

  private recordTransientRefreshFailure(error: unknown): void {
    this.setRefreshProblem(classifyRefreshProblem(error, this.options.proxyWarning?.() ?? null))
    const cooldowns = this.options.refreshCooldownMs ?? REFRESH_FAILURE_COOLDOWN_MS
    if (cooldowns.length === 0) return
    const cooldown = cooldowns[Math.min(this.refreshFailures, cooldowns.length - 1)]!
    this.refreshFailures++
    this.refreshCooldownUntil = this.now() + cooldown
    this.lastTransientError =
      error instanceof Error ? error : new AccountNetworkError(String(error))
  }

  private resetRefreshCooldown(): void {
    this.refreshFailures = 0
    this.refreshCooldownUntil = 0
    this.lastTransientError = null
  }

  private resetClientNameSync(): void {
    this.syncedClientMetadata = null
    this.reportedClientState = null
    this.desiredClientMetadata = null
    this.inFlightClientMetadata = null
    this.clientMetadataSyncUnsupportedGeneration = null
    this.clientMetadataSyncVersion++
  }

  private async resolveClientMetadata(
    generation: number,
    accountId: string,
    nameOverride?: string,
  ): Promise<ClientMetadataTarget | null> {
    let info: ClientInfo | null = null
    try {
      info = await this.options.clientInfo()
    } catch {
      // Ignore clientInfo lookup errors and fall back to deviceName.
    }
    const rawName = nameOverride ?? this.options.deviceName?.() ?? info?.name
    const name = rawName ? normalizeClientName(rawName) : null
    if (!name) return null
    return {
      generation,
      accountId,
      name,
      version: normalizeClientField(info?.version),
      os: normalizeClientField(info?.os),
      arch: normalizeClientField(info?.arch),
      deviceId: normalizeDeviceId(info?.device_id),
    }
  }

  private sameClientMetadata(a: ClientMetadataTarget | null, b: ClientMetadataTarget): boolean {
    return (
      a !== null &&
      a.generation === b.generation &&
      a.accountId === b.accountId &&
      a.name === b.name &&
      a.version === b.version &&
      a.os === b.os &&
      a.arch === b.arch &&
      a.deviceId === b.deviceId
    )
  }

  private isClientMetadataSynced(target: ClientMetadataTarget): boolean {
    if (this.sameClientMetadata(this.syncedClientMetadata, target)) return true
    const reported = this.reportedClientState
    if (!reported) return false
    // When an installation deviceId needs to be bound on the server, always send one PATCH per
    // sign-in generation because `GET /api/v1/me/clients` does not expose `deviceId`.
    if (target.deviceId !== null) return false
    if (reported.generation !== target.generation || reported.accountId !== target.accountId) {
      return false
    }
    if (reported.name !== target.name) return false
    if (reported.os !== null && target.os !== null && reported.os !== target.os) return false
    if (
      reported.version !== null &&
      target.version !== null &&
      reported.version !== target.version
    ) {
      return false
    }
    return true
  }

  private async drainClientMetadataSync(): Promise<void> {
    while (this.desiredClientMetadata) {
      const target = this.desiredClientMetadata
      this.desiredClientMetadata = null
      if (
        this.stopped ||
        !this.stored ||
        this.signingIn ||
        !this.options.cloud() ||
        this.generation !== target.generation ||
        this.stored.profile.id !== target.accountId ||
        this.clientMetadataSyncUnsupportedGeneration === target.generation
      ) {
        return
      }
      if (this.isClientMetadataSynced(target)) continue
      this.inFlightClientMetadata = target
      this.clientMetadataSyncVersion++
      try {
        await this.withAccessToken(
          (token) =>
            this.options.api.updateCurrentClient(token, {
              name: target.name,
              ...(target.version ? { version: target.version } : {}),
              ...(target.os ? { os: target.os } : {}),
              ...(target.arch ? { arch: target.arch } : {}),
              ...(target.deviceId ? { deviceId: target.deviceId } : {}),
            }),
          (error) => error instanceof AccountServiceError && error.code === 'invalid_token',
        )
        if (this.generation === target.generation && this.stored?.profile.id === target.accountId) {
          this.syncedClientMetadata = target
          this.reportedClientState = {
            generation: target.generation,
            accountId: target.accountId,
            name: target.name,
            version: target.version,
            os: target.os,
          }
        }
      } catch (error) {
        if (
          error instanceof NotSignedIn ||
          error instanceof SignedOut ||
          error instanceof AccountStopped
        ) {
          // Another sign-in may have asked for its own sync meanwhile.
          continue
        }
        if (
          error instanceof AccountServiceError &&
          (error.status === 404 || error.status === 405)
        ) {
          if (this.generation === target.generation) {
            this.clientMetadataSyncUnsupportedGeneration = target.generation
          }
          this.options.log.debug(
            `Account service does not support client metadata sync (${error.status})`,
          )
          return
        }
        this.options.log.warn(`Could not sync client metadata: ${(error as Error).message}`)
      } finally {
        if (this.inFlightClientMetadata === target) this.inFlightClientMetadata = null
      }
    }
  }

  private enqueuePersist<T>(work: () => Promise<T>): Promise<T> {
    const next = this.persisting.then(work, work)
    this.persisting = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private fail(failure: SignInFailure): AccountStatus {
    this.signedOut = { reason: null, failure }
    this.emit()
    return this.status()
  }

  private loadAvatar(force = false): void {
    if (this.stopped || !this.options.cloud()) return
    const url = this.stored?.profile.avatarUrl ?? null
    if (!url) {
      this.avatar = null
      this.avatarLoading = null
      this.avatarFailed = null
      return
    }
    // 同一 URL 已成功拿到图片时无需重复拉取。
    if (this.avatar?.url === url) return
    const hadFailure = this.avatarFailed?.url === url
    if (!force) {
      // 同一登录代际下该 URL 正在拉取中，避免并发重复发请求。
      if (this.avatarLoading?.url === url && this.avatarLoading.generation === this.generation) {
        return
      }
      // 刚失败过的同一 URL 在短 TTL 退避冷却期内不重复拉取，防止窗口频繁 focus 反复触发。
      if (hadFailure && this.now() - this.avatarFailed!.at < AVATAR_RETRY_COOLDOWN_MS) {
        return
      }
    }
    // 强制重试或冷却到期后重试时，同步清理底层头像失败/404 缓存，确保本次真正重新拉取。
    if (force || hadFailure) {
      this.options.resetAvatarRetry?.()
    }
    this.avatar = null
    this.avatarFailed = null
    const generation = this.generation
    const attempt = ++this.avatarAttempt
    this.avatarLoading = { url, generation, attempt }
    const finish = (picture: string | null): void => {
      if (this.avatarLoading?.attempt === attempt) {
        this.avatarLoading = null
      }
      if (
        this.stopped ||
        generation !== this.generation ||
        this.stored?.profile.avatarUrl !== url ||
        attempt !== this.avatarAttempt
      ) {
        return
      }
      if (picture) {
        this.avatar = { url, picture }
        this.avatarFailed = null
        this.emit()
      } else {
        // 拉取失败不写空图占位，仅记录短 TTL 退避时间，到期或刷新/重连时自动重试。
        this.avatar = null
        this.avatarFailed = { url, at: this.now() }
      }
    }
    void this.options.avatar(url).then(finish, () => finish(null))
  }

  private emit(): void {
    this.options.changed(this.status())
  }
}
