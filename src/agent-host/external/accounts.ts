// The accounts at other services that external Bots stand for: who they are, where their sign-ins
// lie, and the connection each runs on. Every account has a folder of its own, so several of one
// service never share a sign-in; a key goes to the key store instead. Nothing here knows Bots
// beyond what `ExternalAccountsBots` asks.

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  EXTERNAL_NAMES,
  externalProvider,
  type ExternalConversation,
  type ExternalProvider,
  type ExternalState,
} from '@shared/external-bots'
import type { Platform } from '@shared/platform'
import type { AgentId, FromSession } from '@shared/thread'
import type { AgentDefinition } from '../catalog'
import type { HostedContext } from '../driver'
import type { Env } from '../find-command'
import { heldBack, type HarnessRule } from '../harness-manifest'
import { writeFileAtomic } from '../storage'
import { ExternalChats } from './chats'
import { ExternalConnection, type HeardSince } from './connection'
import { CueApi } from './cue/api'
import { CueClient } from './cue/client'
import { DotsClient } from './dots/client'
import type { LiveSocket } from './dots/live'
import { CodexSignIn } from './dots/sign-in'
import { defaultChromium } from './muse/browser'
import { MuseClient } from './muse/client'
import { ensureMused, MUSED_VERSION, musedInstalled, musedRunsOn } from './muse/program'
import {
  ExternalError,
  list,
  record,
  text,
  type ExternalAccountInfo,
  type ExternalClient,
} from './types'

/** How long the key store may take to be read after a start. */
const KEYS_MS = 20_000

export interface ExternalAccount {
  agentId: AgentId
  provider: ExternalProvider
  /** The service's own id of the account. */
  accountId: string
  name: string | null
  email: string | null
  /** The entry of the key store that holds its key. */
  secret?: string
  /** It signed in to ChatGPT itself instead of going by the computer's Codex. */
  ownCodex?: true
}

export interface ExternalAgents {
  addExternalAgent(agentId: AgentId, def: AgentDefinition): void
  removePluginAgent(agentId: AgentId): Promise<void>
  ensureReady(agentId: AgentId): Promise<unknown>
  sessionsChanged(agentId: AgentId): void
  stop(agentId: AgentId): Promise<void>
}

/** What the Bots say about their accounts. */
export interface ExternalAccountsBots {
  /** The conversation a session is; see `ExternalConnectionOptions.conversationOf`. */
  conversationOf(agentId: AgentId, sessionId: string): string | null | undefined
  started(agentId: AgentId, sessionId: string, conversation: string): void
  /** Opens the session the agent knows by `id`, in whose conversation something new was said. */
  wake(agentId: AgentId, id: string): void
  receives(agentId: AgentId): boolean
  changed(agentId: AgentId): void
  /** See `ExternalConnectionOptions.heard`. */
  heard(agentId: AgentId, sessionId: string, since: HeardSince): void
  sentFor(sessionId: string, text: string): FromSession | null
  onceOnly(sessionId: string): boolean
}

export interface ExternalAccountsDeps {
  /** `<userData>/external`. */
  root: string
  platform: Platform
  arch: string
  agents: ExternalAgents
  bots: ExternalAccountsBots
  /** Kettu's own requests, through the user's proxy. */
  fetch: typeof globalThis.fetch
  /** Public-host-only fetch for unauthenticated attachment downloads (defaults to `fetch`). */
  fileFetch?: typeof globalThis.fetch
  socket(url: string): Promise<LiveSocket>
  env(): Env
  secrets: {
    /** The store is read after the host started; nothing in it is known before. */
    loaded(): boolean
    get(id: string): Record<string, string> | null
    set(id: string, values: Record<string, string> | null): Promise<void>
  }
  /** The computer's Codex, whose ChatGPT sign-in an account at dots goes by; null without one. */
  codex(): Promise<{ program: string; env: Env } | null>
  /** What the signed manifest says about the mused version this Kettu runs. */
  musedRule(): HarnessRule | null
  /** Stand-ins for the services, only for development. */
  fake?: { mused?: string; codex?: string; server?: string }
  log(level: 'info' | 'warn', message: string): void
}

interface Running {
  client: ExternalClient
  connection: ExternalConnection
}

export const newExternalAgentId = (provider: ExternalProvider): AgentId =>
  `external~${provider}-${randomBytes(6).toString('hex')}`

/** An id as the key store of the Bots' channels takes it. */
const newSecretId = (): string => `bcc_${randomBytes(9).toString('hex')}`

export class ExternalAccounts {
  private readonly accounts = new Map<AgentId, ExternalAccount>()
  private readonly running = new Map<AgentId, Running>()
  private readonly states = new Map<AgentId, { state: ExternalState; detail: string | null }>()
  /** When a connection that is over last heard from its service. */
  private readonly synced = new Map<AgentId, number>()
  private saving: Promise<void> = Promise.resolve()

