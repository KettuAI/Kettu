// The daemon's own requests to the account service, with the sign-in `kettu login` keeps. Every
// refresh replaces the refresh token, and a second use of an old one makes the service end the
// sign-in, so the token is read from the file anew and refreshed one at a time.

import type { ReportSubmitFailure } from '@shared/report'
import {
  AccountServiceError,
  DAEMON_CLIENT,
  isRevokedRefreshError,
  retryRefresh,
  submitFailure,
  type AccountApi,
  type ReportUpload,
} from '../main/account/service'
import {
  openToken,
  peekAccount,
  readAccount,
  removeAccount,
  sealToken,
  withAccountRefreshLock,
  writeAccount,
  type AccountRefreshLockOptions,
  type StoredAccount,
} from '../main/account/store'
import type { IdentityCipher } from '../main/remote-identity'

/** Short backoff delays (ms) when retrying a failed atomic write of a rotated refresh token. */
const PERSIST_RETRY_DELAYS_MS: readonly number[] = [50, 150]
/** Default upper bound (ms) for flushing an unpersisted rotated refresh token before CLI exit. */
export const DEFAULT_FLUSH_TIMEOUT_MS = 3_000
/** Escalating backoff delays (ms) used by `flush()` while retrying a pending token write. */
const FLUSH_RETRY_DELAYS_MS: readonly number[] = [50, 150, 300, 500, 750, 1_000]

class NotSignedIn extends Error {}

export interface DaemonSignInOptions {
  retryDelaysMs?: readonly number[]
  retryWindowMs?: number
  /** Optional `writeAccount` override for deterministic persistence-failure tests. */
  writeAccount?: (path: string, stored: StoredAccount) => Promise<void>
  /** Backoff delays (ms) when retrying a failed `writeAccount` during refresh rotation. */
  persistRetryDelaysMs?: readonly number[]
  /** Escalating backoff delays (ms) used by `flush()` while retrying a pending token write. */
  flushRetryDelaysMs?: readonly number[]
  /** Optional cross-process refresh lock tuning for deterministic tests. */
  refreshLock?: AccountRefreshLockOptions
}

interface PendingDaemonPersist {
  accountId: string
  /** Last token confirmed on disk before a failed write; prevents clobbering newer external writes. */
  expectedDiskToken: string
  refreshToken: string
  base: StoredAccount
  stored: StoredAccount | null
}

export class DaemonSignIn {
  private access: { token: string; expiresAt: number } | null = null
  private refreshing: Promise<string> | null = null
  private pendingPersist: PendingDaemonPersist | null = null
  private flushingPendingPersist: Promise<void> | null = null

  constructor(
    private readonly api: AccountApi,
    private readonly file: string,
    private readonly cipher: IdentityCipher,
    private readonly warn: (message: string) => void,
    private readonly now: () => number = Date.now,
    private readonly options: DaemonSignInOptions = {},
  ) {}

  async signedIn(): Promise<boolean> {
    return (await readAccount(this.file, this.warn).catch(() => null)) !== null
  }

  /** Submits a problem report: its id, or why not. */
  async submitReport(
    upload: ReportUpload,
  ): Promise<{ ok: true; id: string } | { ok: false; reason: ReportSubmitFailure }> {
    try {
      const token = await this.token(null)
      try {
        return { ok: true, id: await this.api.submitReport(token, upload) }
      } catch (error) {
        // Reports name a token the service does not take `unauthorized`; a fresh one may do.
        if (!(error instanceof AccountServiceError) || error.code !== 'unauthorized') throw error
        return { ok: true, id: await this.api.submitReport(await this.token(token), upload) }
      }
    } catch (error) {
      if (error instanceof NotSignedIn) return { ok: false, reason: 'signed_out' }
      if (isRevokedRefreshError(error)) {
        // The service explicitly ended this sign-in, so it is forgotten here too, as the desktop
        // app does. Transient network/timeout/5xx failures keep the stored credentials intact.
        this.access = null
        this.pendingPersist = null
        await removeAccount(this.file).catch(() => undefined)
        return { ok: false, reason: 'signed_out' }
      }
      return { ok: false, reason: submitFailure(error) }
    }
  }

