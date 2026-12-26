// Who is signed in to ChatGPT, read from the Codex program: `codex app-server` holds the sign-in,
// renews it and hands over the access token, which stays in memory and goes only to chatgpt.com.
// The requests follow terminal-openai-dot (MIT, Copyright (c) 2026 HanryYu),
// https://github.com/HanryYu/terminal-openai-dot/blob/main/src/cloud-auth.ts

import type { HostedSpawn } from '../../driver'
import type { Env } from '../../find-command'
import { LineRpc, LineRpcError } from '../line-rpc'
import { ExternalError, record, text, type ExternalAccountInfo, type Json } from '../types'

export const CHATGPT = 'https://chatgpt.com'

const CALL_MS = 30_000
/** A token this close to its end is renewed first. */
const RENEW_MS = 60_000
/** How long the program stays after its last use; the token is read again only near its end. */
const REST_MS = 30_000
const SIGN_IN_MS = 10 * 60_000

export interface CodexLaunch {
  command: string
  args: readonly string[]
  /** With the `CODEX_HOME` whose sign-in counts. */
  env: Env
}

export interface DotsCredentials {
  token: string
  accountId: string
  origin: string
}

export interface CodexSignInOptions {
  spawn: HostedSpawn
  launch(): Promise<CodexLaunch>
  /** Another address instead of ChatGPT's, only for development and tests. */
  origin?: string | null
}

