// `ssh-servers.json`: host-local Managed SSH Servers topology and credential metadata. Keeps
// secrets isolated in `SshSecretsStore` and emits safe snapshots to clients and agent-host.

import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import {
  isValidSshAgentProvider,
  isValidSshAlias,
  isValidSshHost,
  isValidSshPort,
  isValidSshUsername,
  MAX_MANAGED_SSH_SERVERS,
  MAX_SSH_CREDENTIALS,
  normalizeSshAgentSocketPath,
  normalizeSshGroups,
  sshAliasErrorMessage,
  validateJumpChain,
  validateSshAlias,
  type ManagedSshServer,
  type SshAgentProvider,
  type SshBatchImportOptions,
  type SshBulkUpdatePatch,
  type SshCredentialMeta,
  type SshCredentialUpsertInput,
  type SshHostKey,
  type SshImportCandidate,
  type SshServerUpsertInput,
  type SshVaultSnapshot,
} from '@shared/ssh-vault'
import { quarantineFile, readJsonFile, writeFileAtomic } from './json-file'
import type { Logger } from './log'
import { listSshConfigHosts, type Resolve } from './ssh-config'
import {
  deriveSshKeyFingerprint,
  parseSshPublicKeyFilter,
  type SshSecretsStore,
} from './ssh-secrets'

const VERSION = 1
const MAX_NOTE_CHARS = 240
const MAX_CRED_NAME_CHARS = 80

interface VaultFile {
  version: 1
  enabled: boolean
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
}

