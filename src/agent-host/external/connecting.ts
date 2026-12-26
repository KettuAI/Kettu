// Signing in to an account at another service: runs what the service's sign-in needs, finds out
// who signed in, and has a Bot made for the account or the one it already has signed in again.
// Each sign-in runs in a new folder, which only takes the place of the old one once it worked.

import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import type { AgentId } from '@shared/agents'
import {
  EXTERNAL_KEY_CHARS,
  type ExternalConnectFailure,
  type ExternalConnectOptions,
  type ExternalConnectPhase,
  type ExternalConnectRequest,
  type ExternalConnectState,
  type ExternalProvider,
} from '@shared/external-bots'
import { newExternalAgentId, type ExternalAccount, type ExternalAccounts } from './accounts'
import { MUSED_VERSION } from './muse/program'
import { NoBrowserError, signInToMuse } from './muse/sign-in'
import {
  ExternalError,
  externalErrorKind,
  MAIN_CONVERSATION,
  type ExternalAccountInfo,
  type ExternalClient,
} from './types'

/** How many ended sign-ins are remembered, for a client that asks late. */
const KEPT = 20
/** The service may not say who signed in the moment they did. */
const WHO_TRIES = 6
const WHO_WAIT_MS = 2500

export interface ExternalConnectingBots {
  /** The Bot of an account, null when it has none. */
  botOf(agentId: AgentId): string | null
  accountOf(botId: string): AgentId | null
  create(account: ExternalAccount, request: ExternalConnectRequest): Promise<string>
  /** The account of this Bot is signed in again. */
  renewed(botId: string): void
}

/** What a sign-in left to keep besides its folder. */
interface Signed {
  info: ExternalAccountInfo
  apiKey?: string
  ownCodex?: true
}

interface Running {
  state: ExternalConnectState
  abort: AbortController
}

class ConnectFailure extends Error {
  constructor(
    readonly reason: ExternalConnectFailure,
    message: string,
  ) {
    super(message)
  }
}

export class ExternalConnecting {
  private readonly running = new Map<string, Running>()

  constructor(
    private readonly accounts: ExternalAccounts,
    private readonly bots: ExternalConnectingBots,
    private readonly changed: (state: ExternalConnectState) => void,
    private readonly log: (message: string) => void,
  ) {}

  async options(provider: ExternalProvider): Promise<ExternalConnectOptions> {
    const { accounts } = this
    if (provider === 'muse') {
      const available = accounts.musedAvailable()
      const installed = available && (await accounts.musedInstalled())
      return { muse: { available, installed, version: MUSED_VERSION } }
    }
    if (provider === 'cue') return {}
    if (!(await accounts.hasCodex())) return { dots: { codex: 'missing', email: null } }
    const agentId = newExternalAgentId('dots')
    return accounts.signingIn(agentId, async ({ spawn }) => {
      const signIn = accounts.codexSignIn({ agentId }, spawn)
      try {
        const { email } = await signIn.account()
        return { dots: { codex: 'signed_in', email } }
      } catch (error) {
        if (externalErrorKind(error) !== 'signed_out') throw error
        return { dots: { codex: 'signed_out', email: null } }
      } finally {
        signIn.close()
      }
    })
  }

  /** Starts a sign-in and answers at once; an earlier one still under way is cancelled. */
  start(request: ExternalConnectRequest): { connectId: string } {
    for (const [id, { abort }] of this.running) {
      abort.abort()
      if (this.running.size >= KEPT) this.running.delete(id)
    }
    const connectId = randomUUID()
    const abort = new AbortController()
    const state: ExternalConnectState = { connectId, phase: 'preparing', percent: null }
    this.running.set(connectId, { state, abort })
    const tell = (phase: ExternalConnectPhase): void => this.tell(connectId, phase)
    void this.connect(request, abort.signal, tell).catch((error: unknown) => {
      if (abort.signal.aborted) return tell({ phase: 'cancelled' })
      const failure = failureOf(error, request.provider)
      // The message for another account names that account.
      const why = failure.reason === 'other_account' ? '' : `: ${failure.message}`
      this.log(`Could not sign in to ${request.provider} (${failure.reason})${why}`)
      tell({ phase: 'failed', ...failure })
    })
    return { connectId }
  }

  state(connectId: string): ExternalConnectState | null {
    return this.running.get(connectId)?.state ?? null
  }

  cancel(connectId: string): void {
    this.running.get(connectId)?.abort.abort()
  }

  close(): void {
    for (const { abort } of this.running.values()) abort.abort()
  }

  private tell(connectId: string, phase: ExternalConnectPhase): void {
    const running = this.running.get(connectId)
    if (!running) return
    running.state = { connectId, ...phase }
    this.changed(running.state)
  }

