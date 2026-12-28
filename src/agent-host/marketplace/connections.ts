// The sign-ins of the Marketplace's OAuth servers: which are connected, the logins on their way,
// a fresh token for the proxy, and keeping each change with main, which stores it encrypted.
// No token leaves this module except toward the server it was issued for, through the proxy.

import { randomUUID } from 'node:crypto'
import {
  EXA_KEYLESS_MCP_URL,
  EXA_MCP_ID,
  EXA_OAUTH_MCP_URL,
  type ConnectStart,
  type MarketConnection,
  type MarketConnections,
  type MarketServer,
  type McpOAuth,
  type McpSpec,
} from '@shared/marketplace'
import { hostFetch } from '../network'
import { HostError } from '../errors'
import { t } from '../i18n'
import { isPublicHost } from '../plugin-runtime/network'
import type { LogFn } from '../storage'
import { LocalizedError, logText } from '../localized-error'
import { allowsLocalMcpFetch, defaultPublicFetch } from './mcp-fetch'
import {
  browserLogin,
  detectSignIn,
  deviceLogin,
  isCancelled,
  parseSignIn,
  probe,
  RenewalRefused,
  renew,
  timedFetch,
  type BrowserLogin,
  type DeviceLogin,
  type SignIn,
} from './oauth'

/** Renewed this long before it expires. */
export const RENEW_EARLY_MS = 5 * 60_000
/** After a renewal failed on the way, the next one waits this long. */
const RENEW_RETRY_MS = 30_000

/** How a server reaches its agents: directly, through the proxy with a token, or not at all. */
export type Access = 'open' | 'proxy' | null

export interface ConnectionsDeps {
  log: LogFn
  /** The servers the settings keep. */
  servers(): readonly MarketServer[]
  /** A server's fixed headers and filled inputs, which the probe sends as agents would. */
  headers(server: MarketServer): Record<string, string>
  /** Asks main to keep a sign-in, or with null to forget it. */
  keep(serverId: string, state: string | null): void
  /** A server's sign-in changed; `loginId` and `error` close the Connect a window started. */
  changed(serverId: string, connection: MarketConnection, loginId?: string, error?: string): void
  fetch?: typeof fetch
  /** Anti-DNS-rebinding public HTTPS fetch used for non-local remote servers. */
  publicFetch?: typeof fetch
  now?: () => number
  /** Waits between device flow polls. */
  sleep?: (ms: number) => Promise<void>
  /** Optional: opens an http(s) authorization URL in the host's default browser. */
  openBrowser?: (url: string) => Promise<boolean>
  /** Optional: brings Kettu back to the foreground after a browser OAuth callback settles. */
  focusWindow?: () => void
}

/** 进行中的登录会话记录，仅允许浏览器 OAuth 会话响应宿主机重开请求。 */
type ActiveLogin =
  | { serverId: string; kind: 'browser'; url: string; login: BrowserLogin }
  | { serverId: string; kind: 'device'; login: DeviceLogin }

