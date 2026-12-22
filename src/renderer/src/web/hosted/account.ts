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
  revokedReason,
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
  /** Tells two sign-ins apart, also of one account; missing in a record kept before it was. */
  signIn?: string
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

/** A rotated refresh token the browser could not keep yet, and the token it kept instead. */
interface Unsaved {
  expectedStorageToken: string
  stored: Stored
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
  record: {
    get(): Promise<unknown>
    put(value: unknown): Promise<void>
    /** Puts `value` over the one kept, in one step; false, keeping nothing, when there is none. */
    replace(value: unknown): Promise<boolean>
    /** Removes the one kept and returns it, in one step. */
    remove(): Promise<unknown>
  }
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
      replace: async (value) => {
        const stored = await sealIfLocked(value)
        const kept = await run(
          'readwrite',
          (store) => {
            const count = store.count(RECORD)
            count.onsuccess = () => {
              if (count.result > 0) store.put(stored, RECORD)
            }
            return count
          },
          HOSTED_STORE,
        )
        return kept > 0
      },
      remove: async () => {
        const raw = await run(
          'readwrite',
          (store) => {
            const kept = store.get(RECORD) as IDBRequest<unknown>
            store.delete(RECORD)
            return kept
          },
          HOSTED_STORE,
        )
        return openIfLocked(raw)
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

function sameSignIn(a: Stored, b: Stored): boolean {
  return a.profile.id === b.profile.id && a.signIn === b.signIn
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
  private pendingPersist: Unsaved | null = null
  private flushingPendingPersist: Promise<void> | null = null
  private signedOut: { reason: SignedOutReason | null; failure: SignInFailure | null } = {
    reason: null,
    failure: null,
  }
  private signingIn = false
  /** Goes up when the sign-in here ends or gives way to another, so late answers are dropped. */
  private epoch = 0
  private signingOut: Promise<void> | null = null
  private readonly listeners = new Set<(status: AccountStatus) => void>()

  constructor(private readonly options: HostedAccountOptions) {
    this.env = options.env ?? browserEnv(options.accountUrl)
    this.api = this.env.api
    this.now = options.now ?? Date.now
  }

  /**
   * Another tab signed out or in; it is told once, after `load`. A sign-in that ended there has
   * ended here by then, and what a refresh still out brought back is revoked.
   */
  onOtherTab(listener: () => void): void {
    this.env.changed(
      () =>
        void this.followOtherTab()
          .catch(() => undefined)
          .then(listener),
    )
  }

  /** Whether `signOut` is still at it: a page left before it is done may cut the revocation off. */
  get leaving(): boolean {
    return this.signingOut !== null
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
    const epoch = this.epoch
    let refused: string | null = null
    for (let tries = 0; tries < 2; tries++) {
      const token = await this.ensureAccessToken(refused)
      if (!token || epoch !== this.epoch) return this.status()
      try {
        const me = await this.api.me(token)
        await this.updateProfile(me, epoch)
        return this.status()
      } catch (error) {
        if (epoch !== this.epoch) return this.status()
        // An access token the service no longer takes, as once the client was signed out from the
        // account page: a refresh then says why, or gets a new one.
        if (error instanceof AccountServiceError && error.status === 401 && tries === 0) {
          refused = token
          this.access = null
          continue
        }
        await this.failed(error, epoch)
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
    const epoch = this.epoch
    if (sameRelayGroups(this.stored.relayGroups, normalized)) return
    await this.env.lock(async () => {
      const kept = await this.read()
      if (epoch !== this.epoch || !this.stored) return
      if (!kept || !sameSignIn(kept, this.stored)) return
      const pending = this.pendingPersist
      const effectiveRefreshToken =
        pending && kept.refreshToken === pending.expectedStorageToken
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
        const replaced = await this.env.record.replace(next)
        if (!replaced || epoch !== this.epoch) return
        if (this.pendingPersist === pending) this.pendingPersist = null
      }
      this.stored = next
      this.emit()
    })
  }

  private async ensureAccessToken(refused: string | null): Promise<string | null> {
    if (!this.stored) return null
    const epoch = this.epoch
    if (!this.refreshing) {
      const access = this.access
      if (access && access.token !== refused && access.expiresAt > this.now()) {
        if (this.pendingPersist) {
          await this.flushPendingPersist()
          if (epoch !== this.epoch || this.access?.token !== access.token) return null
        }
        return access.token
      }
      const run: Promise<string | null> = this.refresh(refused, epoch)
        .catch(async (error: unknown) => {
          await this.failed(error, epoch)
          return null
        })
        .finally(() => {
          if (this.refreshing === run) this.refreshing = null
        })
      this.refreshing = run
    }
    const token = await this.refreshing
    return epoch === this.epoch ? token : null
  }

  /**
   * Forgets the sign-in here at once, then ends it at the service, even when that is away. Whatever
   * a request of the sign-in still brings back finds it gone and changes nothing.
   */
  async signOut(): Promise<AccountStatus> {
    this.signingOut ??= this.endSignIn().finally(() => {
      this.signingOut = null
    })
    await this.signingOut
    return this.status()
  }

  private async endSignIn(): Promise<void> {
    const { stored, pendingPersist: pending, refreshing } = this
    if (!stored) return
    const removed = await this.forget(null)
    const kept = isStored(removed) ? removed : null
    const newest =
      pending && (!kept || kept.refreshToken === pending.expectedStorageToken)
        ? pending.stored
        : (kept ?? stored)
    // A refresh still out revokes the token it brings back, which needs the page to stay for it.
    await Promise.all([this.revoke(newest.refreshToken), refreshing])
  }

  private async revoke(refreshToken: string): Promise<void> {
    await this.api.revoke(WEB_CLIENT, refreshToken).catch(() => undefined)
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
    this.end(null)
    const next = this.recordOf(tokens.refreshToken, me, random(16))
    await this.env.record.put(next)
    this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
    this.stored = next
    this.emit()
    this.env.broadcast()
  }

  private async refresh(refused: string | null, epoch: number): Promise<string | null> {
    return this.env.lock(async () => {
      if (epoch !== this.epoch || !this.stored) return null
      if (this.access && this.access.token !== refused && this.access.expiresAt > this.now()) {
        if (this.pendingPersist) await this.flushPendingPersistLocked()
        return this.access?.token ?? null
      }
      // Another tab may have used the token since this one read it, or signed out.
      const kept = await this.read()
      if (epoch !== this.epoch) return null
      if (!kept || !sameSignIn(kept, this.stored)) {
        await this.follow(kept)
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
            if (epoch !== this.epoch || !current || !sameSignIn(current, kept)) return null
            storageTokenAtRead = current.refreshToken
            const pending = this.pendingPersist
            if (pending && current.refreshToken === pending.expectedStorageToken) {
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
      const currentAfterRefresh = epoch === this.epoch ? await this.read() : null
      if (
        !tokens ||
        epoch !== this.epoch ||
        !currentAfterRefresh ||
        !sameSignIn(currentAfterRefresh, latest)
      ) {
        // Signed out meanwhile, here or in another tab: the new token must not outlive that.
        if (tokens) await this.revoke(tokens.refreshToken)
        if (epoch === this.epoch) await this.follow(currentAfterRefresh)
        return null
      }
      const prevRelayGroups = this.stored?.relayGroups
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
      let unsaved: Unsaved | null = null
      let saved = true
      if (currentAfterRefresh.refreshToken !== tokens.refreshToken) {
        try {
          saved = await this.env.record.replace(next)
        } catch {
          unsaved = { expectedStorageToken: storageTokenAtRead, stored: next }
        }
      }
      if (!saved || epoch !== this.epoch) {
        await this.revoke(tokens.refreshToken)
        if (epoch === this.epoch) await this.follow(null)
        return null
      }
      this.pendingPersist = unsaved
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
    if (!current || !sameSignIn(current, pending.stored)) {
      await this.follow(current)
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
      const replaced = await this.env.record.replace(pending.stored)
      if (this.pendingPersist !== pending) return
      if (replaced) this.pendingPersist = null
      else await this.follow(null)
    } catch {
      // Retain pending rotated credentials in memory for a later flush attempt.
    }
  }

  /** Persists fresh `/api/v1/me` profile fields while preserving any refresh token rotated by another tab. */
  private async updateProfile(me: Me, epoch: number): Promise<void> {
    await this.env.lock(async () => {
      if (epoch !== this.epoch || !this.stored) return
      const kept = await this.read()
      if (epoch !== this.epoch) return
      if (!kept || !sameSignIn(kept, this.stored)) return this.follow(kept)
      if (kept.profile.id !== me.account.id) return
      const pending = this.pendingPersist
      const refreshToken =
        pending && kept.refreshToken === pending.expectedStorageToken
          ? pending.stored.refreshToken
          : kept.refreshToken
      const next = this.recordOf(refreshToken, me, kept.signIn, kept.relayGroups)
      const replaced = await this.env.record.replace(next)
      if (epoch !== this.epoch) return
      if (!replaced) return this.follow(null)
      this.pendingPersist = null
      this.stored = next
      this.emit()
    })
  }

  private recordOf(
    refreshToken: string,
    me: Me,
    signIn: string | undefined,
    fallbackRelayGroups?: readonly RelayGroup[],
  ): Stored {
    const avatar = me.account.avatarUrl
    const avatarUrl = avatar ? new URL(avatar, this.options.accountUrl).href : null
    const relayGroups =
      parseAccountRelayGroups(me.relayGroups) ?? parseAccountRelayGroups(fallbackRelayGroups)
    return {
      ...(signIn ? { signIn } : {}),
      refreshToken,
      profile: { ...me.account, avatarUrl },
      subscription: me.subscription,
      plan: me.plan,
      usage: me.usage,
      points: me.points,
      ...(relayGroups ? { relayGroups } : {}),
    }
  }

  /**
   * A refused refresh signs out, with the service's reason; anything else keeps the sign-in. A
   * sign-in that ended here or in another tab meanwhile was refused because of that.
   */
  private async failed(error: unknown, epoch: number): Promise<void> {
    if (epoch !== this.epoch || !isRevokedRefreshError(error)) return
    const kept = await this.read().catch(() => this.stored)
    if (epoch !== this.epoch || !this.stored) return
    if (!kept || !sameSignIn(kept, this.stored)) return this.follow(kept)
    await this.forget(revokedReason(error))
  }

  /** Ends the sign-in here and in this browser, and returns the record it kept. */
  private async forget(reason: SignedOutReason | null): Promise<unknown> {
    this.end(reason)
    const epoch = this.epoch
    const removed = await this.env.record.remove().catch(() => undefined)
    if (epoch === this.epoch) this.emit()
    this.env.broadcast()
    return removed
  }

  /** Takes what another tab left: nothing once it signed out, or the sign-in it made since. */
  private async follow(kept: Stored | null): Promise<void> {
    const unsaved = this.pendingPersist
    this.end(null)
    this.stored = kept
    const epoch = this.epoch
    if (unsaved) await this.revoke(unsaved.stored.refreshToken)
    if (epoch === this.epoch) this.emit()
  }

  private async followOtherTab(): Promise<void> {
    const { stored, refreshing, epoch } = this
    if (stored) {
      const kept = await this.read()
      if (epoch === this.epoch && !(kept && sameSignIn(kept, stored))) {
        const unsaved = this.pendingPersist
        this.end(null)
        await Promise.all([unsaved && this.revoke(unsaved.stored.refreshToken), refreshing])
      }
    }
    await this.signingOut
  }

  /** Drops the sign-in from memory; the next one never joins a refresh of it. */
  private end(reason: SignedOutReason | null): void {
    this.epoch++
    this.refreshBackoffAbort?.abort()
    this.refreshing = null
    this.pendingPersist = null
    this.stored = null
    this.access = null
    this.signedOut = { reason, failure: null }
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
