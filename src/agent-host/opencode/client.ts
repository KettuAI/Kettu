// Drives the user's own OpenCode CLI for its providers, accounts and usage. Every side effect first
// checks the provider and credential against OpenCode's own list, and a key travels on stdin only.

import { randomBytes } from 'node:crypto'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentProvider, AgentProviderAction } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from '../adapter-install'
import { getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import { fetchThrough } from '../network'
import { sleepWithAbort } from '../spawn-retry'
import {
  failedUsage,
  hasUsageEndpoint,
  mapNativeUsage,
  readProviderUsage,
  unsupportedUsage,
  type ProviderUsage,
  type UsageQuery,
} from './provider-usage'
import { ServerError, type RunningServer, type ServerApi } from './server'

const READ_TIMEOUT = 30_000
const ACTION_TIMEOUT = 30_000
const EXIT_GRACE_MS = 100
const SESSION_ID = /^ses_[A-Za-z0-9]+$/
const MESSAGE_ID = /^msg_[A-Za-z0-9_]+$/
// OpenCode's cursors are base64url.
const CURSOR = /^[A-Za-z0-9_-]{1,1024}$/

interface Integration {
  id: string
  name: string
  methods: unknown[]
  connections: unknown[]
}

interface StoredCredential {
  integrationID: string
  type: string
  key: string | null
  access: string | null
  active: boolean
  orgID: string | null
  officialServer: boolean
}

type Answer = { kind: 'ok'; value: unknown } | { kind: 'missing' } | { kind: 'error' }

type KeyChoice = { kind: 'key'; key: string } | { kind: 'unsupported' } | { kind: 'error' }

export interface OpenCodeClientOptions {
  program: string
  env: Env
  platform: Platform
  /** A cancelled request must not start another CLI process. */
  signal?: AbortSignal
  /** Read on each request, as the private server can stop or restart between calls. */
  api?: Pick<ServerApi, 'request'>
  /** A checked OpenCode version can serve the whole operation in one private process. */
  startServer?(): Promise<RunningServer>
  onStartError?(): void
  runProgram?(options: ProgramOptions): Promise<ProgramRun>
  /** Injected by tests; the host's goes through the proxy `env` names. */
  fetch?: typeof globalThis.fetch
  now?(): number
  /** Where the CLI runs; the user's home directory by default. */
  cwd?: string
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function list(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function failed(run: ProgramRun): boolean {
  return (
    run.error !== undefined || run.timedOut || run.aborted || run.code === null || run.code !== 0
  )
}

function integrationOf(value: unknown): Integration | null {
  const row = record(value)
  const id = text(row?.id)
  if (!id) return null
  return {
    id,
    name: text(row?.name) ?? id,
    methods: list(row?.methods) ?? [],
    connections: list(row?.connections) ?? [],
  }
}

function payloadOf(value: unknown): unknown {
  const root = record(value)
  return root && 'data' in root ? root.data : value
}

const CONSOLE_DEFAULT = 'https://opencode.ai/console'

/** Whether a credential belongs to the official Console, never a custom server, before any secret is sent. */
function officialConsole(metadata: Record<string, unknown> | null): boolean {
  const server = (text(metadata?.server) ?? CONSOLE_DEFAULT).replace(
    /^https:\/\/console\.opencode\.ai(?=\/|$)/,
    CONSOLE_DEFAULT,
  )
  try {
    return new URL(server).origin === 'https://opencode.ai'
  } catch {
    return false
  }
}

function methodLabel(method: Record<string, unknown>): AgentProvider['methods'][number] | null {
  const type = text(method.type)
  switch (type) {
    case 'key':
      return { type: 'key', label: text(method.label) ?? 'API key' }
    case 'oauth':
      return { type: 'oauth', label: text(method.label) ?? 'Sign in' }
    case 'command':
      return { type: 'command', label: text(method.label) ?? 'Sign in' }
    case 'external':
      return { type: 'external', label: text(method.label) ?? 'External account' }
    case 'env': {
      const names = (list(method.names) ?? []).filter((name): name is string => text(name) !== null)
      return { type: 'env', label: names.join(', ') || 'Environment' }
    }
    default:
      return null
  }
}

function accountOf(
  connection: Record<string, unknown>,
  integrationID: string,
  saved: Map<string, StoredCredential> | null,
): AgentProvider['accounts'][number] | null {
  const status = record(connection.status)
  const needsAuth = text(status?.status) === 'needs_auth'
  if (connection.type === 'credential') {
    const id = text(connection.id)
    const method = text(connection.method)
    if (!id || (method !== 'key' && method !== 'oauth' && method !== 'external')) return null
    const stored = saved?.get(id)
    const active = stored && stored.integrationID === integrationID ? { active: stored.active } : {}
    return { id, label: text(connection.label) ?? 'Account', method, needsAuth, ...active }
  }
  if (connection.type === 'env') {
    const name = text(connection.name)
    if (!name) return null
    return { id: null, label: name, method: 'env', needsAuth }
  }
  return null
}

function providerOf(
  integration: Integration,
  usage: ProviderUsage | null,
  saved: Map<string, StoredCredential> | null,
): AgentProvider {
  const methods: AgentProvider['methods'] = []
  for (const item of integration.methods) {
    const method = record(item)
    const mapped = method ? methodLabel(method) : null
    if (mapped) methods.push(mapped)
  }
  const accounts: AgentProvider['accounts'] = []
  for (const item of integration.connections) {
    const connection = record(item)
    const mapped = connection ? accountOf(connection, integration.id, saved) : null
    if (mapped) accounts.push(mapped)
  }
  return {
    id: integration.id,
    name: integration.name,
    methods,
    accounts,
    loginCommand: '',
    usage,
  }
}

export class OpenCodeClient {
  private readonly run: (options: ProgramOptions) => Promise<ProgramRun>
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  private readonly cwd: string

  constructor(private readonly options: OpenCodeClientOptions) {
    this.run = options.runProgram ?? runProgram
    this.fetchImpl = options.fetch ?? fetchThrough(() => options.env, options.platform)
    this.now = options.now ?? Date.now
    this.cwd = options.cwd ?? os.homedir()
  }

  get cancelled(): boolean {
    return this.options.signal?.aborted ?? false
  }

  /**
   * A page of a session's messages, newest first: the first page, or the one before `cursor`.
   * Null when OpenCode cannot answer.
   */
  async messages(
    sessionId: string,
    cursor: string | null,
  ): Promise<{ messages: unknown[]; next: string | null } | null> {
    if (!SESSION_ID.test(sessionId) || (cursor !== null && !CURSOR.test(cursor))) return null
    const query = cursor === null ? '' : `?cursor=${cursor}`
    const answer = await this.request('GET', `/api/session/${sessionId}/message${query}`)
    if (answer.kind !== 'ok') return null
    const page = record(answer.value)
    if (!Array.isArray(page?.data)) return null
    return { messages: page.data, next: text(record(page.cursor)?.next) }
  }

  /** One message of a session whole; null when OpenCode cannot answer. */
  async message(sessionId: string, messageId: string): Promise<unknown> {
    if (!SESSION_ID.test(sessionId) || !MESSAGE_ID.test(messageId)) return null
    const answer = await this.request('GET', `/api/session/${sessionId}/message/${messageId}`)
    return answer.kind === 'ok' ? (record(answer.value)?.data ?? null) : null
  }

  /** A session with its totals; null when OpenCode cannot answer. */
  async session(sessionId: string): Promise<Record<string, unknown> | null> {
    if (!SESSION_ID.test(sessionId)) return null
    const answer = await this.request('GET', `/api/session/${sessionId}`)
    return answer.kind === 'ok' ? record(record(answer.value)?.data) : null
  }

  private async withAccountServer<T>(use: (client: OpenCodeClient) => Promise<T>): Promise<T> {
    this.options.signal?.throwIfAborted()
    if (this.options.api || !this.options.startServer) return use(this)
    const server = await this.options.startServer().catch(() => {
      if (!this.options.signal?.aborted) this.options.onStartError?.()
      return null
    })
    try {
      this.options.signal?.throwIfAborted()
      if (!server) return use(this)
      const options: OpenCodeClientOptions = { ...this.options, api: server.api }
      void server.exited.then(() => {
        options.api = undefined
      })
      return await use(new OpenCodeClient(options))
    } finally {
      server?.stop()
    }
  }

  async providers(): Promise<AgentProvider[]> {
    const { integrations, usage, credentials } = await this.withAccountServer(async (client) => {
      const integrations = (await client.listIntegrations()).filter(
        (integration) => !integration.id.startsWith('kettu_'),
      )
      return { integrations, ...(await client.prepareUsage(integrations, this.now())) }
    })
    // Only local reads need OpenCode. Release a temporary server before waiting on vendors.
    this.options.signal?.throwIfAborted()
    return Promise.all(
      integrations.map(async (integration) => {
        const entry = usage.get(integration.id)
        const result = entry && 'providerId' in entry ? await readProviderUsage(entry) : entry
        return providerOf(integration, result ?? null, credentials)
      }),
    )
  }

  action(input: Omit<AgentProviderAction, 'agentId'>): Promise<void> {
    return this.withAccountServer((client) => client.act(input))
  }

  private async act(input: Omit<AgentProviderAction, 'agentId'>): Promise<void> {
    const providerId = typeof input.providerId === 'string' ? input.providerId : ''
    if (!providerId) throw new Error(t('opencode.account.unknownProvider'))
    const integrations = await this.listIntegrations()
    const provider = integrations.find((integration) => integration.id === providerId)
    if (!provider) throw new Error(t('opencode.account.unknownProvider'))

    if (input.action === 'set-key') {
      await this.setKey(provider, input.key)
      return
    }
    const credentialId = this.credentialId(input.credentialId)
    this.assertOwned(provider, credentialId)
    const path = `/api/credential/${encodeURIComponent(credentialId)}`
    if (input.action === 'logout') {
      const answer = await this.request('DELETE', path)
      if (answer.kind !== 'ok') throw new Error(t('opencode.account.removeFailed'))
      return
    }
    if (input.action !== 'activate') throw new Error(t('opencode.account.unknownAction'))
    const answer = await this.request('POST', `${path}/activate`)
    if (answer.kind !== 'ok') throw new Error(t('opencode.account.activateFailed'))
  }

  private credentialId(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(t('opencode.account.credentialRequired'))
    }
    return value
  }

  private assertOwned(provider: Integration, credentialId: string): void {
    const owned = provider.connections.some((item) => {
      const connection = record(item)
      return connection?.type === 'credential' && connection.id === credentialId
    })
    if (!owned) throw new Error(t('opencode.account.wrongProvider'))
  }

  private async setKey(provider: Integration, value: unknown): Promise<void> {
    const key = typeof value === 'string' ? value : ''
    if (key.trim() === '') throw new Error(t('opencode.account.keyRequired'))
    const hasKey = provider.methods.some((item) => record(item)?.type === 'key')
    if (!hasKey) throw new Error(t('opencode.account.noKeySignIn'))

    const id = `cred_${randomBytes(12).toString('hex')}`
    const entry = [
      {
        id,
        integrationID: provider.id,
        label: provider.name,
        active: true,
        value: { type: 'key', key },
      },
    ]
    const imported = await this.runTool(['auth', 'import'], JSON.stringify(entry), ACTION_TIMEOUT)
    if (failed(imported)) throw new Error(t('opencode.account.saveKeyFailed'))
    const activated = await this.request(
      'POST',
      `/api/credential/${encodeURIComponent(id)}/activate`,
    )
    if (activated.kind !== 'ok') {
      throw new Error(t('opencode.account.keySavedNotActivated'))
    }
  }

  private async listIntegrations(): Promise<Integration[]> {
    // A cold server can answer before it activates even the built-in integrations. Give
    // that same process time to finish instead of clearing the user's saved accounts.
    for (const wait of [0, 100, 200, 400, 800, 1600, 2000]) {
      if (wait) await delay(wait, undefined, { signal: this.options.signal })
      const answer = await this.request('GET', '/api/integration')
      if (answer.kind !== 'ok') break
      const data = list(payloadOf(answer.value))
      if (!data) break
      if (data.length === 0) {
        if (this.options.api) continue
        // A one-shot CLI starts cold again, including when its version probe timed out.
        break
      }
      return data
        .map(integrationOf)
        .filter((integration): integration is Integration => integration !== null)
    }
    throw new Error(t('opencode.account.listFailed'))
  }

  private async prepareUsage(
    integrations: Integration[],
    now: number,
  ): Promise<{
    usage: Map<string, ProviderUsage | UsageQuery>
    credentials: Map<string, StoredCredential> | null
  }> {
    const usage = new Map<string, ProviderUsage | UsageQuery>()
    let credentials: Map<string, StoredCredential> | null = null
    let unavailable = false
    let loading: Promise<void> | null = null
    const load = async (): Promise<boolean> => {
      if (credentials) return true
      if (unavailable) return false
      loading ??= this.listCredentials()
        .then((saved) => {
          credentials = saved
        })
        .catch(() => {
          unavailable = true
        })
      await loading
      return credentials !== null
    }

    const opencode = integrations.find(
      (integration) => integration.id === 'opencode' && integration.connections.length > 0,
    )
    const opencodeUsage = opencode
      ? this.openCodeUsage(opencode, now, load, () => credentials)
      : null

    const candidates: Integration[] = []
    for (const integration of integrations) {
      if (integration.connections.length === 0 || integration.id === 'opencode') continue
      if (hasUsageEndpoint(integration.id)) candidates.push(integration)
      else usage.set(integration.id, unsupportedUsage(now))
    }
    if (candidates.some(hasCredential)) await load()
    for (const integration of candidates) {
      const choice = this.keyFor(integration, credentials, unavailable)
      if (choice.kind === 'error') usage.set(integration.id, failedUsage(now))
      else if (choice.kind === 'unsupported') usage.set(integration.id, unsupportedUsage(now))
      else {
        usage.set(integration.id, {
          providerId: integration.id,
          key: choice.key,
          now,
          fetch: this.fetchImpl,
          signal: this.options.signal,
        })
      }
    }
    if (opencodeUsage) usage.set('opencode', await opencodeUsage)
    return { usage, credentials }
  }

  /**
   * OpenCode 2.0.32 has no usage route, and OpenCode 2.5+ returns `{ data: null }` from
   * `/api/experimental/usage/limits` when only an API key (not Console OAuth) is configured.
   * In either case, fall back to the official Go usage endpoint so API-key-only Go plans still
   * report quota. 403 means no Go plan, not a failure; 401 and other answers are read as
   * failures. A custom Console server is never sent to the official origin.
   */
  private async openCodeUsage(
    integration: Integration,
    now: number,
    load: () => Promise<boolean>,
    saved: () => Map<string, StoredCredential> | null,
  ): Promise<ProviderUsage | UsageQuery> {
    const answer = await this.request('GET', '/api/experimental/usage/limits')
    let nativeFallback: ProviderUsage | null = null
    if (answer.kind === 'ok') {
      const native = mapNativeUsage(payloadOf(answer.value), now)
      if (
        native.state === 'error' ||
        (native.state === 'ready' && (native.limits.length > 0 || native.balances.length > 0))
      ) {
        return native
      }
      nativeFallback = native
    } else if (answer.kind !== 'missing') {
      return failedUsage(now)
    }
    if (hasCredential(integration) && !(await load())) {
      return nativeFallback?.state === 'ready' ? nativeFallback : failedUsage(now)
    }
    const access = this.goAccess(integration, saved())
    if (!access) return nativeFallback ?? unsupportedUsage(now)
    return {
      providerId: 'opencode-go',
      key: access.token,
      now,
      fetch: this.fetchImpl,
      signal: this.options.signal,
      ...(access.orgID ? { headers: { 'x-opencode-org-id': access.orgID } } : {}),
      forbidden: 'unsupported',
    }
  }

  private goAccess(
    integration: Integration,
    saved: Map<string, StoredCredential> | null,
  ): { token: string; orgID: string | null } | null {
    const active = this.selectedCredential(integration, saved)
    if (active) {
      if (!active.officialServer) return null
      if (active.type === 'key') {
        return active.key ? { token: active.key, orgID: active.orgID } : null
      }
      if (active.type === 'oauth') {
        return active.access && active.orgID ? { token: active.access, orgID: active.orgID } : null
      }
      return null
    }
    for (const item of integration.connections) {
      const connection = record(item)
      if (connection?.type !== 'env') continue
      const name = text(connection.name)
      if (!name) continue
      const value = getEnv(this.options.env, name, this.options.platform)
      if (value) return { token: value, orgID: null }
    }
    return null
  }

  /** A stored active flag wins; without one, OpenCode's connections are already active-first. */
  private selectedCredential(
    integration: Integration,
    saved: Map<string, StoredCredential> | null,
  ): StoredCredential | null {
    if (!saved) return null
    const stored: StoredCredential[] = []
    for (const item of integration.connections) {
      const connection = record(item)
      if (connection?.type !== 'credential') continue
      const id = text(connection.id)
      if (!id) continue
      const credential = saved.get(id)
      if (credential && credential.integrationID === integration.id) stored.push(credential)
    }
    return stored.find((credential) => credential.active) ?? stored[0] ?? null
  }

  private keyFor(
    integration: Integration,
    saved: Map<string, StoredCredential> | null,
    unavailable: boolean,
  ): KeyChoice {
    const active = this.selectedCredential(integration, saved)
    if (active) {
      if (active.type !== 'key' || !active.key) return { kind: 'unsupported' }
      return { kind: 'key', key: active.key }
    }
    if (saved === null && unavailable && hasCredential(integration)) {
      return { kind: 'error' }
    }
    for (const item of integration.connections) {
      const connection = record(item)
      if (connection?.type !== 'env') continue
      const name = text(connection.name)
      if (!name) continue
      const value = getEnv(this.options.env, name, this.options.platform)
      if (value) return { kind: 'key', key: value }
    }
    return { kind: 'unsupported' }
  }

  private async listCredentials(): Promise<Map<string, StoredCredential>> {
    const answer = await this.request('GET', '/api/credential')
    if (answer.kind !== 'ok') throw new Error(t('opencode.account.readCredentialsFailed'))
    const root = record(answer.value)
    const data = root ? list(root.data) : list(answer.value)
    if (!data) throw new Error(t('opencode.account.readCredentialsFailed'))
    const credentials = new Map<string, StoredCredential>()
    for (const item of data) {
      const row = record(item)
      const id = text(row?.id)
      const integrationID = text(row?.integrationID)
      const value = record(row?.value)
      const type = text(value?.type)
      if (!id || !integrationID || !type) continue
      const metadata = record(value?.metadata)
      credentials.set(id, {
        integrationID,
        type,
        key: type === 'key' ? text(value?.key) : null,
        access: type === 'oauth' ? text(value?.access) : null,
        active: row?.active === true,
        orgID: text(metadata?.orgID),
        officialServer: officialConsole(metadata),
      })
    }
    return credentials
  }

  private async request(method: 'GET' | 'POST' | 'DELETE', path: string): Promise<Answer> {
    const { signal } = this.options
    if (signal?.aborted) return { kind: 'error' }
    const timeoutMs = method === 'GET' ? READ_TIMEOUT : ACTION_TIMEOUT
    const api = this.options.api
    if (api) {
      try {
        const timeout = AbortSignal.timeout(timeoutMs)
        const value = await api.request(
          method,
          path,
          undefined,
          signal ? AbortSignal.any([signal, timeout]) : timeout,
        )
        return { kind: 'ok', value }
      } catch (error) {
        if (error instanceof ServerError) {
          return { kind: error.status === 404 ? 'missing' : 'error' }
        }
        // Retry only a read whose server went away. A lost response can hide a completed write.
        if (method !== 'GET' || signal?.aborted) return { kind: 'error' }
        // A socket can close just before the child reports its exit.
        if (error instanceof TypeError && this.options.api === api) {
          await sleepWithAbort(EXIT_GRACE_MS, signal)
        }
        if (signal?.aborted || this.options.api === api) return { kind: 'error' }
      }
    }
    const run = await this.runTool(['api', method.toLowerCase(), path], undefined, timeoutMs)
    if (run.error !== undefined || run.timedOut || run.aborted) return { kind: 'error' }
    if (run.code !== 0) {
      return /HTTP 404\b/.test(run.output.toString()) ? { kind: 'missing' } : { kind: 'error' }
    }
    if (method !== 'GET') return { kind: 'ok', value: undefined }
    try {
      return { kind: 'ok', value: JSON.parse(run.stdout.replace(/^\uFEFF/, '')) as unknown }
    } catch {
      return { kind: 'error' }
    }
  }

  private runTool(
    args: string[],
    input: string | undefined,
    timeoutMs: number,
  ): Promise<ProgramRun> {
    this.options.signal?.throwIfAborted()
    return this.run({
      program: this.options.program,
      // The CLI otherwise starts a shared background service that survives the host.
      args: [...args, '--standalone'],
      cwd: this.cwd,
      env: this.options.env,
      platform: this.options.platform,
      signal: this.options.signal,
      timeoutMs,
      input,
    })
  }
}

function hasCredential(integration: Integration): boolean {
  return integration.connections.some((item) => record(item)?.type === 'credential')
}