  constructor(private readonly deps: ExternalAccountsDeps) {}

  /** Reads the accounts and lists the agents their Bots run on, before any session needs one. */
  async load(): Promise<void> {
    let saved: unknown
    try {
      saved = JSON.parse(await readFile(this.file, 'utf8'))
    } catch {
      return
    }
    for (const item of list(record(saved).accounts)) {
      const agentId = text(item.agentId)
      const provider = agentId ? externalProvider(agentId as AgentId) : null
      const accountId = text(item.accountId)
      if (!agentId || !provider || !accountId) continue
      const secret = text(item.secret)
      const account: ExternalAccount = {
        agentId: agentId as AgentId,
        provider,
        accountId,
        name: text(item.name),
        email: text(item.email),
        ...(secret ? { secret } : {}),
        ...(item.ownCodex === true ? { ownCodex: true as const } : {}),
      }
      this.accounts.set(account.agentId, account)
      this.list(account)
    }
  }

  /** Starts the connections that listen, so that what is said over there arrives by itself. */
  listen(): void {
    for (const agentId of this.accounts.keys()) this.listenTo(agentId)
  }

  has(agentId: AgentId): boolean {
    return this.accounts.has(agentId)
  }

  get(agentId: AgentId | null): ExternalAccount | null {
    return (agentId && this.accounts.get(agentId)) || null
  }

  find(provider: ExternalProvider, accountId: string): ExternalAccount | null {
    const all = [...this.accounts.values()]
    return all.find((one) => one.provider === provider && one.accountId === accountId) ?? null
  }

  state(agentId: AgentId): { state: ExternalState; detail: string | null } {
    if (!this.accounts.has(agentId)) return { state: 'signed_out', detail: null }
    return this.states.get(agentId) ?? { state: 'ready', detail: null }
  }

  /** When the service last answered, null while it has not since Kettu started. */
  syncedAt(agentId: AgentId): number | null {
    return this.running.get(agentId)?.connection.reachedAt ?? this.synced.get(agentId) ?? null
  }

  async conversations(agentId: AgentId): Promise<ExternalConversation[]> {
    return (await this.ready(agentId)).connection.conversations()
  }

  /** The session the agent knows by `id` is open now, so its conversation can be read. */
  refresh(agentId: AgentId, id?: string): void {
    const connection = this.running.get(agentId)?.connection
    if (id) connection?.refresh(id)
    else connection?.retry()
  }

  /** Tries again now, also when the connection does not run. */
  async retry(agentId: AgentId): Promise<void> {
    const running = await this.ready(agentId)
    running.connection.retry()
  }

  /** The user turned what arrives by itself on or off. */
  receivesChanged(agentId: AgentId): void {
    this.deps.agents.sessionsChanged(agentId)
    this.listenTo(agentId)
  }

  /** Forgets the account and its sign-in; at the service nothing changes. */
  async remove(agentId: AgentId): Promise<void> {
    const account = this.accounts.get(agentId)
    this.accounts.delete(agentId)
    this.states.delete(agentId)
    this.synced.delete(agentId)
    await this.deps.agents.removePluginAgent(agentId)
    if (account?.secret) await this.deps.secrets.set(account.secret, null)
    await rm(this.folder(agentId), { recursive: true, force: true })
    await this.save()
  }

  // Signing in.

  folder(agentId: AgentId): string {
    return path.join(this.deps.root, agentId.replace('external~', ''))
  }

  musedInstalled(): Promise<boolean> {
    if (this.deps.fake?.mused) return Promise.resolve(true)
    return musedInstalled(this.musedOptions).then((program) => program !== null)
  }

  musedAvailable(): boolean {
    if (this.deps.fake?.mused) return true
    const { platform, arch } = this.deps
    return musedRunsOn(platform, arch) && !heldBack(this.deps.musedRule(), MUSED_VERSION)
  }

  mused(signal?: AbortSignal): Promise<string> {
    if (this.deps.fake?.mused) return Promise.resolve(this.deps.fake.mused)
    if (heldBack(this.deps.musedRule(), MUSED_VERSION)) {
      const why = 'This connection to Muse was withdrawn because it no longer works. Update Kettu.'
      return Promise.reject(new ExternalError('unreachable', why))
    }
    return ensureMused({ ...this.musedOptions, ...(signal ? { signal } : {}) })
  }

  /** The user's default browser when mused can open its sign-in there. */
  musedBrowser(): Promise<string | null> {
    const { platform, env } = this.deps
    return defaultChromium({ platform, env: env(), home: homedir() })
  }

  async hasCodex(): Promise<boolean> {
    return this.deps.fake?.codex !== undefined || (await this.deps.codex()) !== null
  }