/** 仅允许通过系统默认浏览器打开 http/https 协议的授权链接。 */
function isHttpUrl(url: string): boolean {
  const parsed = URL.parse(url)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

/** A server that signs in with OAuth. */
type OAuthServer = MarketServer & { spec: Extract<McpSpec, { type: 'http' }> & { oauth: McpOAuth } }

function oauthServer(server: MarketServer | undefined): OAuthServer | null {
  return server && server.spec.type === 'http' && server.spec.oauth ? (server as OAuthServer) : null
}

/** Why a renewal failed, in a line for the log. */
function failure(error: unknown): string {
  const { message, errorCode } = error as { message?: string; errorCode?: string }
  return message || errorCode || 'unknown error'
}

export class MarketConnectionsService {
  private readonly signs = new Map<string, SignIn>()
  /** The last time main confirmed each server's sign-in, by its `savedAt`. */
  private readonly confirmed = new Map<string, number>()
  /** Sign-ins cleared here that main may not have dropped yet, by when. */
  private readonly cleared = new Map<string, number>()
  private readonly errors = new Map<string, string>()
  private readonly logins = new Map<string, ActiveLogin>()
  private readonly renewing = new Map<string, Promise<string | null>>()
  /** When a renewal that failed on the way may be tried again, by server id. */
  private readonly retryAt = new Map<string, number>()
  private readonly fetch: typeof fetch
  private readonly publicFetch: typeof fetch
  private readonly now: () => number
  private lastSaved = 0

  constructor(private readonly deps: ConnectionsDeps) {
    this.fetch = deps.fetch ?? hostFetch
    this.publicFetch =
      deps.publicFetch ?? (deps.fetch && deps.fetch !== hostFetch ? deps.fetch : defaultPublicFetch)
    this.now = deps.now ?? Date.now
  }

  private fetcherFor(allowLocalFetch: boolean): typeof fetch {
    return timedFetch(allowLocalFetch ? this.fetch : this.publicFetch)
  }

  /**
   * `host:market-keys`' sign-ins, the whole of what main keeps. A copy older than this host's, or
   * one this host cleared since, does not replace it; one main no longer has goes, unless it is a
   * change main has not confirmed yet.
   */
  load(kept: Record<string, string> | undefined): void {
    if (kept === undefined) return
    const ids = new Set([...Object.keys(kept), ...this.signs.keys(), ...this.cleared.keys()])
    for (const id of ids) {
      const text = Object.hasOwn(kept, id) ? kept[id] : undefined
      const theirs = text === undefined ? null : parseSignIn(text)
      if (text !== undefined && !theirs)
        this.deps.log('warn', `The sign-in kept for ${id} is unreadable`)
      const mine = this.signs.get(id)
      if (theirs) {
        this.confirmed.set(id, theirs.savedAt)
        this.lastSaved = Math.max(this.lastSaved, theirs.savedAt)
        const clearedAt = this.cleared.get(id)
        if (clearedAt !== undefined && clearedAt >= theirs.savedAt) continue
        this.cleared.delete(id)
        if (!mine || theirs.savedAt > mine.savedAt) this.signs.set(id, theirs)
        continue
      }
      this.cleared.delete(id)
      if (mine && mine.savedAt <= (this.confirmed.get(id) ?? -1)) {
        this.signs.delete(id)
        this.confirmed.delete(id)
      }
    }
  }

  /** Where each OAuth server of the settings stands. */
  view(): MarketConnections {
    const out: MarketConnections = {}
    for (const server of this.deps.servers()) {
      if (oauthServer(server)) out[server.id] = this.connection(server)
    }
    return out
  }

  /** How the server reaches agents now. */
  access(server: MarketServer): Access {
    const found = oauthServer(server)
    if (!found) return null
    const sign = this.current(found)
    if (!sign || sign.reconnect) return null
    return sign.kind === 'open' ? 'open' : 'proxy'
  }

  /** How a URL the user is adding signs in, asked with the headers they typed. */
  async detect(url: string, headers: Record<string, string>): Promise<McpOAuth | null> {
    try {
      const parsed = URL.parse(url)
      const allowLocalFetch =
        parsed !== null && (parsed.protocol === 'http:' || !isPublicHost(parsed.hostname))
      return await detectSignIn(url, headers, this.fetcherFor(allowLocalFetch), { allowLocalFetch })
    } catch (error) {
      throw new HostError('unavailable', (error as Error).message)
    }
  }

  /** Starts signing in to a server of the settings; a sign-in already on its way for it ends. */
  async connect(serverId: string, options?: { openOnHost?: boolean }): Promise<ConnectStart> {
    const server = oauthServer(this.deps.servers().find((item) => item.id === serverId))
    if (!server) throw new HostError('not_found', t('marketConnect.noServer'))
    for (const [loginId, held] of this.logins) {
      if (held.serverId === serverId) this.cancel(loginId)
    }
    const loginId = randomUUID()
    const allowLocalFetch = allowsLocalMcpFetch(server)
    const fetcher = this.fetcherFor(allowLocalFetch)
    const { url } = server.spec
    try {
      if (server.spec.oauth.flow === 'device') {
        const login = await deviceLogin({
          url,
          fetch: fetcher,
          now: this.now,
          allowLocalFetch,
          ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
        })
        this.follow(loginId, { serverId, kind: 'device', login })
        const { userCode, verificationUri, expiresAt } = login
        return { loginId, kind: 'device', userCode, verificationUri, expiresAt }
      }
      const probeUrl =
        server.id === EXA_MCP_ID && server.source === 'registry' && url === EXA_KEYLESS_MCP_URL
          ? EXA_OAUTH_MCP_URL
          : url
      const asked = await probe(probeUrl, this.deps.headers(server), fetcher, { allowLocalFetch })
      if (asked.kind === 'open') {
        const sign: SignIn = { v: 1, url, savedAt: this.stamp(), kind: 'open', account: null }
        // After the answer, so the window knows the login this closes.
        setImmediate(() => this.save(serverId, sign, loginId))
        return { loginId, kind: 'open' }
      }
      const login = await browserLogin({
        url,
        probe: asked,
        fetch: fetcher,
        now: this.now,
        allowLocalFetch,
        serverTitle: server.title,
        onCallbackSettled: () => this.deps.focusWindow?.(),
      })
      this.follow(loginId, { serverId, kind: 'browser', url: login.url, login })
      if (options?.openOnHost === true) {
        const openedOnHost = await this.tryOpenBrowser(login.url)
        return {
          loginId,
          kind: 'browser',
          url: login.url,
          expiresAt: login.expiresAt,
          openedOnHost,
        }
      }
      return { loginId, kind: 'browser', url: login.url, expiresAt: login.expiresAt }
    } catch (error) {
      const message = (error as Error).message
      this.errors.set(serverId, message)
      this.deps.changed(serverId, this.connection(server))
      throw new HostError('unavailable', message)
    }
  }

  /**
   * 仅按当前活跃的浏览器 OAuth `loginId` 在宿主机本地浏览器重新打开授权页；
   * 绝不接受客户端传入任意 URL，对未知、已结束或非浏览器登录返回 `not_found`。
   */
  async openConnect(loginId: string): Promise<{ opened: boolean }> {
    const held = this.logins.get(loginId)
    if (!held || held.kind !== 'browser') {
      throw new HostError('not_found', t('marketConnect.noLogin'))
    }
    const opened = await this.tryOpenBrowser(held.url)
    return { opened }
  }

  /** 校验 http/https 后尝试通过宿主机回调打开浏览器，失败时记日志并返回 false 而不中断登录。 */
  private async tryOpenBrowser(url: string): Promise<boolean> {
    if (!this.deps.openBrowser || !isHttpUrl(url)) return false
    try {
      return (await this.deps.openBrowser(url)) === true
    } catch (error) {
      this.deps.log('warn', `Could not open sign-in URL in host browser: ${failure(error)}`)
      return false
    }
  }

  cancel(loginId: string): void {
    const held = this.logins.get(loginId)
    if (!held) return
    this.logins.delete(loginId)
    held.login.cancel()
  }

  /** Forgets a server's sign-in, here and with main; its agents lose it with their next attach. */
  disconnect(serverId: string): void {
    for (const [loginId, held] of this.logins) {
      if (held.serverId === serverId) this.cancel(loginId)
    }
    this.signs.delete(serverId)
    this.errors.delete(serverId)
    this.cleared.set(serverId, this.stamp())
    this.deps.keep(serverId, null)
    const server = this.deps.servers().find((item) => item.id === serverId)
    this.deps.changed(serverId, server ? this.connection(server) : { state: 'disconnected' })
  }

  /**
   * A token for the proxy to send: the kept one, renewed first when it expires within five
   * minutes, or kept until it expires while renewing fails on the way. Null when the server is not
   * connected, needs signing in again or has only an expired token.
   */
  async token(serverId: string): Promise<string | null> {
    const server = oauthServer(this.deps.servers().find((item) => item.id === serverId))
    const sign = server ? this.current(server) : null
    if (!sign?.tokens || sign.reconnect) return null
    const { access, expiresAt, refresh } = sign.tokens
    if (!refresh || expiresAt === undefined || expiresAt - this.now() >= RENEW_EARLY_MS) {
      return access
    }
    const renewed = await this.renewed(serverId, access)
    if (renewed !== null) return renewed
    return this.signs.get(serverId) === sign && expiresAt > this.now() ? access : null
  }

  /**
   * The server refused `used`: renews it once, or hands out the token another request renewed
   * meanwhile. Null when it cannot be renewed, which leaves the server to be connected again.
   */
  async refused(serverId: string, used: string): Promise<string | null> {
    const sign = this.signs.get(serverId)
    if (!sign?.tokens || sign.reconnect) return null
    if (sign.tokens.access !== used) return sign.tokens.access
    return this.renewed(serverId, used)
  }

  private renewed(serverId: string, used: string): Promise<string | null> {
    let running = this.renewing.get(serverId)
    if (!running) {
      running = this.renewNow(serverId, used).finally(() => this.renewing.delete(serverId))
      this.renewing.set(serverId, running)
    }
    return running
  }

  /**
   * Null when the token cannot be renewed now. Only a refusal leaves the server to be connected
   * again; a renewal that failed on the way, such as on a network or service error, keeps the
   * sign-in and is tried again after a while.
   */
  private async renewNow(serverId: string, used: string): Promise<string | null> {
    const sign = this.signs.get(serverId)
    if (!sign?.tokens) return null
    if (sign.tokens.access !== used) return sign.tokens.access
    if ((this.retryAt.get(serverId) ?? 0) > this.now()) return null
    const server = oauthServer(this.deps.servers().find((item) => item.id === serverId))
    const allowLocalFetch = server ? allowsLocalMcpFetch(server) : false
    try {
      const next = await renew(sign, this.fetcherFor(allowLocalFetch), () => this.stamp(), {
        allowLocalFetch,
      })
      if (this.signs.get(serverId) !== sign) return this.signs.get(serverId)?.tokens?.access ?? null
      this.save(serverId, next)
      return next.tokens!.access
    } catch (error) {
      if (this.signs.get(serverId) !== sign) return null
      const reason = failure(error)
      const logged = error instanceof LocalizedError ? error.log : reason
      if (error instanceof RenewalRefused) {
        this.deps.log('warn', `The token for ${serverId} could not be renewed: ${logged}`)
        this.save(serverId, { ...sign, savedAt: this.stamp(), reconnect: reason })
      } else {
        this.retryAt.set(serverId, this.now() + RENEW_RETRY_MS)
        this.deps.log('warn', `Renewing the token for ${serverId} failed; trying again: ${logged}`)
      }
      return null
    }
  }

  private follow(loginId: string, entry: ActiveLogin): void {
    const { serverId, login } = entry
    this.logins.set(loginId, entry)
    login.done.then(
      (sign) => {
        if (!this.logins.delete(loginId)) return
        this.save(serverId, { ...sign, savedAt: this.stamp() }, loginId)
      },
      (error: unknown) => {
        this.logins.delete(loginId)
        const server = this.deps.servers().find((item) => item.id === serverId)
        const connection: MarketConnection = server
          ? this.connection(server)
          : { state: 'disconnected' }
        if (isCancelled(error)) {
          this.deps.changed(serverId, connection, loginId)
          return
        }
        const message = (error as Error).message
        this.deps.log('warn', `Signing in to ${serverId} failed: ${logText(error)}`)
        this.errors.set(serverId, message)
        this.deps.changed(serverId, server ? this.connection(server) : connection, loginId, message)
      },
    )
  }

  /** Keeps a sign-in here and with main, and tells the clients. */
  private save(serverId: string, sign: SignIn, loginId?: string): void {
    this.signs.set(serverId, sign)
    this.retryAt.delete(serverId)
    this.errors.delete(serverId)
    this.cleared.delete(serverId)
    this.deps.keep(serverId, JSON.stringify(sign))
    const server = this.deps.servers().find((item) => item.id === serverId)
    if (server) this.deps.changed(serverId, this.connection(server), loginId)
  }

  /** The sign-in for the server's present address. */
  private current(server: OAuthServer): SignIn | null {
    const sign = this.signs.get(server.id)
    return sign && sign.url === server.spec.url ? sign : null
  }

  private connection(server: MarketServer): MarketConnection {
    const found = oauthServer(server)
    const sign = found ? this.current(found) : null
    if (sign?.reconnect) return { state: 'needs-reconnect', reason: sign.reconnect }
    if (sign) return { state: 'connected', account: sign.account }
    const error = this.errors.get(server.id)
    return error ? { state: 'error', message: error } : { state: 'disconnected' }
  }

  /** A time for a change, later than every change before it. */
  private stamp(): number {
    this.lastSaved = Math.max(this.now(), this.lastSaved + 1)
    return this.lastSaved
  }
}