/** When a token ends, in ms; null for one that does not say. */
export function tokenEnd(token: string): number | null {
  const part = token.split('.')[1]
  if (!part) return null
  try {
    const { exp } = record(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null
  } catch {
    return null
  }
}

/** Where the account's requests go. Anything but ChatGPT itself is refused, so no token leaks. */
export function routingOf(answer: Json, allowed: string): { accountId: string; origin: string } {
  const routing = record(record(answer.account).workspaceRouting ?? answer.workspaceRouting)
  const accountId = text(routing.chatgptAccountId)
  const url = URL.parse(text(routing.backendOrigin) ?? '')
  if (!accountId || !url) {
    throw new ExternalError('signed_out', 'Codex is not signed in with a ChatGPT account')
  }
  const whole = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password
  if (url.origin !== allowed || !whole) {
    throw new ExternalError('refused', 'The account is not at chatgpt.com')
  }
  return { accountId, origin: url.origin }
}

export class CodexSignIn {
  private rpc: Promise<LineRpc> | null = null
  private rpcStop: (() => void) | null = null
  private known: DotsCredentials | null = null
  private reading: Promise<DotsCredentials> | null = null
  private renewed: { token: string; at: number } | null = null
  private rest: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  /** The user signs in, which takes longer than the program would otherwise stay. */
  private signingIn = false

  constructor(private readonly options: CodexSignInOptions) {}

  /** Forgets the token, for one ChatGPT did not take. */
  forget(): void {
    this.known = null
  }

  credentials(): Promise<DotsCredentials> {
    const { known } = this
    const end = known ? tokenEnd(known.token) : null
    if (known && (end === null || end > Date.now() + RENEW_MS)) return Promise.resolve(known)
    this.reading ??= this.readCredentials().finally(() => (this.reading = null))
    return this.reading
  }

  async account(): Promise<ExternalAccountInfo> {
    const answer = record(await this.call('account/read', { refreshToken: false }))
    const { accountId } = routingOf(answer, this.allowed)
    const email = text(record(answer.account).email)
    return { id: accountId, name: null, email }
  }

  /** Whether the Codex program is signed in with a ChatGPT account at all. */
  async signedIn(): Promise<boolean> {
    try {
      await this.account()
      return true
    } catch (error) {
      if (error instanceof ExternalError && error.kind === 'signed_out') return false
      throw error
    }
  }

  /** Has the user sign in on the page Codex names; resolves once they have. */
  async signIn(open: (url: string) => void, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.signingIn = true
    try {
      await this.waitForSignIn(await this.start(), open, signal)
      this.known = null
    } finally {
      this.signingIn = false
      this.restLater()
    }
  }

  private async waitForSignIn(
    rpc: LineRpc,
    open: (url: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let loginId: string | null = null
    const done = new Promise<void>((resolve, reject) => {
      const off = rpc.on((method, params) => {
        if (method !== 'account/login/completed') return
        if (loginId && text(params.loginId) && params.loginId !== loginId) return
        end()
        if (params.success === true) resolve()
        else reject(new ExternalError('signed_out', text(params.error) ?? 'Not signed in'))
      })
      const timer = setTimeout(() => {
        end()
        reject(new ExternalError('signed_out', 'The sign-in was not finished in time'))
      }, SIGN_IN_MS)
      const abort = (): void => {
        end()
        if (loginId) void rpc.request('account/login/cancel', { loginId }, CALL_MS).catch(() => {})
        reject(signal.reason as Error)
      }
      const end = (): void => {
        off()
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
      }
      signal.addEventListener('abort', abort, { once: true })
      void rpc.closed.then(() => {
        end()
        reject(new ExternalError('unreachable', 'Codex stopped'))
      })
    })
    done.catch(() => {})
    const started = record(await this.call('account/login/start', { type: 'chatgpt' }))
    loginId = text(started.loginId)
    const url = URL.parse(text(started.authUrl) ?? '')
    if (url?.protocol !== 'https:' && !this.options.origin) {
      throw new ExternalError('refused', 'Codex named no page to sign in on')
    }
    signal.throwIfAborted()
    open(url!.href)
    await done
  }

  close(): void {
    this.stopped = true
    this.known = null
    this.stopProgram()
  }

  private get allowed(): string {
    return this.options.origin ?? CHATGPT
  }

  private async readCredentials(): Promise<DotsCredentials> {
    let routing = routingOf(
      record(await this.call('account/read', { refreshToken: false })),
      this.allowed,
    )
    let auth = await this.token()
    const end = tokenEnd(auth.token)
    if (end !== null && end <= Date.now() + RENEW_MS) {
      const tried = this.renewed?.token === auth.token && Date.now() - this.renewed.at < RENEW_MS
      if (auth.method === 'chatgpt' && !tried) {
        this.renewed = { token: auth.token, at: Date.now() }
        routing = routingOf(
          record(await this.call('account/read', { refreshToken: true })),
          this.allowed,
        )
        auth = await this.token()
      }
      const now = tokenEnd(auth.token)
      if (now !== null && now <= Date.now()) {
        throw new ExternalError('signed_out', 'The ChatGPT sign-in has run out')
      }
    }
    this.known = { ...routing, token: auth.token }
    return this.known
  }

  private async token(): Promise<{ method: string; token: string }> {
    const answer = record(
      await this.call('getAuthStatus', { includeToken: true, refreshToken: false }),
    )
    const method = text(answer.authMethod)
    const token = text(answer.authToken)
    if (!token || (method !== 'chatgpt' && method !== 'chatgptAuthTokens')) {
      throw new ExternalError('signed_out', 'Codex is not signed in with a ChatGPT account')
    }
    return { method, token }
  }

  private async call(method: string, params: Json): Promise<unknown> {
    const rpc = await this.start()
    try {
      return await rpc.request(method, params, CALL_MS)
    } catch (error) {
      if (error instanceof LineRpcError) throw new ExternalError('signed_out', error.message)
      throw error
    }
  }

  private start(): Promise<LineRpc> {
    if (this.stopped) return Promise.reject(new ExternalError('unreachable', 'Stopping'))
    this.restLater()
    if (this.rpc) return this.rpc
    const abort = new AbortController()
    let liveRpc: LineRpc | null = null
    const stop = (): void => {
      liveRpc?.close()
      abort.abort()
    }
    const starting = (async () => {
      const { command, args, env } = await this.options.launch()
      if (this.stopped || abort.signal.aborted) {
        throw new ExternalError('unreachable', 'Stopping')
      }
      const child = this.options.spawn({
        command,
        args: [...args, 'app-server', '--listen', 'stdio://'],
        env,
        signal: abort.signal,
      })
      const rpc = new LineRpc(child)
      liveRpc = rpc
      void rpc.closed.then(() => {
        if (this.rpc === starting) {
          this.rpc = null
          this.rpcStop = null
        }
      })
      await rpc.request(
        'initialize',
        {
          clientInfo: { name: 'kettu', title: 'Kettu', version: '1' },
          capabilities: { experimentalApi: true },
        },
        CALL_MS,
      )
      if (this.stopped || abort.signal.aborted) {
        throw new ExternalError('unreachable', 'Stopping')
      }
      rpc.notify('initialized')
      return rpc
    })().catch((error: unknown) => {
      stop()
      if (this.rpc === starting) {
        this.rpc = null
        this.rpcStop = null
      }
      throw error
    })
    this.rpc = starting
    this.rpcStop = stop
    return starting
  }

  private restLater(): void {
    if (this.rest) clearTimeout(this.rest)
    this.rest = null
    if (this.signingIn || this.stopped) return
    this.rest = setTimeout(() => this.stopProgram(), REST_MS)
    this.rest.unref()
  }

  private stopProgram(): void {
    if (this.rest) clearTimeout(this.rest)
    this.rest = null
    const stop = this.rpcStop
    this.rpc = null
    this.rpcStop = null
    stop?.()
  }
}
