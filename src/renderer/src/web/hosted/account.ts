// The hosted web client's Kettu account. The browser signs in at the website's app sign-in page as
// the public client `kettu-web`, with PKCE (RFC 7636), and comes back to CALLBACK_PATH with a code.
// The access token stays in this tab's memory; the refresh token, which rotates on every use, is kept
// in IndexedDB, and a Web Lock lets one tab at a time use it, since the service signs out a client
// whose refresh token is used twice.

import type {
  AccountPlan,
  AccountProfile,
  AccountStatus,
  AccountUsage,
  SignedOutReason,
  SignInFailure,
} from '@shared/account'
import {
  AccountApi,
  AccountServiceError,
  clientInfo,
  DEVICE_LIMIT,
  isRevokedRefreshError,
  retryRefresh,
  signedOutReason,
  signInFailure,
  WEB_CLIENT,
  type Me,
  type TokenSet,
} from '@shared/account-api'
import { encodeRelayBytes, parseAccountRelayGroups, type RelayGroup } from '@shared/remote/relay'
import { HOSTED_STORE, run } from '../storage'
import { openIfLocked, sealIfLocked } from '../lock-session'

const RECORD = 'account'
const PENDING_KEY = 'kettu.signin'
const LOCK = 'kettu-account'
const CHANNEL = 'kettu-account'

/** Where the website sends the browser back with the sign-in's code. */
export const CALLBACK_PATH = '/signin/callback'

/** What this browser keeps of its sign-in. */
interface Stored {
  refreshToken: string
  profile: { id: string; email: string; name: string | null; avatarUrl: string | null }
  subscription: string
  plan: AccountPlan | null
  usage: AccountUsage | null
  /** Missing in a record kept before the service reported points. */
  points?: number | null
  /** Missing in a record kept before the service reported relay groups, or while unknown. */
  relayGroups?: RelayGroup[]
}

/** A sign-in under way: what the callback checks and where the page goes after it. */
interface Pending {
  verifier: string
  state: string
  back: string
}

export interface HostedAccountOptions {
  /** The website and its API. */
  accountUrl: string
  /** How the account page lists this browser. */
  client: { name: string; os: string; version: string }
  locale(): 'en' | 'zh-CN'
  /** What it takes from the browser; tests give their own. */
  env?: AccountEnv
  now?: () => number
  refreshRetryDelaysMs?: readonly number[]
  refreshRetryWindowMs?: number
}

/** What the account takes from the browser. */
export interface AccountEnv {
  api: Pick<AccountApi, 'exchangeCode' | 'refresh' | 'revoke' | 'me'>
  /** The sign-in as this browser keeps it. */
  record: { get(): Promise<unknown>; put(value: unknown): Promise<void>; remove(): Promise<void> }
  /** This tab's, for the sign-in under way. */
  session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  /** Runs `work` while no other tab of the page runs its own. */
  lock<T>(work: () => Promise<T>): Promise<T>
  page: Pick<Location, 'origin' | 'pathname' | 'href'> & { assign(url: string): void }
  /** Tells the other tabs the sign-in changed; `changed` hears theirs. */
  broadcast(): void
  changed(listener: () => void): void
}

function browserEnv(accountUrl: string): AccountEnv {
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
  return {
    api: new AccountApi(accountUrl, (url, init) => fetch(url, init)),
    record: {
      get: async () => {
        const raw = await run('readonly', (store) => store.get(RECORD), HOSTED_STORE)
        return openIfLocked(raw)
      },
      put: async (value) => {
        const stored = await sealIfLocked(value)
        await run('readwrite', (store) => store.put(stored, RECORD), HOSTED_STORE)
      },
      remove: async () => {
        await run('readwrite', (store) => store.delete(RECORD), HOSTED_STORE)
      },
    },
    session: sessionStorage,
    lock: (work) => (navigator.locks ? navigator.locks.request(LOCK, work) : work()),
    page: {
      origin: location.origin,
      pathname: location.pathname,
      href: location.href,
      assign: (url) => location.assign(url),
    },
    broadcast: () => channel?.postMessage('changed'),
    changed: (listener) => {
      if (channel) channel.onmessage = listener
    },
  }
}

function random(bytes: number): string {
  return encodeRelayBytes(crypto.getRandomValues(new Uint8Array(bytes)))
}