export function sshVaultFile(dataPath: string): string {
  return join(dataPath, 'ssh-servers.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Windows 命名管道正则，同时兼容反斜杠（\\.\pipe\...）与 OpenSSH 配置常见正斜杠（//./pipe/...）写法。 */
const WINDOWS_AGENT_PIPE_RE = /^[/\\][/\\]\.[/\\]pipe[/\\][^/\\]+$/i

/** 校验 SSH Agent 本地套接字或命名管道路径格式是否符合当前主机平台要求。 */
export function isSshAgentSocketPath(
  path: unknown,
  platform: NodeJS.Platform = process.platform,
): path is string {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 4096 ||
    /[\0\r\n]/.test(path)
  ) {
    return false
  }
  if (platform === 'win32') return WINDOWS_AGENT_PIPE_RE.test(path)
  return isAbsolute(path) || path.startsWith('~/')
}

function parseVaultFile(raw: unknown): VaultFile | null {
  if (!isRecord(raw) || raw.version !== VERSION) return null
  if (typeof raw.enabled !== 'boolean') return null
  if (!Array.isArray(raw.servers) || !Array.isArray(raw.credentials)) return null
  return {
    version: 1,
    enabled: raw.enabled,
    servers: raw.servers.filter(isValidStoredServer),
    credentials: raw.credentials.filter(isValidStoredCredential),
  }
}

function isValidStoredServer(raw: unknown): raw is ManagedSshServer {
  if (!isRecord(raw)) return false
  return (
    typeof raw.id === 'string' &&
    typeof raw.alias === 'string' &&
    typeof raw.host === 'string' &&
    typeof raw.port === 'number' &&
    typeof raw.username === 'string' &&
    Array.isArray(raw.groups) &&
    (raw.tier === 'standard' || raw.tier === 'production') &&
    typeof raw.note === 'string' &&
    typeof raw.updatedAt === 'number'
  )
}

function isValidStoredCredential(raw: unknown): raw is SshCredentialMeta {
  if (!isRecord(raw)) return false
  return (
    typeof raw.id === 'string' &&
    typeof raw.name === 'string' &&
    (raw.authType === 'managed_key' ||
      raw.authType === 'managed_password' ||
      raw.authType === 'key_file' ||
      (raw.authType === 'ssh_agent' &&
        (raw.agentProvider === undefined || isValidSshAgentProvider(raw.agentProvider)) &&
        (raw.agentSocketPath === undefined || isSshAgentSocketPath(raw.agentSocketPath)) &&
        (raw.agentPublicKey === undefined ||
          (typeof raw.agentPublicKey === 'string' && raw.agentPublicKey.length <= 16_384)))) &&
    typeof raw.updatedAt === 'number'
  )
}

export class SshVault {
  private enabled: boolean
  private servers: ManagedSshServer[]
  private credentials: SshCredentialMeta[]
  private writeQueue: Promise<void> = Promise.resolve()

  private constructor(
    private readonly file: string,
    private readonly secrets: SshSecretsStore,
    private readonly onChanged: (snapshot: SshVaultSnapshot) => void,
    _log: Logger,
    state: VaultFile,
  ) {
    this.enabled = state.enabled
    this.servers = state.servers
    this.credentials = state.credentials
  }

  static async load(options: {
    file: string
    secrets: SshSecretsStore
    changed: (snapshot: SshVaultSnapshot) => void
    log: Logger
  }): Promise<SshVault> {
    const read = await readJsonFile(options.file)
    if (read.kind === 'missing') {
      return new SshVault(options.file, options.secrets, options.changed, options.log, {
        version: 1,
        enabled: false,
        servers: [],
        credentials: [],
      })
    }
    if (read.kind === 'ok') {
      const version = (read.value as { version?: unknown } | null)?.version
      if (typeof version === 'number' && version > VERSION) {
        throw new Error('ssh-servers.json is from a newer version of Kettu.')
      }
      const parsed = parseVaultFile(read.value)
      if (parsed) {
        return new SshVault(options.file, options.secrets, options.changed, options.log, parsed)
      }
    }
    const reason = read.kind === 'unreadable' ? `: ${read.reason}` : ''
    options.log.warn(`ssh-servers.json is invalid${reason}; quarantining`)
    await quarantineFile(options.file)
    return new SshVault(options.file, options.secrets, options.changed, options.log, {
      version: 1,
      enabled: false,
      servers: [],
      credentials: [],
    })
  }

  /** Client-safe snapshot containing only active servers and credential metadata (zero secrets). */
  snapshot(): SshVaultSnapshot {
    return {
      enabled: this.enabled,
      servers: this.servers
        .filter((s) => !s.deletedAt)
        .map((s) => ({
          ...s,
          groups: [...s.groups],
          ...(s.hostKey ? { hostKey: { ...s.hostKey } } : {}),
        })),
      credentials: this.credentials.filter((c) => !c.deletedAt).map((c) => ({ ...c })),
      plainTextSecrets: this.secrets.isPlainText(),
    }
  }

  async setEnabled(enabled: boolean): Promise<SshVaultSnapshot> {
    if (this.enabled !== enabled) {
      this.enabled = enabled
      await this.persistAndEmit()
    }
    return this.snapshot()
  }

  async upsertServer(
    input: SshServerUpsertInput,
    options?: { preserveId?: boolean; hostKey?: SshHostKey },
  ): Promise<ManagedSshServer> {
    const alias = input.alias.trim()
    const host = input.host.trim()
    const username = input.username.trim()
    const port = input.port ?? 22
    const note = (input.note ?? '').trim().slice(0, MAX_NOTE_CHARS)
    const groups = normalizeSshGroups(input.groups)

    const aliasError = validateSshAlias(alias)
    if (aliasError) throw new Error(sshAliasErrorMessage(aliasError, alias))
    if (!isValidSshHost(host)) throw new Error(`Invalid host "${host}".`)
    if (!isValidSshUsername(username)) throw new Error(`Invalid username "${username}".`)
    if (!isValidSshPort(port)) throw new Error(`Invalid port ${port}.`)

    const existingIndex = input.id
      ? this.servers.findIndex((s) => s.id === input.id && !s.deletedAt)
      : -1
    const existing = existingIndex >= 0 ? this.servers[existingIndex] : undefined

    const duplicate = this.servers.find(
      (s) => !s.deletedAt && s.id !== existing?.id && s.alias.toLowerCase() === alias.toLowerCase(),
    )
    if (duplicate) throw new Error(`A server named "${alias}" already exists.`)

    if (!existing && this.activeServerCount() >= MAX_MANAGED_SSH_SERVERS) {
      throw new Error(`Maximum of ${MAX_MANAGED_SSH_SERVERS} managed SSH servers reached.`)
    }

    const jumpServerId =
      input.jumpServerId === null
        ? undefined
        : input.jumpServerId !== undefined
          ? input.jumpServerId || undefined
          : existing?.jumpServerId
    const jumpError = validateJumpChain(this.servers, existing?.id, jumpServerId)
    if (jumpError) throw new Error(jumpError)

    const credentialId =
      input.credentialId === null
        ? undefined
        : input.credentialId !== undefined
          ? input.credentialId || undefined
          : existing?.credentialId
    if (credentialId && !this.credentials.some((c) => c.id === credentialId && !c.deletedAt)) {
      throw new Error('Selected credential does not exist.')
    }

    // Clear trusted host key if host or port changed so the new endpoint must be verified.
    const endpointChanged = existing && (existing.host !== host || existing.port !== port)
    const now = Date.now()
    const firstServer = !existing && this.activeServerCount() === 0

    // 跨机配置同步时允许保留远端稳定 id（含复活同 id 的软删记录），防止新机生成随机 UUID 造成漂移。
    const preservedId =
      options?.preserveId === true &&
      typeof input.id === 'string' &&
      /^[A-Za-z0-9._-]{1,128}$/.test(input.id)
        ? input.id
        : undefined
    const targetId = existing?.id ?? preservedId ?? randomUUID()
    const anyExistingIndex =
      existingIndex >= 0
        ? existingIndex
        : preservedId
          ? this.servers.findIndex((s) => s.id === preservedId)
          : -1

    const record: ManagedSshServer = {
      id: targetId,
      alias,
      host,
      port,
      username,
      groups,
      tier: input.tier,
      note,
      ...(jumpServerId ? { jumpServerId } : {}),
      ...(credentialId ? { credentialId } : {}),
      ...(existing?.hostKey && !endpointChanged
        ? { hostKey: { ...existing.hostKey } }
        : !existing && options?.hostKey
          ? { hostKey: { ...options.hostKey } }
          : {}),
      updatedAt: now,
    }

    if (anyExistingIndex >= 0) {
      this.servers[anyExistingIndex] = record
      if (firstServer) this.enabled = true
    } else {
      this.servers.push(record)
      // Automatically enable managed SSH tools when the first server is added.
      if (firstServer) this.enabled = true
    }

    await this.persistAndEmit()
    return { ...record, groups: [...record.groups] }
  }

  async bulkUpdateServers(
    ids: readonly string[],
    patch: SshBulkUpdatePatch,
  ): Promise<SshVaultSnapshot> {
    if (
      patch.credentialId &&
      !this.credentials.some((c) => c.id === patch.credentialId && !c.deletedAt)
    ) {
      throw new Error('Selected credential does not exist.')
    }
    const targetSet = new Set(ids)
    const now = Date.now()
    let modified = false

    for (const server of this.servers) {
      if (server.deletedAt || !targetSet.has(server.id)) continue
      if (patch.replaceGroups !== undefined) {
        server.groups = normalizeSshGroups(patch.replaceGroups)
        modified = true
      } else if (patch.addGroup) {
        server.groups = normalizeSshGroups([...server.groups, patch.addGroup])
        modified = true
      }
      if (patch.tier) {
        server.tier = patch.tier
        modified = true
      }
      if (patch.credentialId !== undefined) {
        if (patch.credentialId === null) delete server.credentialId
        else server.credentialId = patch.credentialId
        modified = true
      }
      if (modified) server.updatedAt = now
    }

    if (modified) await this.persistAndEmit()
    return this.snapshot()
  }

  async deleteServers(ids: readonly string[]): Promise<SshVaultSnapshot> {
    const targetSet = new Set(ids)
    const now = Date.now()
    let changed = false

    for (const server of this.servers) {
      if (!server.deletedAt && targetSet.has(server.id)) {
        server.deletedAt = now
        server.updatedAt = now
        changed = true
      }
    }
    // Clear dangling jump references on remaining servers.
    for (const server of this.servers) {
      if (!server.deletedAt && server.jumpServerId && targetSet.has(server.jumpServerId)) {
        delete server.jumpServerId
        server.updatedAt = now
        changed = true
      }
    }

    if (changed) await this.persistAndEmit()
    return this.snapshot()
  }

  async trustHostKeys(
    entries: readonly { serverId: string; algorithm: string; fingerprint: string }[],
  ): Promise<SshVaultSnapshot> {
    const now = Date.now()
    let changed = false
    for (const entry of entries) {
      const server = this.servers.find((s) => s.id === entry.serverId && !s.deletedAt)
      if (!server) continue
      const hostKey: SshHostKey = {
        algorithm: entry.algorithm,
        fingerprint: entry.fingerprint,
        verifiedAt: now,
      }
      server.hostKey = hostKey
      server.updatedAt = now
      changed = true
    }
    if (changed) await this.persistAndEmit()
    return this.snapshot()
  }

  async upsertCredential(input: SshCredentialUpsertInput): Promise<SshCredentialMeta> {
    const name = input.name.trim().slice(0, MAX_CRED_NAME_CHARS)
    if (!name) throw new Error('Credential name is required.')

    const existingIndex = input.id
      ? this.credentials.findIndex((c) => c.id === input.id && !c.deletedAt)
      : -1
    const existing = existingIndex >= 0 ? this.credentials[existingIndex] : undefined

    if (!existing && this.activeCredentialCount() >= MAX_SSH_CREDENTIALS) {
      throw new Error(`Maximum of ${MAX_SSH_CREDENTIALS} credentials reached.`)
    }

    const id = existing?.id ?? randomUUID()
    const now = Date.now()
    let keyAlgorithm = existing?.keyAlgorithm
    let keyFingerprint = existing?.keyFingerprint
    let hasPassphrase = existing?.hasPassphrase
    let keyFilePath: string | undefined
    let agentProvider: SshAgentProvider | undefined
    let agentSocketPath: string | undefined
    let agentPublicKey: string | undefined

    if (input.authType === 'managed_key') {
      const keyPem = input.privateKey?.trim()
      if (keyPem) {
        const info = deriveSshKeyFingerprint(keyPem, input.passphrase)
        keyAlgorithm = info.algorithm
        keyFingerprint = info.fingerprint
        hasPassphrase = Boolean(input.passphrase)
        await this.secrets.set(id, {
          privateKey: keyPem,
          ...(input.passphrase ? { passphrase: input.passphrase } : {}),
        })
      } else if (existing?.authType !== input.authType || !this.secrets.has(id)) {
        throw new Error('Private key PEM is required.')
      }
      keyFilePath = undefined
    } else if (input.authType === 'managed_password') {
      if (input.password) {
        await this.secrets.set(id, { password: input.password })
      } else if (existing?.authType !== input.authType || !this.secrets.has(id)) {
        throw new Error('Password is required.')
      }
      keyAlgorithm = undefined
      keyFingerprint = undefined
      hasPassphrase = undefined
      keyFilePath = undefined
    } else if (input.authType === 'key_file') {
      const path = input.keyFilePath?.trim()
      if (!path) throw new Error('Key file path is required.')
      keyFilePath = path
      keyAlgorithm = undefined
      keyFingerprint = undefined
      hasPassphrase = Boolean(input.passphrase)
      if (input.passphrase) {
        await this.secrets.set(id, { passphrase: input.passphrase })
      } else {
        await this.secrets.delete(id)
      }
    } else if (input.authType === 'ssh_agent') {
      const provider: SshAgentProvider = input.agentProvider ?? '1password'
      if (!isValidSshAgentProvider(provider)) {
        throw new Error('Unsupported SSH agent provider.')
      }
      const normalizedSocket = input.agentSocketPath
        ? normalizeSshAgentSocketPath(input.agentSocketPath)
        : ''
      if (provider === 'custom') {
        if (!normalizedSocket || !isSshAgentSocketPath(normalizedSocket)) {
          throw new Error(
            'Enter an absolute SSH agent socket path, a path starting with ~/, or a Windows named pipe.',
          )
        }
        agentSocketPath = normalizedSocket
      } else if (provider === '1password' && normalizedSocket) {
        if (!isSshAgentSocketPath(normalizedSocket)) {
          throw new Error(
            'Enter an absolute SSH agent socket path, a path starting with ~/, or a Windows named pipe.',
          )
        }
        agentSocketPath = normalizedSocket
      }

      // 校验可选公钥过滤项（先完成所有校验再删除旧凭据密钥，避免校验失败导致原密钥丢失）。
      const rawPublicKey = input.agentPublicKey?.trim()
      if (rawPublicKey) {
        const parsedFilter = parseSshPublicKeyFilter(rawPublicKey)
        agentPublicKey = parsedFilter.normalized
        keyAlgorithm = parsedFilter.algorithm
        keyFingerprint = parsedFilter.fingerprint
      } else {
        keyAlgorithm = undefined
        keyFingerprint = undefined
      }
      agentProvider = provider
      hasPassphrase = undefined
      keyFilePath = undefined
      await this.secrets.delete(id)
    } else {
      throw new Error('Unsupported SSH credential type.')
    }

    const meta: SshCredentialMeta = {
      id,
      name,
      authType: input.authType,
      ...(keyAlgorithm ? { keyAlgorithm } : {}),
      ...(keyFingerprint ? { keyFingerprint } : {}),
      ...(hasPassphrase !== undefined ? { hasPassphrase } : {}),
      ...(keyFilePath ? { keyFilePath } : {}),
      ...(agentProvider ? { agentProvider } : {}),
      ...(agentSocketPath ? { agentSocketPath } : {}),
      ...(agentPublicKey ? { agentPublicKey } : {}),
      updatedAt: now,
    }

    if (existingIndex >= 0) {
      this.credentials[existingIndex] = meta
    } else {
      this.credentials.push(meta)
    }

    await this.persistAndEmit()
    return { ...meta }
  }

  async deleteCredential(id: string): Promise<SshVaultSnapshot> {
    const cred = this.credentials.find((c) => c.id === id && !c.deletedAt)
    if (!cred) return this.snapshot()
    const now = Date.now()
    cred.deletedAt = now
    cred.updatedAt = now
    for (const server of this.servers) {
      if (!server.deletedAt && server.credentialId === id) {
        delete server.credentialId
        server.updatedAt = now
      }
    }
    await this.secrets.delete(id)
    await this.persistAndEmit()
    return this.snapshot()
  }

  /** Reads host topology from `~/.ssh/config` via the existing OpenSSH parser. */
  async discoverFromSshConfig(options?: {
    home?: string
    file?: string
    platform?: NodeJS.Platform
    resolve?: Resolve
  }): Promise<
    { state: 'ok'; candidates: SshImportCandidate[] } | { state: 'failed'; reason: string }
  > {
    const result = await listSshConfigHosts({ known: [], ...options })
    if (result.state !== 'ok') {
      return { state: 'failed', reason: result.reason }
    }
    const existingAliases = new Set(
      this.servers.filter((s) => !s.deletedAt).map((s) => s.alias.toLowerCase()),
    )
    const candidates: SshImportCandidate[] = result.hosts
      .filter(
        (h) => isValidSshAlias(h.alias) && isValidSshHost(h.hostname) && isValidSshUsername(h.user),
      )
      .map((h) => ({
        alias: h.alias,
        host: h.hostname,
        port: h.port,
        username: h.user,
        groups: [],
        tier: 'standard' as const,
        ...(h.proxyJump ? { jumpAlias: h.proxyJump } : {}),
        alreadyAdded: existingAliases.has(h.alias.toLowerCase()),
      }))
    return { state: 'ok', candidates }
  }

  /** Bulk imports candidates, wiring jump hosts by alias when present in the vault or batch. */
  async importServers(
    candidates: readonly SshImportCandidate[],
    options: SshBatchImportOptions = {},
  ): Promise<{ imported: ManagedSshServer[]; skipped: string[] }> {
    const imported: ManagedSshServer[] = []
    const skipped: string[] = []
    const now = Date.now()
    const firstServer = this.activeServerCount() === 0
    const existingAliases = new Set(
      this.servers.filter((s) => !s.deletedAt).map((s) => s.alias.toLowerCase()),
    )

    const pendingJumps: { server: ManagedSshServer; jumpAlias: string }[] = []

    for (const c of candidates) {
      if (this.activeServerCount() >= MAX_MANAGED_SSH_SERVERS) {
        skipped.push(c.alias)
        continue
      }
      const lower = c.alias.toLowerCase()
      if (
        existingAliases.has(lower) ||
        !isValidSshAlias(c.alias) ||
        !isValidSshHost(c.host) ||
        !isValidSshUsername(c.username) ||
        !isValidSshPort(c.port)
      ) {
        skipped.push(c.alias)
        continue
      }
      existingAliases.add(lower)
      const groups = normalizeSshGroups([...c.groups, ...(options.group ? [options.group] : [])])
      const record: ManagedSshServer = {
        id: randomUUID(),
        alias: c.alias,
        host: c.host,
        port: c.port,
        username: c.username,
        groups,
        tier: options.tier ?? c.tier,
        note: (c.note ?? '').trim().slice(0, MAX_NOTE_CHARS),
        ...(options.credentialId ? { credentialId: options.credentialId } : {}),
        updatedAt: now,
      }
      this.servers.push(record)
      imported.push(record)
      if (c.jumpAlias) pendingJumps.push({ server: record, jumpAlias: c.jumpAlias })
    }

    // Second pass: resolve jump host references by alias if present.
    const byAlias = new Map(
      this.servers.filter((s) => !s.deletedAt).map((s) => [s.alias.toLowerCase(), s]),
    )
    for (const { server, jumpAlias } of pendingJumps) {
      const jump = byAlias.get(jumpAlias.toLowerCase())
      if (jump && !validateJumpChain(this.servers, server.id, jump.id)) {
        server.jumpServerId = jump.id
      }
    }

    if (imported.length > 0) {
      if (firstServer) this.enabled = true
      await this.persistAndEmit()
    }
    return { imported, skipped }
  }

  private activeServerCount(): number {
    return this.servers.filter((s) => !s.deletedAt).length
  }

  private activeCredentialCount(): number {
    return this.credentials.filter((c) => !c.deletedAt).length
  }

  private async persistAndEmit(): Promise<void> {
    const fileData: VaultFile = {
      version: 1,
      enabled: this.enabled,
      servers: this.servers,
      credentials: this.credentials,
    }
    this.writeQueue = this.writeQueue.then(() =>
      writeFileAtomic(this.file, `${JSON.stringify(fileData, null, 2)}\n`),
    )
    await this.writeQueue
    this.onChanged(this.snapshot())
  }
}