  codexSignIn(
    account: Pick<ExternalAccount, 'agentId' | 'ownCodex'>,
    spawn: HostedContext['spawn'],
  ): CodexSignIn {
    return new CodexSignIn({
      spawn,
      origin: this.deps.fake?.server ?? null,
      launch: async () => {
        const codex = await this.deps.codex()
        const program = this.deps.fake?.codex ?? codex?.program
        if (!program) throw new ExternalError('refused', 'Codex is not installed on this computer')
        const env = codex?.env ?? this.deps.env()
        if (!account.ownCodex) return { command: program, args: [], env }
        const home = path.join(this.folder(account.agentId), 'codex')
        await mkdir(home, { recursive: true, mode: 0o700 })
        // Its own sign-in, never the key or token the user's Codex goes by.
        const own: Env = { ...env, CODEX_HOME: home }
        delete own.OPENAI_API_KEY
        delete own.CODEX_ACCESS_TOKEN
        return { command: program, args: [], env: own }
      },
    })
  }

  client(account: ExternalAccount, context: Pick<HostedContext, 'env' | 'spawn'>): ExternalClient {
    const { fetch, fake, socket } = this.deps
    const { provider, secret } = account
    if (provider === 'cue') return this.cueClient(() => this.keyOf(secret))
    if (provider === 'dots') {
      const signIn = this.codexSignIn(account, context.spawn)
      return new DotsClient({ signIn, fetch, socket, origin: fake?.server ?? null })
    }
    return new MuseClient({
      folder: this.folder(account.agentId),
      env: context.env,
      spawn: context.spawn,
      program: (signal) => this.mused(signal),
    })
  }

  cueClient(key: () => Promise<string | null>): CueClient {
    const { fetch, fileFetch, fake } = this.deps
    return new CueClient(new CueApi({ key, fetch, base: fake?.server ?? null }), fileFetch ?? fetch)
  }

  /**
   * Runs `use` with what spawns processes for an account that is only being signed in to, so that
   * they are recorded and stopped as an agent's are.
   */
  async signingIn<T>(agentId: AgentId, use: (context: HostedContext) => Promise<T>): Promise<T> {
    let given: ((context: HostedContext) => void) | undefined
    const context = new Promise<HostedContext>((resolve) => (given = resolve))
    const { agents } = this.deps
    agents.addExternalAgent(
      agentId,
      this.definition(agentId, (own) => {
        given?.(own)
        return this.idle()
      }),
    )
    try {
      await agents.ensureReady(agentId)
      return await use(await context)
    } finally {
      await agents.removePluginAgent(agentId)
    }
  }

  /** Keeps an account just signed in to; its folder holds the sign-in already. */
  async keep(
    agentId: AgentId,
    info: ExternalAccountInfo,
    sign: { apiKey?: string; ownCodex?: true },
  ): Promise<ExternalAccount> {
    const secret = sign.apiKey ? newSecretId() : null
    if (secret) await this.deps.secrets.set(secret, { apiKey: sign.apiKey! })
    const account: ExternalAccount = {
      agentId,
      provider: externalProvider(agentId)!,
      accountId: info.id,
      name: info.name,
      email: info.email,
      ...(secret ? { secret } : {}),
      ...(sign.ownCodex ? { ownCodex: true as const } : {}),
    }
    this.accounts.set(agentId, account)
    await this.save()
    this.list(account)
    return account
  }