/** The S256 challenge of a code verifier (RFC 7636). */
export async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return encodeRelayBytes(new Uint8Array(digest))
}

function isStored(value: unknown): value is Stored {
  const record = value as Partial<Stored> | null
  return (
    typeof record?.refreshToken === 'string' &&
    typeof record.profile?.id === 'string' &&
    typeof record.profile.email === 'string'
  )
}

function readPending(session: AccountEnv['session']): Pending | null {
  try {
    const value = JSON.parse(session.getItem(PENDING_KEY) ?? 'null') as Partial<Pending>
    if (typeof value?.verifier !== 'string' || typeof value.state !== 'string') return null
    return { verifier: value.verifier, state: value.state, back: value.back ?? '/' }
  } catch {
    return null
  }
}

/** A path of this page to go back to, never another site. */
function samePage(back: string): string {
  return back.startsWith('/') && !back.startsWith('//') ? back : '/'
}

function sameRelayGroups(
  a: readonly RelayGroup[] | undefined,
  b: readonly RelayGroup[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((group, index) => group === b[index])
}

export class HostedAccount {
  private readonly env: AccountEnv
  private readonly api: AccountEnv['api']
  private readonly now: () => number
  private stored: Stored | null = null
  private access: { token: string; expiresAt: number } | null = null
  private refreshing: Promise<string | null> | null = null
  private refreshBackoffAbort: AbortController | null = null
  private pendingPersist: {
    accountId: string
    expectedStorageToken: string
    stored: Stored
  } | null = null
  private flushingPendingPersist: Promise<void> | null = null
  private signedOut: { reason: SignedOutReason | null; failure: SignInFailure | null } = {
    reason: null,
    failure: null,
  }
  private signingIn = false
  private readonly listeners = new Set<(status: AccountStatus) => void>()

  constructor(private readonly options: HostedAccountOptions) {
    this.env = options.env ?? browserEnv(options.accountUrl)
    this.api = this.env.api
    this.now = options.now ?? Date.now
  }

  /** Another tab signed out or in; it is told once, after `load`. */
  onOtherTab(listener: () => void): void {
    this.env.changed(listener)
  }

  get accountId(): string | null {
    return this.stored?.profile.id ?? null
  }

  /** Reads what is kept; on the callback's page, finishes the sign-in first. Where to go next. */
  async load(): Promise<string | null> {
    this.stored = await this.read()
    this.pendingPersist = null
    if (this.env.page.pathname !== CALLBACK_PATH) return null
    return this.finish(new URL(this.env.page.href))
  }

  status(): AccountStatus {
    if (this.signingIn) return { state: 'signing-in' }
    const stored = this.stored
    if (!stored) {
      const devicesUrl =
        this.signedOut.failure === 'device-limit' ? this.page('/account/devices/') : undefined
      return { state: 'signed-out', ...this.signedOut, ...(devicesUrl ? { devicesUrl } : {}) }
    }
    const profile: AccountProfile = {
      id: stored.profile.id,
      email: stored.profile.email,
      name: stored.profile.name,
      avatar: stored.profile.avatarUrl,
    }
    const relayGroups = parseAccountRelayGroups(stored.relayGroups)
    return {
      state: 'signed-in',
      account: profile,
      subscription: stored.subscription,
      plan: stored.plan,
      usage: stored.usage,
      points: stored.points ?? null,
      manageUrl: this.page('/account/'),
      pointsUrl: this.page('/account/points/'),
      plainText: false,
      ...(relayGroups ? { relayGroups: [...relayGroups] } : {}),
    }
  }

  onChanged(listener: (status: AccountStatus) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Goes to the website's sign-in page; the browser comes back to CALLBACK_PATH. */
  async signIn(back = '/'): Promise<AccountStatus> {
    const verifier = random(32)
    const state = random(24)
    const pending: Pending = { verifier, state, back: samePage(back) }
    this.env.session.setItem(PENDING_KEY, JSON.stringify(pending))
    const url = new URL(this.page('/signin/app/'))
    url.search = new URLSearchParams({
      client_id: WEB_CLIENT,
      redirect_uri: `${this.env.page.origin}${CALLBACK_PATH}`,
      code_challenge: await challengeOf(verifier),
      code_challenge_method: 'S256',
      state,
      client_info: JSON.stringify(
        clientInfo({ kind: 'web', arch: 'unknown', ...this.options.client }),
      ),
    }).toString()
    this.signingIn = true
    this.emit()
    this.env.page.assign(url.href)
    return this.status()
  }

  /** Reads the account again; a sign-in the service ended comes back signed out, saying why. */
  async check(): Promise<AccountStatus> {
    let refused: string | null = null
    for (let tries = 0; tries < 2; tries++) {
      const token = await this.ensureAccessToken(refused)
      if (!token || !this.stored) return this.status()
      try {
        const me = await this.api.me(token)
        if (this.stored) await this.updateProfile(me)
        return this.status()
      } catch (error) {
        // An access token the service no longer takes, as once the client was signed out from the
        // account page: a refresh then says why, or gets a new one.
        if (error instanceof AccountServiceError && error.status === 401 && tries === 0) {
          refused = token
          this.access = null
          continue
        }
        await this.failed(error)
        return this.status()
      }
    }
    return this.status()
  }

  /**
   * An access token for the relay, refreshed when needed; null while signed out, or when none can
   * be had now, as without the network. A sign-in the service ended signs out here.
   */
  accessToken(): Promise<string | null> {
    return this.ensureAccessToken(null)
  }

  /** Persists cloud relay pool entitlements learned from a relay token when they change. */
  async updateRelayGroups(groups: readonly RelayGroup[]): Promise<void> {
    const normalized = parseAccountRelayGroups(groups)
    if (!normalized || !this.stored) return
    const accountId = this.stored.profile.id
    if (sameRelayGroups(this.stored.relayGroups, normalized)) return
    await this.env.lock(async () => {
      const kept = await this.read()
      if (
        !kept ||
        !this.stored ||
        kept.profile.id !== accountId ||
        this.stored.profile.id !== accountId
      ) {
        return
      }
      const pending = this.pendingPersist
      const effectiveRefreshToken =
        pending &&
        kept.profile.id === pending.accountId &&
        kept.refreshToken === pending.expectedStorageToken
          ? pending.stored.refreshToken
          : kept.refreshToken
      if (
        sameRelayGroups(kept.relayGroups, normalized) &&
        sameRelayGroups(this.stored.relayGroups, normalized) &&
        effectiveRefreshToken === kept.refreshToken
      ) {
        return
      }
      const next: Stored = {
        ...kept,
        refreshToken: effectiveRefreshToken,
        relayGroups: normalized,
      }
      if (
        !sameRelayGroups(kept.relayGroups, normalized) ||
        effectiveRefreshToken !== kept.refreshToken
      ) {
        await this.env.record.put(next)
        if (this.pendingPersist === pending) this.pendingPersist = null
      }
      this.stored = next
      this.emit()
    })
  }

  private async ensureAccessToken(refused: string | null): Promise<string | null> {
    if (!this.stored) return null
    if (!this.refreshing) {
      const access = this.access
      if (access && access.token !== refused && access.expiresAt > this.now()) {
        if (this.pendingPersist) {
          await this.flushPendingPersist()
          if (!this.stored || this.access?.token !== access.token) return null
        }
        return access.token
      }
      const run = (async () => {
        try {
          return await this.refresh(refused)
        } finally {
          this.refreshing = null
        }
      })()
      this.refreshing = run
    }
    try {
      return await this.refreshing
    } catch (error) {
      await this.failed(error)
      return null
    }
  }

  /** Signs out at the service, then forgets the sign-in here, even when the service is away. */
  async signOut(): Promise<AccountStatus> {
    this.refreshBackoffAbort?.abort()
    await this.refreshing?.catch(() => undefined)
    await this.flushingPendingPersist?.catch(() => undefined)
    const stored = this.stored
    if (stored) {
      await this.env.lock(async () => {
        const kept = await this.read()
        const pending = this.pendingPersist
        const refreshToken =
          pending &&
          kept &&
          kept.profile.id === pending.accountId &&
          kept.refreshToken === pending.expectedStorageToken
            ? pending.stored.refreshToken
            : (kept?.refreshToken ?? stored.refreshToken)
        await this.api.revoke(WEB_CLIENT, refreshToken).catch(() => {})
      })
    }
    await this.forget(null)
    return this.status()
  }

  private async finish(url: URL): Promise<string> {
    const pending = readPending(this.env.session)
    this.env.session.removeItem(PENDING_KEY)
    const back = pending?.back ?? '/'
    const code = url.searchParams.get('code')
    if (!pending || url.searchParams.get('state') !== pending.state) return back
    if (!code) {
      // Cancelled on the website, or stopped there with the account's devices full.
      if (url.searchParams.get('error') === DEVICE_LIMIT) {
        this.signedOut = { reason: null, failure: 'device-limit' }
      }
      return back
    }
    try {
      const tokens = await this.api.exchangeCode({
        code,
        redirectUri: `${this.env.page.origin}${CALLBACK_PATH}`,
        verifier: pending.verifier,
        clientId: WEB_CLIENT,
      })
      await this.signedIn(tokens)
    } catch (error) {
      this.signedOut = { reason: null, failure: signInFailure(error) }
      this.emit()
    }
    return back
  }

  private async signedIn(tokens: TokenSet): Promise<void> {
    const me = await this.api.me(tokens.accessToken)
    this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
    this.signedOut = { reason: null, failure: null }
    await this.keep(tokens.refreshToken, me)
    this.env.broadcast()
  }

  private async refresh(refused: string | null): Promise<string | null> {
    return this.env.lock(async () => {
      if (this.access && this.access.token !== refused && this.access.expiresAt > this.now()) {
        if (this.pendingPersist) await this.flushPendingPersistLocked()
        return this.access.token
      }
      // Another tab may have used the token since this one read it.
      const kept = await this.read()
      if (!kept) {
        this.pendingPersist = null
        this.stored = null
        this.emit()
        return null
      }
      const abort = new AbortController()
      this.refreshBackoffAbort = abort
      let latest = kept
      let storageTokenAtRead = kept.refreshToken
      let tokens: TokenSet | null
      try {
        tokens = await retryRefresh(
          async () => {
            const current = await this.read()
            if (!current) {
              this.pendingPersist = null
              return null
            }
            storageTokenAtRead = current.refreshToken
            const pending = this.pendingPersist
            if (
              pending &&
              current.profile.id === pending.accountId &&
              current.refreshToken === pending.expectedStorageToken
            ) {
              latest = pending.stored
              return this.api.refresh(WEB_CLIENT, pending.stored.refreshToken)
            }
            this.pendingPersist = null
            latest = current
            return this.api.refresh(WEB_CLIENT, current.refreshToken)
          },
          {
            delaysMs: this.options.refreshRetryDelaysMs,
            windowMs: this.options.refreshRetryWindowMs,
            now: this.now,
            signal: abort.signal,
          },
        )
      } finally {
        if (this.refreshBackoffAbort === abort) this.refreshBackoffAbort = null
      }
      if (!tokens) {
        this.pendingPersist = null
        this.stored = null
        this.access = null
        this.emit()
        return null
      }
      const prevRelayGroups = this.stored?.relayGroups
      const currentAfterRefresh = await this.read()
      if (!currentAfterRefresh || currentAfterRefresh.profile.id !== latest.profile.id) {
        this.pendingPersist = null
        this.stored = null
        this.access = null
        this.emit()
        return null
      }
      if (
        currentAfterRefresh.refreshToken !== storageTokenAtRead &&
        currentAfterRefresh.refreshToken !== latest.refreshToken &&
        currentAfterRefresh.refreshToken !== tokens.refreshToken
      ) {
        // Another tab wrote a newer token while refresh was in flight; adopt it instead of clobbering.
        this.pendingPersist = null
        this.stored = currentAfterRefresh
        this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
        if (!sameRelayGroups(prevRelayGroups, currentAfterRefresh.relayGroups)) this.emit()
        return tokens.accessToken
      }
      // Persist the rotated refresh token to storage before updating in-memory access state or
      // releasing the lock. If storage rejects transiently, retain the rotated pair in memory so
      // subsequent refreshes never resend the already-consumed token.
      const next: Stored = { ...latest, refreshToken: tokens.refreshToken }
      if (currentAfterRefresh.refreshToken === tokens.refreshToken) {
        this.pendingPersist = null
      } else {
        try {
          await this.env.record.put(next)
          this.pendingPersist = null
        } catch {
          this.pendingPersist = {
            accountId: next.profile.id,
            expectedStorageToken: storageTokenAtRead,
            stored: next,
          }
        }
      }
      this.stored = next
      this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
      if (!sameRelayGroups(prevRelayGroups, next.relayGroups)) this.emit()
      return tokens.accessToken
    })
  }

  private flushPendingPersist(): Promise<void> {
    if (!this.pendingPersist) return Promise.resolve()
    if (this.flushingPendingPersist) return this.flushingPendingPersist
    const run = this.env
      .lock(() => this.flushPendingPersistLocked())
      .finally(() => {
        if (this.flushingPendingPersist === run) this.flushingPendingPersist = null
      })
    this.flushingPendingPersist = run
    return run
  }

  private async flushPendingPersistLocked(): Promise<void> {
    const pending = this.pendingPersist
    if (!pending) return
    const current = await this.read()
    if (this.pendingPersist !== pending) return
    if (!current || current.profile.id !== pending.accountId) {
      this.pendingPersist = null
      return
    }
    if (current.refreshToken === pending.stored.refreshToken) {
      this.pendingPersist = null
      return
    }
    if (current.refreshToken !== pending.expectedStorageToken) {
      this.pendingPersist = null
      this.stored = current
      return
    }
    try {
      await this.env.record.put(pending.stored)
      if (this.pendingPersist === pending) this.pendingPersist = null
    } catch {
      // Retain pending rotated credentials in memory for a later flush attempt.
    }
  }

  /** Persists fresh `/api/v1/me` profile fields while preserving any refresh token rotated by another tab. */
  private async updateProfile(me: Me): Promise<void> {
    await this.env.lock(async () => {
      const kept = await this.read()
      if (!kept || !this.stored || kept.profile.id !== me.account.id) return
      const pending = this.pendingPersist
      const refreshToken =
        pending &&
        kept.profile.id === pending.accountId &&
        kept.refreshToken === pending.expectedStorageToken
          ? pending.stored.refreshToken
          : kept.refreshToken
      await this.keep(refreshToken, me, kept.relayGroups)
    })
  }

  private async keep(
    refreshToken: string,
    me: Me,
    fallbackRelayGroups?: readonly RelayGroup[],
  ): Promise<void> {
    const avatar = me.account.avatarUrl
    const avatarUrl = avatar ? new URL(avatar, this.options.accountUrl).href : null
    const relayGroups =
      parseAccountRelayGroups(me.relayGroups) ?? parseAccountRelayGroups(fallbackRelayGroups)
    const next: Stored = {
      refreshToken,
      profile: { ...me.account, avatarUrl },
      subscription: me.subscription,
      plan: me.plan,
      usage: me.usage,
      points: me.points,
      ...(relayGroups ? { relayGroups } : {}),
    }
    await this.env.record.put(next)
    this.pendingPersist = null
    this.stored = next
    this.emit()
  }

  /** A refused refresh signs out, with the service's reason; anything else keeps the sign-in. */
  private async failed(error: unknown): Promise<void> {
    if (!isRevokedRefreshError(error)) return
    await this.forget(
      error.code === 'account_disabled' ? 'disabled' : signedOutReason(error.reason),
    )
  }

  private async forget(reason: SignedOutReason | null): Promise<void> {
    this.refreshBackoffAbort?.abort()
    this.pendingPersist = null
    if (!this.stored && this.signedOut.reason === reason && this.signedOut.failure === null) return
    await this.env.record.remove().catch(() => undefined)
    this.stored = null
    this.access = null
    this.signedOut = { reason, failure: null }
    this.emit()
    this.env.broadcast()
  }

  private async read(): Promise<Stored | null> {
    const value = await this.env.record.get()
    if (!isStored(value)) return null
    const relayGroups = parseAccountRelayGroups(value.relayGroups)
    if (relayGroups) return { ...value, relayGroups }
    if ('relayGroups' in value) {
      const next = { ...value }
      delete next.relayGroups
      return next
    }
    return value
  }

  private page(path: string): string {
    return `${this.options.accountUrl}${this.options.locale() === 'zh-CN' ? '/zh-CN' : ''}${path}`
  }

  private emit(): void {
    const status = this.status()
    for (const listener of this.listeners) listener(status)
  }
}