  private async connect(
    request: ExternalConnectRequest,
    signal: AbortSignal,
    tell: (phase: ExternalConnectPhase) => void,
  ): Promise<void> {
    const { accounts, bots } = this
    const { provider, botId } = request
    const again = botId === undefined ? null : accounts.get(bots.accountOf(botId))
    if (botId !== undefined && again?.provider !== provider) {
      throw new ConnectFailure('failed', 'The Bot has no such account')
    }
    const agentId = newExternalAgentId(provider)
    let kept = false
    try {
      const { info, ...sign } = await this.signIn(agentId, request, signal, tell)
      signal.throwIfAborted()
      if (again && again.accountId !== info.id) {
        throw new ConnectFailure('other_account', info.email ?? info.name ?? '')
      }
      const known = again ?? accounts.find(provider, info.id)
      const knownBot = known && bots.botOf(known.agentId)
      if (known) await accounts.renew(known, agentId, info, sign)
      if (knownBot) {
        bots.renewed(knownBot)
        return tell({ phase: again ? 'connected' : 'duplicate', botId: knownBot })
      }
      const account = known ?? (await accounts.keep(agentId, info, sign))
      kept = !known
      try {
        tell({ phase: 'connected', botId: await bots.create(account, request) })
      } catch (error) {
        await accounts.remove(account.agentId)
        throw error
      }
    } finally {
      if (!kept) await rm(accounts.folder(agentId), { recursive: true, force: true })
    }
  }

  private async signIn(
    agentId: AgentId,
    request: ExternalConnectRequest,
    signal: AbortSignal,
    tell: (phase: ExternalConnectPhase) => void,
  ): Promise<Signed> {
    const { accounts } = this
    if (request.provider === 'cue') {
      const apiKey = request.apiKey?.trim()
      if (!apiKey || apiKey.length > EXTERNAL_KEY_CHARS) {
        throw new ConnectFailure('wrong_key', 'No key was given')
      }
      tell({ phase: 'checking' })
      const client = accounts.cueClient(() => Promise.resolve(apiKey))
      return { info: await this.who(client, signal), apiKey }
    }
    if (request.provider === 'dots') return this.signInToDots(agentId, request, signal, tell)
    if (!accounts.musedAvailable()) {
      throw new ConnectFailure('not_for_computer', 'mused has no program for this computer')
    }
    const [program, browser] = await Promise.all([accounts.mused(signal), accounts.musedBrowser()])
    signal.throwIfAborted()
    const folder = accounts.folder(agentId)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    return accounts.signingIn(agentId, async (context) => {
      tell({ phase: 'waiting', url: null })
      const { env, spawn } = context
      await signInToMuse({ program, folder, env, browser, spawn, signal })
      tell({ phase: 'checking' })
      const account = {
        agentId,
        provider: request.provider,
        accountId: '',
        name: null,
        email: null,
      }
      return { info: await this.who(accounts.client(account, context), signal) }
    })
  }

  private async signInToDots(
    agentId: AgentId,
    request: ExternalConnectRequest,
    signal: AbortSignal,
    tell: (phase: ExternalConnectPhase) => void,
  ): Promise<Signed> {
    const { accounts } = this
    if (!(await accounts.hasCodex())) {
      throw new ConnectFailure('no_codex', 'Codex is not installed on this computer')
    }
    const own = request.ownSignIn ? { ownCodex: true as const } : {}
    return accounts.signingIn(agentId, async (context) => {
      if (request.ownSignIn) {
        const signIn = accounts.codexSignIn({ agentId, ...own }, context.spawn)
        try {
          await signIn.signIn((url) => tell({ phase: 'waiting', url }), signal)
        } finally {
          signIn.close()
        }
      }
      tell({ phase: 'checking' })
      const account = { agentId, provider: 'dots' as const, accountId: '', name: null, email: null }
      const info = await this.who(accounts.client({ ...account, ...own }, context), signal, true)
      return { info, ...own }
    })
  }

  /** Who signed in; `reads` also makes sure that the account has its conversation. */
  private async who(
    client: ExternalClient,
    signal: AbortSignal,
    reads = false,
  ): Promise<ExternalAccountInfo> {
    try {
      for (let tries = 1; ; tries++) {
        signal.throwIfAborted()
        try {
          const info = await client.account(signal)
          if (reads) await client.read(MAIN_CONVERSATION, 1)
          return info
        } catch (error) {
          if (externalErrorKind(error) !== 'unreachable' || tries >= WHO_TRIES) throw error
        }
        await new Promise((resolve) => setTimeout(resolve, WHO_WAIT_MS))
      }
    } finally {
      client.close()
    }
  }
}

/** Why a sign-in failed, in the words the page has for it. */
export function failureOf(
  error: unknown,
  provider: ExternalProvider,
): { reason: ExternalConnectFailure; message: string } {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof ConnectFailure) return { reason: error.reason, message }
  if (error instanceof NoBrowserError) return { reason: 'no_browser', message }
  if (error instanceof ExternalError) {
    if (error.kind === 'signed_out') {
      return { reason: provider === 'cue' ? 'wrong_key' : 'signed_out', message }
    }
    if (error.kind === 'not_found' && provider === 'dots') return { reason: 'no_dot', message }
    if (error.kind === 'unreachable' || error.kind === 'rate_limited') {
      return { reason: 'unreachable', message }
    }
  }
  return { reason: 'failed', message }
}