  /**
   * Retries persisting any rotated refresh token still held in memory before a short-lived CLI
   * process exits. Returns `true` immediately when nothing is pending or once disk is up to date
   * (including when another process superseded or cleared `account.json`), and `false` if disk
   * stayed unwritable through `timeoutMs`.
   */
  async flush(timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MS): Promise<boolean> {
    if (!this.pendingPersist && !this.refreshing && !this.flushingPendingPersist) return true
    const effectiveTimeoutMs = Number.isNaN(timeoutMs) ? DEFAULT_FLUSH_TIMEOUT_MS : timeoutMs
    const hasTimeout = Number.isFinite(effectiveTimeoutMs) && effectiveTimeoutMs > 0
    const startedAt = this.now()
    const flushAbort = new AbortController()
    let cancelled = false
    let wakeSleep: (() => void) | null = null
    let sleepTimer: ReturnType<typeof setTimeout> | null = null
    const cancelSleep = (): void => {
      flushAbort.abort()
      if (sleepTimer !== null) {
        clearTimeout(sleepTimer)
        sleepTimer = null
      }
      const wake = wakeSleep
      wakeSleep = null
      wake?.()
    }
    const sleep = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (cancelled) {
          resolve()
          return
        }
        wakeSleep = resolve
        sleepTimer = setTimeout(() => {
          sleepTimer = null
          wakeSleep = null
          resolve()
        }, ms)
        sleepTimer.unref?.()
      })

    const drain = async (): Promise<boolean> => {
      const delays = this.options.flushRetryDelaysMs ?? FLUSH_RETRY_DELAYS_MS
      let attempt = 0
      while (!cancelled) {
        if (this.refreshing) {
          await this.refreshing.catch(() => undefined)
          if (cancelled) break
        }
        if (this.flushingPendingPersist) {
          await this.flushingPendingPersist.catch(() => undefined)
          if (cancelled) break
        }
        if (!this.pendingPersist) return true
        await this.flushPendingPersist(false, flushAbort.signal)
        if (!this.pendingPersist) return true
        if (cancelled || !hasTimeout || delays.length === 0) break
        const delay = delays[Math.min(attempt, delays.length - 1)]!
        if (delay <= 0 && attempt >= delays.length) break
        const elapsed = this.now() - startedAt
        if (elapsed < 0 || elapsed + delay >= effectiveTimeoutMs) break
        attempt++
        if (delay > 0) {
          await sleep(delay)
          if (cancelled) break
          const elapsedAfterSleep = this.now() - startedAt
          if (elapsedAfterSleep < 0 || elapsedAfterSleep >= effectiveTimeoutMs) break
        }
      }
      return this.pendingPersist === null
    }

    if (!hasTimeout) return drain()

    let deadlineTimer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        drain(),
        new Promise<boolean>((resolve) => {
          deadlineTimer = setTimeout(() => {
            deadlineTimer = null
            cancelled = true
            cancelSleep()
            resolve(this.pendingPersist === null)
          }, effectiveTimeoutMs)
          deadlineTimer.unref?.()
        }),
      ])
    } finally {
      cancelled = true
      cancelSleep()
      if (deadlineTimer !== null) clearTimeout(deadlineTimer)
    }
  }

  private token(refused: string | null): Promise<string> {
    if (this.refreshing) return this.refreshing
    const access = this.access
    if (access && access.token !== refused && access.expiresAt > this.now()) {
      if (this.pendingPersist) {
        return this.flushPendingPersist().then(() => access.token)
      }
      return Promise.resolve(access.token)
    }
    const run = (async () => {
      try {
        return await this.refresh(refused)
      } finally {
        this.refreshing = null
      }
    })()
    this.refreshing = run
    return run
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
    return withAccountRefreshLock(
      this.file,
      async () => {
        const access = this.access
        if (access && access.token !== refused && access.expiresAt > this.now()) {
          if (this.pendingPersist) await this.flushPendingPersistLocked()
          return access.token
        }
        let latestStored: StoredAccount | null = null
        let diskTokenAtRead: string | null = null
        const tokens = await retryRefresh(
          async () => {
            const stored = await readAccount(this.file, this.warn)
            if (!stored) {
              this.pendingPersist = null
              throw new NotSignedIn()
            }
            diskTokenAtRead = stored.token
            const pending = this.pendingPersist
            if (
              pending &&
              stored.profile.id === pending.accountId &&
              stored.token === pending.expectedDiskToken
            ) {
              latestStored = pending.stored ?? stored
              return this.api.refresh(DAEMON_CLIENT, pending.refreshToken)
            }
            this.pendingPersist = null
            latestStored = stored
            const refreshToken = await openToken(stored, this.cipher)
            return this.api.refresh(DAEMON_CLIENT, refreshToken)
          },
          {
            delaysMs: this.options.retryDelaysMs,
            windowMs: this.options.retryWindowMs,
            now: this.now,
          },
        )
        const base = latestStored!
        const expectedDiskToken = diskTokenAtRead!
        let sealed: Pick<StoredAccount, 'token' | 'encrypted' | 'plainText'> | null = null
        try {
          sealed = await sealToken(tokens.refreshToken, this.cipher)
        } catch (error) {
          this.warn(
            `Could not encrypt rotated refresh token for ${this.file}; keeping rotated credentials in memory for retry: ${(error as Error).message}`,
          )
        }
        const peek = await peekAccount(this.file)
        if (peek.kind === 'missing' || peek.kind === 'newer-version') {
          this.pendingPersist = null
          throw new NotSignedIn()
        }
        if (peek.kind === 'ok') {
          if (peek.account.profile.id !== base.profile.id) {
            this.pendingPersist = null
            throw new NotSignedIn()
          }
          if (sealed && peek.account.token === sealed.token) {
            this.pendingPersist = null
            this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
            return tokens.accessToken
          }
          if (peek.account.token !== expectedDiskToken && peek.account.token !== base.token) {
            // Another local process wrote a newer token while refresh was in flight.
            this.pendingPersist = null
            this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
            return tokens.accessToken
          }
        }
        if (!sealed) {
          this.pendingPersist = {
            accountId: base.profile.id,
            expectedDiskToken,
            refreshToken: tokens.refreshToken,
            base,
            stored: null,
          }
          this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
          return tokens.accessToken
        }
        const next: StoredAccount = { ...base, ...sealed }
        // Persist the newly rotated refresh token atomically before exposing the new access token or
        // releasing the single-flight lock; if disk writes fail transiently, retain the rotated pair
        // in memory so subsequent refreshes never reuse the consumed token.
        try {
          await this.persistAccountWithRetry(next)
          this.pendingPersist = null
        } catch (error) {
          this.warn(
            `Could not persist rotated refresh token to ${this.file}; keeping rotated credentials in memory for retry: ${(error as Error).message}`,
          )
          this.pendingPersist = {
            accountId: next.profile.id,
            expectedDiskToken,
            refreshToken: tokens.refreshToken,
            base: next,
            stored: next,
          }
        }
        this.access = { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt }
        return tokens.accessToken
      },
      this.refreshLockOptions(),
    )
  }

  private flushPendingPersist(warnOnError = true, signal?: AbortSignal): Promise<void> {
    if (!this.pendingPersist) return Promise.resolve()
    if (this.flushingPendingPersist) return this.flushingPendingPersist
    const run = withAccountRefreshLock(
      this.file,
      () => this.flushPendingPersistLocked(warnOnError),
      this.refreshLockOptions(signal),
    )
      .catch((error: unknown) => {
        if (warnOnError) {
          this.warn(
            `Could not acquire refresh lock to persist rotated refresh token to ${this.file}; keeping rotated credentials in memory for retry: ${(error as Error).message}`,
          )
        }
      })
      .finally(() => {
        if (this.flushingPendingPersist === run) this.flushingPendingPersist = null
      })
    this.flushingPendingPersist = run
    return run
  }

  private async flushPendingPersistLocked(warnOnError = true): Promise<void> {
    const pending = this.pendingPersist
    if (!pending) return
    const peek = await peekAccount(this.file)
    if (this.pendingPersist !== pending) return
    if (peek.kind === 'missing' || peek.kind === 'newer-version') {
      this.pendingPersist = null
      return
    }
    if (peek.kind === 'ok') {
      if (peek.account.profile.id !== pending.accountId) {
        this.pendingPersist = null
        return
      }
      if (pending.stored && peek.account.token === pending.stored.token) {
        this.pendingPersist = null
        return
      }
      if (peek.account.token !== pending.expectedDiskToken) {
        this.pendingPersist = null
        return
      }
    }
    let next = pending.stored
    if (!next) {
      try {
        const sealed = await sealToken(pending.refreshToken, this.cipher)
        if (this.pendingPersist !== pending) return
        next = { ...pending.base, ...sealed }
        pending.stored = next
      } catch (error) {
        if (warnOnError) {
          this.warn(
            `Could not encrypt rotated refresh token for ${this.file}; keeping rotated credentials in memory for retry: ${(error as Error).message}`,
          )
        }
        return
      }
    }
    try {
      await this.writeStoredAccount(next)
      if (this.pendingPersist === pending) this.pendingPersist = null
    } catch (error) {
      if (warnOnError) {
        this.warn(
          `Could not persist rotated refresh token to ${this.file}; keeping rotated credentials in memory for retry: ${(error as Error).message}`,
        )
      }
    }
  }

  private writeStoredAccount(stored: StoredAccount): Promise<void> {
    return (this.options.writeAccount ?? writeAccount)(this.file, stored)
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
}