  /** Puts the sign-in made as `from` in place of the one `account` had. */
  async renew(
    account: ExternalAccount,
    from: AgentId,
    info: ExternalAccountInfo,
    sign: { apiKey?: string; ownCodex?: true },
  ): Promise<void> {
    const { agents, secrets } = this.deps
    await agents.stop(account.agentId)
    this.running.delete(account.agentId)
    const next: ExternalAccount = { ...account, name: info.name, email: info.email }
    delete next.ownCodex
    if (sign.apiKey) {
      next.secret ??= newSecretId()
      await secrets.set(next.secret, { apiKey: sign.apiKey })
    }
    if (sign.ownCodex) next.ownCodex = true
    for (const part of account.provider === 'muse' ? ['config'] : sign.ownCodex ? ['codex'] : []) {
      const to = path.join(this.folder(account.agentId), part)
      await rm(to, { recursive: true, force: true })
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 })
      await rename(path.join(this.folder(from), part), to)
    }
    this.accounts.set(account.agentId, next)
    await this.save()
    this.tell(account.agentId, 'ready', null)
    void this.retry(account.agentId).catch(() => {})
  }

  private async keyOf(secret: string | undefined): Promise<string | null> {
    if (!secret) return null
    const { secrets } = this.deps
    for (let waited = 0; !secrets.loaded(); waited += 200) {
      if (waited > KEYS_MS) throw new ExternalError('unreachable', 'The keys are not read yet')
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return secrets.get(secret)?.apiKey ?? null
  }

  private get file(): string {
    return path.join(this.deps.root, 'accounts.json')
  }

  private get musedOptions() {
    const { fetch, platform, arch } = this.deps
    return {
      root: path.join(this.deps.root, 'programs'),
      platform,
      arch,
      env: this.deps.env(),
      fetch,
    }
  }

  private save(): Promise<void> {
    const write = async (): Promise<void> => {
      await mkdir(this.deps.root, { recursive: true, mode: 0o700 })
      const accounts = [...this.accounts.values()]
      await writeFileAtomic(this.file, JSON.stringify({ version: 1, accounts }, null, 2))
    }
    const next = this.saving.then(write, write)
    this.saving = next.catch(() => {})
    return next
  }

  private list(account: ExternalAccount): void {
    const { agentId } = account
    this.deps.agents.addExternalAgent(
      agentId,
      this.definition(agentId, (context) => this.connect(agentId, context)),
    )
  }

  private definition(
    agentId: AgentId,
    connect: (context: HostedContext) => ExternalConnection,
  ): AgentDefinition {
    const { bots } = this.deps
    return {
      id: 'external',
      name: EXTERNAL_NAMES[externalProvider(agentId)!],
      registryId: '',
      protocol: 'external',
      external: {
        connect,
        keepRunning: () => this.accounts.has(agentId) && bots.receives(agentId),
      },
      launch: { kind: 'binary', command: '', args: [] },
      install: { hint: 'detect.hint.pluginAgent', url: '' },
    }
  }

  private connect(agentId: AgentId, context: HostedContext): ExternalConnection {
    const account = this.accounts.get(agentId)
    if (!account) throw new Error('The account is gone')
    const { bots, log } = this.deps
    const chats = new ExternalChats(
      path.join(this.folder(agentId), 'chats.json'),
      Date.now,
      (message) => log('warn', message),
    )
    const client = this.client(account, context)
    const connection = new ExternalConnection({
      client,
      chats,
      loaded: chats.load(),
      hooks: context.hooks,
      accountId: account.accountId,
      conversationOf: (sessionId) => bots.conversationOf(agentId, sessionId),
      started: (sessionId, conversation) => bots.started(agentId, sessionId, conversation),
      wake: (id) => bots.wake(agentId, id),
      state: (state, detail) => this.tell(agentId, state, detail),
      receives: () => bots.receives(agentId),
      heard: (sessionId, since) => bots.heard(agentId, sessionId, since),
      sentFor: (sessionId, text) => bots.sentFor(sessionId, text),
      onceOnly: (sessionId) => bots.onceOnly(sessionId),
    })
    const running = { client, connection }
    this.running.set(agentId, running)
    void connection.closed.then(() => {
      if (connection.reachedAt !== null) this.synced.set(agentId, connection.reachedAt)
      if (this.running.get(agentId) === running) this.running.delete(agentId)
    })
    return connection
  }

  /** A connection that does nothing, for as long as the account is only being signed in to. */
  private idle(): ExternalConnection {
    const nobody = (): Promise<never> => Promise.reject(new ExternalError('refused', 'Signing in'))
    const chats = new ExternalChats('', Date.now, () => {})
    return new ExternalConnection({
      client: {
        provider: 'muse',
        abilities: {
          conversations: false,
          newConversation: false,
          images: false,
          approvals: false,
          cancel: false,
        },
        turnPollMs: 1_000_000,
        idlePollMs: 1_000_000,
        account: nobody,
        conversations: nobody,
        read: nobody,
        send: nobody,
        close: () => {},
      },
      chats,
      hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      accountId: null,
      conversationOf: () => undefined,
      started: () => {},
      wake: () => {},
      state: () => {},
      receives: () => false,
    })
  }

  private async ready(agentId: AgentId): Promise<Running> {
    if (!this.accounts.has(agentId)) {
      throw new ExternalError('signed_out', 'The account is no longer connected')
    }
    await this.deps.agents.ensureReady(agentId)
    const running = this.running.get(agentId)
    if (!running) throw new ExternalError('unreachable', 'The connection stopped')
    return running
  }

  private listenTo(agentId: AgentId): void {
    if (!this.accounts.has(agentId) || !this.deps.bots.receives(agentId)) return
    this.deps.agents.ensureReady(agentId).catch((error: unknown) => {
      this.deps.log('warn', `Could not connect to ${agentId}: ${(error as Error).message}`)
    })
  }

  private tell(agentId: AgentId, state: ExternalState, detail: string | null): void {
    const known = this.states.get(agentId)
    this.states.set(agentId, { state, detail })
    if (known?.state !== state || known.detail !== detail) this.deps.bots.changed(agentId)
  }
}
