// `ssh-servers.json`: host-local Managed SSH Servers topology and credential metadata. Keeps
// secrets isolated in `SshSecretsStore` and emits safe snapshots to clients and agent-host.

import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path, { dirname, isAbsolute, join } from 'node:path'
import {
  findSshServerNameConflict,
  generateSshServerAlias,
  isPortableSshAuthType,
  isValidSshAgentProvider,
  isValidSshAlias,
  isValidSshHost,
  isValidSshPort,
  isValidSshUsername,
  MAX_MANAGED_SSH_SERVERS,
  MAX_SSH_CREDENTIALS,
  normalizeSshAgentSocketPath,
  normalizeSshGroups,
  normalizeSshKeyFilePath,
  normalizeSshServerName,
  sanitizeSshRawError,
  serverSignInMode,
  sshAliasErrorMessage,
  validateJumpChain,
  validateSshAlias,
  type ManagedSshServer,
  type SshAgentProvider,
  type SshAuthType,
  type SshBatchImportOptions,
  type SshBulkUpdatePatch,
  type SshCredentialMeta,
  type SshCredentialUpsertInput,
  type SshHostKey,
  type SshConfigDiscoveryResult,
  type SshImportCandidate,
  type SshServerCheckState,
  type SshServerCheckStatus,
  type SshServerSource,
  type SshServerUpsertInput,
  type SshSignInMode,
  type SshSyncCredentialIssue,
  type SshTestResult,
  type SshTrustHostKeyEntry,
  type SshVaultSnapshot,
} from '@shared/ssh-vault'
import { isBlockedExecutablePath, isLocalAbsolutePath } from './executable-path'
import { quarantineFile, readJsonFile, writeFileAtomic } from './json-file'
import type { Logger } from './log'
import { noteUnread } from './unread-files'
import {
  defaultSshConfigFile,
  listSshConfigEntries,
  parseResolvedConfig,
  readConfigAliasesWithSource,
  RESOLVE_CONCURRENCY,
  systemResolve,
  type Resolve,
} from './ssh-config'
import {
  formatKnownHostsHostPattern,
  sshKnownHostsFile,
  upsertKettuKnownHost,
} from './ssh-known-hosts'
import {
  inspectLocalSshKeyFile,
  resolveLocalSshKeyPath,
  sshKeyFileErrorMessage,
} from './ssh-key-file'
import type { SshSecretsStore } from './ssh-secrets'

/** Raised when an incoming synced credential id collides with an active host-local credential. */
export class SshCredentialSourceConflictError extends Error {
  readonly code = 'ssh_credential_source_conflict'
  constructor(
    readonly credentialId: string,
    readonly existingAuthType: SshAuthType,
  ) {
    super(
      `Synced SSH credential "${credentialId}" conflicts with local "${existingAuthType}" credential.`,
    )
    this.name = 'SshCredentialSourceConflictError'
  }
}

const VERSION = 1
const MAX_NOTE_CHARS = 240
const MAX_CRED_NAME_CHARS = 80
const MAX_CONFIG_FILE_CHARS = 4_096
const POSIX_EXEC_MASK = 0o111

interface SshConfigLocationOptions {
  home?: string
  file?: string
  platform?: NodeJS.Platform
}

interface TrustedSshConfigSet {
  byPath: Map<string, { file: string; real: string }>
  byReal: Map<string, string>
}

function isLocalAbsoluteConfigPath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CONFIG_FILE_CHARS &&
    !/[\0\r\n]/.test(value) &&
    isLocalAbsolutePath(value, platform)
  )
}

function normalizeComparablePath(filePath: string, platform: NodeJS.Platform): string {
  const api = platform === 'win32' ? path.win32 : path.posix
  const resolved = api.resolve(filePath)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function resolveSafeRegularConfigFile(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (!isLocalAbsoluteConfigPath(filePath, platform)) return null
  if (isBlockedExecutablePath(filePath, platform)) return null
  let real: string
  try {
    real = await realpath(filePath)
  } catch {
    return null
  }
  if (!isLocalAbsoluteConfigPath(real, platform)) return null
  if (isBlockedExecutablePath(real, platform)) return null
  try {
    const info = await stat(real)
    if (!info.isFile()) return null
    if (platform !== 'win32' && (info.mode & POSIX_EXEC_MASK) !== 0) return null
    return real
  } catch {
    return null
  }
}

interface VaultFile {
  version: 1
  enabled: boolean
  configSignInMigrated?: boolean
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
    ...(raw.configSignInMigrated === true ? { configSignInMigrated: true } : {}),
    servers: raw.servers.filter(isValidStoredServer).map(withCleanName),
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
    (raw.name === undefined || typeof raw.name === 'string') &&
    (raw.configFile === undefined || typeof raw.configFile === 'string') &&
    (raw.syncCredentialIssue === undefined ||
      raw.syncCredentialIssue === 'waiting_credential' ||
      raw.syncCredentialIssue === 'source_conflict') &&
    typeof raw.updatedAt === 'number'
  )
}

/** The server with its name in the form new names are saved in, and all else as stored. */
function withCleanName(server: ManagedSshServer): ManagedSshServer {
  const { name: stored, ...rest } = server
  const name = normalizeSshServerName(stored)
  return name ? { ...rest, name } : rest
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

function credentialMayStoreSecret(
  cred: Pick<SshCredentialMeta, 'authType' | 'hasPassphrase'>,
): boolean {
  return (
    cred.authType === 'managed_key' ||
    cred.authType === 'managed_password' ||
    (cred.authType === 'key_file' && cred.hasPassphrase === true)
  )
}

export class SshVault {
  private enabled: boolean
  private configSignInMigrated: boolean
  private servers: ManagedSshServer[]
  private credentials: SshCredentialMeta[]
  private writeQueue: Promise<void> = Promise.resolve()
  /** The file is there but could not be read, so nothing is saved to it. */
  private unread = false
  private readonly knownHostsFile: string
  private readonly sshConfigOptions?: SshConfigLocationOptions

  private constructor(
    private readonly file: string,
    knownHostsFile: string,
    private readonly secrets: SshSecretsStore,
    private readonly onChanged: (snapshot: SshVaultSnapshot) => void,
    _log: Logger,
    state: VaultFile,
    sshConfigOptions?: SshConfigLocationOptions,
  ) {
    this.knownHostsFile = knownHostsFile
    this.sshConfigOptions = sshConfigOptions
    this.enabled = state.enabled
    this.configSignInMigrated = state.configSignInMigrated === true
    this.servers = state.servers
    this.credentials = state.credentials
  }

  static async load(options: {
    file: string
    knownHostsFile?: string
    secrets: SshSecretsStore
    changed: (snapshot: SshVaultSnapshot) => void
    log: Logger
    sshConfig?: {
      home?: string
      file?: string
      platform?: NodeJS.Platform
      resolve?: Resolve
    }
  }): Promise<SshVault> {
    const knownHostsFile = options.knownHostsFile ?? sshKnownHostsFile(dirname(options.file))
    const sshConfigLocation: SshConfigLocationOptions | undefined = options.sshConfig
      ? {
          ...(options.sshConfig.home !== undefined ? { home: options.sshConfig.home } : {}),
          ...(options.sshConfig.file !== undefined ? { file: options.sshConfig.file } : {}),
          ...(options.sshConfig.platform !== undefined
            ? { platform: options.sshConfig.platform }
            : {}),
        }
      : undefined
    const read = await readJsonFile(options.file)
    if (read.kind === 'missing') {
      return new SshVault(
        options.file,
        knownHostsFile,
        options.secrets,
        options.changed,
        options.log,
        {
          version: 1,
          enabled: false,
          configSignInMigrated: true,
          servers: [],
          credentials: [],
        },
        sshConfigLocation,
      )
    }
    if (read.kind === 'ok') {
      const version = (read.value as { version?: unknown } | null)?.version
      if (typeof version === 'number' && version > VERSION) {
        throw new Error('ssh-servers.json is from a newer version of Kettu.')
      }
      const parsed = parseVaultFile(read.value)
      if (parsed) {
        const vault = new SshVault(
          options.file,
          knownHostsFile,
          options.secrets,
          options.changed,
          options.log,
          parsed,
          sshConfigLocation,
        )
        if (!vault.configSignInMigrated) {
          await vault.migrateCredentialLessConfigServers(options.sshConfig)
        }
        return vault
      }
    }
    if (read.kind === 'failed') {
      options.log.error(
        `Could not read ssh-servers.json: ${read.reason}; it stays as it is and nothing is saved to it`,
      )
    } else {
      const reason = read.kind === 'unreadable' ? `: ${read.reason}` : ''
      options.log.warn(`ssh-servers.json is invalid${reason}; quarantining`)
      await quarantineFile(options.file)
    }
    const vault = new SshVault(
      options.file,
      knownHostsFile,
      options.secrets,
      options.changed,
      options.log,
      {
        version: 1,
        enabled: false,
        configSignInMigrated: true,
        servers: [],
        credentials: [],
      },
      sshConfigLocation,
    )
    if (read.kind === 'failed') {
      noteUnread(options.file, async () => {
        const again = await SshVault.load(options)
        if (again.unread) return false
        vault.unread = false
        vault.enabled = again.enabled
        vault.configSignInMigrated = again.configSignInMigrated
        vault.servers = again.servers
        vault.credentials = again.credentials
        vault.onChanged(vault.snapshot())
        return true
      })
      vault.unread = true
    }
    return vault
  }

  /**
   * One-time migration: moves existing credential-less servers whose alias resolves in
   * `~/.ssh/config` to `signIn: 'ssh_config'`. Servers with a bound credential stay untouched.
   */
  private async migrateCredentialLessConfigServers(options?: {
    home?: string
    file?: string
    platform?: NodeJS.Platform
    resolve?: Resolve
  }): Promise<void> {
    const candidates = this.servers.filter(
      (s) => !s.deletedAt && s.signIn === undefined && !s.credentialId,
    )
    if (candidates.length === 0) {
      this.configSignInMigrated = true
      return
    }
    const home = options?.home ?? homedir()
    const platform = options?.platform ?? process.platform
    const configFile = options?.file ?? defaultSshConfigFile(home, platform)
    const read = await readConfigAliasesWithSource(configFile, { home, platform })
    if ('failed' in read) {
      this.configSignInMigrated = true
      return
    }
    const byExact = new Map(read.entries.map((e) => [e.alias, e]))
    const byLower = new Map(read.entries.map((e) => [e.alias.toLowerCase(), e]))
    const matched = candidates
      .map((server) => ({
        server,
        entry: byExact.get(server.alias) ?? byLower.get(server.alias.toLowerCase()),
      }))
      .filter(
        (item): item is { server: ManagedSshServer; entry: { alias: string; file: string } } =>
          Boolean(item.entry),
      )

    let changed = false
    if (matched.length > 0) {
      const resolve = options?.resolve ?? systemResolve
      let next = 0
      const now = Date.now()
      const work = async (): Promise<void> => {
        while (next < matched.length) {
          const item = matched[next++]!
          const answer = await resolve(item.entry.alias)
          if (typeof answer !== 'object') continue
          const resolved = parseResolvedConfig(answer.stdout, { home, platform })
          if (!resolved) continue
          item.server.signIn = 'ssh_config'
          item.server.source = 'ssh_config'
          if (await resolveSafeRegularConfigFile(item.entry.file, platform)) {
            item.server.configFile = item.entry.file
          }
          if (resolved.proxyJump && !item.server.proxyJump) {
            item.server.proxyJump = resolved.proxyJump
          }
          item.server.updatedAt = now
          changed = true
        }
      }
      await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, matched.length) }, work))
    }

    this.configSignInMigrated = true
    if (changed) {
      await this.persistAndEmit()
    }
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
          ...(s.lastCheck
            ? {
                lastCheck: {
                  ...s.lastCheck,
                  ...(s.lastCheck.offeredKey ? { offeredKey: { ...s.lastCheck.offeredKey } } : {}),
                  ...(s.lastCheck.expectedKey
                    ? { expectedKey: { ...s.lastCheck.expectedKey } }
                    : {}),
                },
              }
            : {}),
        })),
      credentials: this.credentials.filter((c) => !c.deletedAt).map((c) => ({ ...c })),
      plainTextSecrets: this.secrets.isPlainText(),
    }
  }

  private resolveSshConfigLocation(): {
    home: string
    platform: NodeJS.Platform
    rootFile: string
  } {
    const home = this.sshConfigOptions?.home ?? homedir()
    const platform = this.sshConfigOptions?.platform ?? process.platform
    const rootFile = this.sshConfigOptions?.file ?? defaultSshConfigFile(home, platform)
    return { home, platform, rootFile }
  }

  private async discoverTrustedSshConfigSet(): Promise<TrustedSshConfigSet> {
    const { home, platform, rootFile } = this.resolveSshConfigLocation()
    const byPath = new Map<string, { file: string; real: string }>()
    const byReal = new Map<string, string>()

    const register = async (candidate: string): Promise<void> => {
      const key = normalizeComparablePath(candidate, platform)
      if (byPath.has(key)) return
      const real = await resolveSafeRegularConfigFile(candidate, platform)
      if (!real) return
      byPath.set(key, { file: candidate, real })
      const realKey = normalizeComparablePath(real, platform)
      if (!byReal.has(realKey)) byReal.set(realKey, candidate)
    }

    await register(rootFile)
    const read = await readConfigAliasesWithSource(rootFile, { home, platform })
    if (!('failed' in read)) {
      for (const entry of read.entries) {
        await register(entry.file)
      }
    }
    return { byPath, byReal }
  }

  private async verifyTrustedConfigFile(
    candidate: string,
    preloaded?: TrustedSshConfigSet,
  ): Promise<string | null> {
    const { platform } = this.resolveSshConfigLocation()
    const trimmed = candidate.trim()
    if (!isLocalAbsoluteConfigPath(trimmed, platform)) return null
    if (isBlockedExecutablePath(trimmed, platform)) return null

    const trusted = preloaded ?? (await this.discoverTrustedSshConfigSet())
    const direct = trusted.byPath.get(normalizeComparablePath(trimmed, platform))
    if (direct) return direct.file

    // Reject symlinks located outside the discovered SSH config tree even if they point to one.
    try {
      const info = await lstat(trimmed)
      if (info.isSymbolicLink()) return null
    } catch {
      return null
    }
    const real = await resolveSafeRegularConfigFile(trimmed, platform)
    if (!real) return null
    return trusted.byReal.get(normalizeComparablePath(real, platform)) ?? null
  }

  /**
   * Returns a verified SSH config file path for a server (or default `~/.ssh/config`).
   * Rejects any stored `configFile` that is not a regular non-executable file in the
   * main-process discovered SSH config tree.
   */
  async configFileFor(serverId?: string): Promise<string> {
    const { rootFile } = this.resolveSshConfigLocation()
    if (serverId) {
      const found = this.servers.find((s) => s.id === serverId && !s.deletedAt)
      if (found?.configFile !== undefined) {
        const verified = await this.verifyTrustedConfigFile(found.configFile)
        if (!verified) {
          throw new Error('Refused to open untrusted SSH config file.')
        }
        return verified
      }
    }
    return rootFile
  }

  async setEnabled(enabled: boolean): Promise<SshVaultSnapshot> {
    if (this.enabled !== enabled) {
      const prev = this.enabled
      this.enabled = enabled
      try {
        await this.persistAndEmit()
      } catch (error) {
        if (this.enabled === enabled) this.enabled = prev
        throw error
      }
    }
    return this.snapshot()
  }

  async upsertServer(
    input: SshServerUpsertInput,
    options?: {
      preserveId?: boolean
      /** A host key another computer verified, taken where none is known for the address yet. */
      hostKey?: Pick<SshHostKey, 'algorithm' | 'fingerprint'>
      /** Takes `hostKey` in place of another one too: the user chose it. */
      replaceHostKey?: boolean
    },
  ): Promise<ManagedSshServer> {
    if (input.alias !== undefined && typeof input.alias !== 'string') {
      throw new TypeError('alias must be a string')
    }
    if (input.name !== undefined && input.name !== null && typeof input.name !== 'string') {
      throw new TypeError('name must be a string')
    }
    const host = input.host.trim()
    const username = input.username.trim()
    const port = input.port ?? 22
    const note = (input.note ?? '').trim().slice(0, MAX_NOTE_CHARS)
    const groups = normalizeSshGroups(input.groups)

    if (!isValidSshHost(host)) throw new Error(`Invalid host "${host}".`)
    if (!isValidSshUsername(username)) throw new Error(`Invalid username "${username}".`)
    if (!isValidSshPort(port)) throw new Error(`Invalid port ${port}.`)

    const existingIndex = input.id
      ? this.servers.findIndex((s) => s.id === input.id && !s.deletedAt)
      : -1
    const existing = existingIndex >= 0 ? this.servers[existingIndex] : undefined

    // A server added by hand gets an internal alias made from its address; the user sees its name.
    const alias =
      input.alias?.trim() ||
      existing?.alias ||
      generateSshServerAlias(
        host,
        new Set(
          this.servers
            .filter((s) => !s.deletedAt)
            .flatMap((s) => [s.alias, s.name ?? ''])
            .map((value) => value.toLowerCase()),
        ),
        port,
      )
    const aliasError = validateSshAlias(alias)
    if (aliasError) throw new Error(sshAliasErrorMessage(aliasError, alias))

    const duplicate = this.servers.find(
      (s) => !s.deletedAt && s.id !== existing?.id && s.alias.toLowerCase() === alias.toLowerCase(),
    )
    if (duplicate) throw new Error(`A server named "${alias}" already exists.`)

    const name =
      input.name === null
        ? ''
        : input.name !== undefined
          ? normalizeSshServerName(input.name)
          : (existing?.name ?? '')
    // Names stored before they had one form can be equal now. Both stay until the user renames one,
    // so a change to anything else of such a server still saves.
    const nameKept = existing !== undefined && name === (existing.name ?? '')
    const nameTaken =
      name && !nameKept ? findSshServerNameConflict(this.servers, name, existing?.id) : undefined
    if (nameTaken) throw new Error(`A server named "${name}" already exists.`)
    const aliasTakenByName = this.servers.find(
      (s) =>
        !s.deletedAt &&
        s.id !== existing?.id &&
        alias !== existing?.alias &&
        (s.name ?? '').toLowerCase() === alias.toLowerCase(),
    )
    if (aliasTakenByName) throw new Error(`A server named "${alias}" already exists.`)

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

    const requestedCredentialId =
      input.credentialId === null
        ? undefined
        : input.credentialId !== undefined
          ? input.credentialId || undefined
          : existing?.credentialId
    const signIn: SshSignInMode =
      input.signIn === 'ssh_config' || input.signIn === 'credential'
        ? input.signIn
        : input.credentialId !== undefined &&
            input.credentialId !== null &&
            input.credentialId !== ''
          ? 'credential'
          : (existing?.signIn ?? 'credential')
    const credentialId = signIn === 'ssh_config' ? undefined : requestedCredentialId
    if (credentialId && !this.credentials.some((c) => c.id === credentialId && !c.deletedAt)) {
      throw new Error('Selected credential does not exist.')
    }

    const source: SshServerSource =
      input.source === 'ssh_config' || input.source === 'manual'
        ? input.source
        : (existing?.source ?? (signIn === 'ssh_config' ? 'ssh_config' : 'manual'))
    const proxyJump =
      input.proxyJump === null
        ? undefined
        : input.proxyJump !== undefined
          ? input.proxyJump.trim() || undefined
          : existing?.proxyJump
    const { platform } = this.resolveSshConfigLocation()
    // Never trust arbitrary client-supplied configFile paths: preserve existing main-owned
    // configFile on edits (unless explicitly cleared with null), and ignore overrides.
    const preservedConfigFile =
      existing?.configFile &&
      isLocalAbsoluteConfigPath(existing.configFile, platform) &&
      !isBlockedExecutablePath(existing.configFile, platform)
        ? existing.configFile
        : undefined
    const configFile = input.configFile === null ? undefined : preservedConfigFile

    // Clear trusted host key if host or port changed so the new endpoint must be verified.
    const endpointChanged = existing && (existing.host !== host || existing.port !== port)
    const authChanged =
      existing && (serverSignInMode(existing) !== signIn || existing.credentialId !== credentialId)
    const now = Date.now()
    const firstServer = !existing && this.activeServerCount() === 0

    // Preserve remote stable id during cross-machine sync (including reviving a soft-deleted id).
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

    const knownHostKey = existing && !endpointChanged ? existing.hostKey : undefined
    const offeredHostKey =
      endpointChanged && !options?.replaceHostKey ? undefined : options?.hostKey
    const takesHostKey =
      offeredHostKey !== undefined &&
      offeredHostKey.fingerprint !== knownHostKey?.fingerprint &&
      (!knownHostKey || options?.replaceHostKey === true)
    const hostKey: SshHostKey | undefined = takesHostKey
      ? {
          algorithm: offeredHostKey.algorithm,
          fingerprint: offeredHostKey.fingerprint,
          verifiedAt: now,
          trustSource: 'vault',
        }
      : knownHostKey
    const checkedKey = existing?.lastCheck?.status
    const checkIsPast =
      takesHostKey && (checkedKey === 'new_host_key' || checkedKey === 'host_key_changed')

    const syncCredentialIssue: SshSyncCredentialIssue | undefined =
      signIn === 'ssh_config' || credentialId !== undefined
        ? undefined
        : input.syncCredentialIssue === null
          ? undefined
          : input.syncCredentialIssue === 'waiting_credential' ||
              input.syncCredentialIssue === 'source_conflict'
            ? input.syncCredentialIssue
            : authChanged
              ? undefined
              : existing?.syncCredentialIssue

    const record: ManagedSshServer = {
      id: targetId,
      alias,
      ...(name && name !== alias ? { name } : {}),
      host,
      port,
      username,
      groups,
      tier: input.tier,
      note,
      signIn,
      source,
      ...(proxyJump ? { proxyJump } : {}),
      ...(configFile ? { configFile } : {}),
      ...(jumpServerId ? { jumpServerId } : {}),
      ...(credentialId ? { credentialId } : {}),
      ...(syncCredentialIssue ? { syncCredentialIssue } : {}),
      ...(hostKey ? { hostKey: { ...hostKey } } : {}),
      ...(existing?.remoteOs && !endpointChanged ? { remoteOs: existing.remoteOs } : {}),
      ...(existing?.remoteOsLabel && !endpointChanged
        ? { remoteOsLabel: existing.remoteOsLabel }
        : {}),
      ...(existing?.lastCheck && !endpointChanged && !authChanged && !checkIsPast
        ? { lastCheck: { ...existing.lastCheck } }
        : {}),
      updatedAt: now,
    }

    const prevEnabled = this.enabled
    const prevRecord = anyExistingIndex >= 0 ? this.servers[anyExistingIndex] : undefined
    if (anyExistingIndex >= 0) {
      this.servers[anyExistingIndex] = record
      if (firstServer) this.enabled = true
    } else {
      this.servers.push(record)
      // Automatically enable managed SSH tools when the first server is added.
      if (firstServer) this.enabled = true
    }

    try {
      await this.persistAndEmit()
    } catch (error) {
      if (anyExistingIndex >= 0) {
        if (this.servers[anyExistingIndex] === record && prevRecord) {
          this.servers[anyExistingIndex] = prevRecord
        }
      } else {
        const idx = this.servers.indexOf(record)
        if (idx >= 0) this.servers.splice(idx, 1)
      }
      if (firstServer && this.activeServerCount() === 0) {
        this.enabled = prevEnabled
      }
      throw error
    }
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
      if (patch.signIn === 'ssh_config') {
        server.signIn = 'ssh_config'
        delete server.credentialId
        delete server.syncCredentialIssue
        delete server.lastCheck
        modified = true
      } else if (patch.credentialId !== undefined) {
        if (patch.credentialId === null) {
          delete server.credentialId
        } else {
          server.signIn = 'credential'
          server.credentialId = patch.credentialId
        }
        delete server.syncCredentialIssue
        delete server.lastCheck
        modified = true
      } else if (patch.signIn === 'credential') {
        server.signIn = 'credential'
        delete server.syncCredentialIssue
        delete server.lastCheck
        modified = true
      }
      if (modified) server.updatedAt = now
    }

    if (modified) await this.persistAndEmit()
    return this.snapshot()
  }

  /**
   * Deletes servers, and with them each login only they used; a login another server still uses
   * stays. Jump references to deleted servers are cleared.
   */
  async deleteServers(ids: readonly string[]): Promise<SshVaultSnapshot> {
    const targetSet = new Set(ids)
    const now = Date.now()
    const deletedServers: Array<{ server: ManagedSshServer; prevUpdatedAt: number }> = []
    const clearedJumps: Array<{
      server: ManagedSshServer
      prevJumpServerId: string
      prevUpdatedAt: number
    }> = []

    for (const server of this.servers) {
      if (!server.deletedAt && targetSet.has(server.id)) {
        deletedServers.push({ server, prevUpdatedAt: server.updatedAt })
        server.deletedAt = now
        server.updatedAt = now
      }
    }
    // Clear dangling jump references on remaining servers.
    for (const server of this.servers) {
      if (!server.deletedAt && server.jumpServerId && targetSet.has(server.jumpServerId)) {
        clearedJumps.push({
          server,
          prevJumpServerId: server.jumpServerId,
          prevUpdatedAt: server.updatedAt,
        })
        delete server.jumpServerId
        server.updatedAt = now
      }
    }

    const stillUsed = new Set(
      this.servers.filter((s) => !s.deletedAt && s.credentialId).map((s) => s.credentialId!),
    )
    const orphaned = new Set(
      deletedServers
        .map(({ server }) => server.credentialId)
        .filter((id): id is string => Boolean(id) && !stillUsed.has(id!)),
    )
    const deletedCreds: Array<{ cred: SshCredentialMeta; prevUpdatedAt: number }> = []
    for (const cred of this.credentials) {
      if (cred.deletedAt || !orphaned.has(cred.id)) continue
      // A read-only secrets file cannot lose the secret, so keep the login rather than orphan it.
      if (this.secrets.isReadOnly() && credentialMayStoreSecret(cred)) continue
      deletedCreds.push({ cred, prevUpdatedAt: cred.updatedAt })
      cred.deletedAt = now
      cred.updatedAt = now
    }

    if (deletedServers.length > 0 || clearedJumps.length > 0) {
      try {
        await this.persistAndEmit()
      } catch (error) {
        for (const { server, prevUpdatedAt } of deletedServers) {
          if (server.deletedAt === now) {
            delete server.deletedAt
            server.updatedAt = prevUpdatedAt
          }
        }
        for (const { server, prevJumpServerId, prevUpdatedAt } of clearedJumps) {
          if (!server.deletedAt && server.jumpServerId === undefined && server.updatedAt === now) {
            server.jumpServerId = prevJumpServerId
            server.updatedAt = prevUpdatedAt
          }
        }
        for (const { cred, prevUpdatedAt } of deletedCreds) {
          if (cred.deletedAt === now) {
            delete cred.deletedAt
            cred.updatedAt = prevUpdatedAt
          }
        }
        throw error
      }
      if (!this.secrets.isReadOnly()) {
        for (const { cred } of deletedCreds) await this.secrets.delete(cred.id)
      }
    }
    return this.snapshot()
  }

  async trustHostKeys(entries: readonly SshTrustHostKeyEntry[]): Promise<SshVaultSnapshot> {
    const now = Date.now()
    let changed = false
    for (const entry of entries) {
      const server = this.servers.find((s) => s.id === entry.serverId && !s.deletedAt)
      if (!server) continue
      if (serverSignInMode(server) === 'ssh_config') {
        const publicKeyBase64 =
          entry.publicKeyBase64 ?? server.lastCheck?.offeredKey?.publicKeyBase64
        const hostPattern =
          entry.hostPattern ??
          server.lastCheck?.offeredKey?.hostPattern ??
          formatKnownHostsHostPattern(server.host, server.port)
        if (!publicKeyBase64) {
          throw new Error(
            `Cannot trust host key for "${server.alias}": public key payload is missing. Check the server again first.`,
          )
        }
        const saved = await upsertKettuKnownHost(this.knownHostsFile, {
          hostPattern,
          algorithm: entry.algorithm,
          publicKeyBase64,
          replace: entry.replace,
        })
        server.hostKey = {
          algorithm: saved.algorithm,
          fingerprint: saved.fingerprint,
          verifiedAt: now,
          trustSource: 'kettu_known_hosts',
          trustedFile: this.knownHostsFile,
        }
      } else {
        server.hostKey = {
          algorithm: entry.algorithm,
          fingerprint: entry.fingerprint,
          verifiedAt: now,
          trustSource: 'vault',
        }
      }
      if (
        server.lastCheck &&
        (server.lastCheck.status === 'new_host_key' ||
          server.lastCheck.status === 'host_key_changed')
      ) {
        delete server.lastCheck
      }
      server.updatedAt = now
      changed = true
    }
    if (changed) await this.persistAndEmit()
    return this.snapshot()
  }

  /** Persists health-check outcomes (status, remote OS, known_hosts metadata) from agent-host probes. */
  async applyProbeResults(results: readonly SshTestResult[]): Promise<SshVaultSnapshot> {
    if (results.length === 0) return this.snapshot()
    const now = Date.now()
    let changed = false

    for (const result of results) {
      const server = this.servers.find((s) => s.id === result.serverId && !s.deletedAt)
      if (!server) continue

      const status: SshServerCheckStatus =
        result.status === 'verified'
          ? 'ready'
          : result.status === 'new_fingerprint'
            ? 'new_host_key'
            : result.status === 'mismatch'
              ? 'host_key_changed'
              : result.status === 'auth_failed'
                ? 'signin_failed'
                : result.status === 'git_only'
                  ? 'git_only'
                  : 'unreachable'

      const sanitizedError = result.error ? sanitizeSshRawError(result.error) : ''
      const nextCheck: SshServerCheckState = {
        status,
        checkedAt: now,
        ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
        ...(result.unreachableCause ? { unreachableCause: result.unreachableCause } : {}),
        ...(result.authReason ? { authReason: result.authReason } : {}),
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(sanitizedError ? { error: sanitizedError } : {}),
        ...((status === 'new_host_key' || status === 'host_key_changed') &&
        result.algorithm &&
        result.fingerprint
          ? {
              offeredKey: {
                algorithm: result.algorithm,
                fingerprint: result.fingerprint,
                ...(result.publicKeyBase64 ? { publicKeyBase64: result.publicKeyBase64 } : {}),
                ...(result.hostPattern ? { hostPattern: result.hostPattern } : {}),
              },
            }
          : {}),
        ...(status === 'host_key_changed' && result.expectedFingerprint
          ? {
              expectedKey: {
                algorithm: result.expectedAlgorithm ?? 'ssh-key',
                fingerprint: result.expectedFingerprint,
                ...(result.expectedFile ? { trustedFile: result.expectedFile } : {}),
              },
            }
          : {}),
      }
      server.lastCheck = nextCheck

      if (result.remoteOs) server.remoteOs = result.remoteOs
      if (result.remoteOsLabel) server.remoteOsLabel = result.remoteOsLabel

      if (serverSignInMode(server) === 'ssh_config') {
        if (result.resolvedHost && isValidSshHost(result.resolvedHost)) {
          server.host = result.resolvedHost
        }
        if (result.resolvedPort && isValidSshPort(result.resolvedPort)) {
          server.port = result.resolvedPort
        }
        if (result.resolvedUsername && isValidSshUsername(result.resolvedUsername)) {
          server.username = result.resolvedUsername
        }
        if (result.resolvedProxyJump !== undefined) {
          if (result.resolvedProxyJump) server.proxyJump = result.resolvedProxyJump
          else delete server.proxyJump
        }
        if (
          (result.status === 'verified' || result.status === 'auth_failed') &&
          result.trustSource &&
          result.algorithm &&
          result.fingerprint
        ) {
          server.hostKey = {
            algorithm: result.algorithm,
            fingerprint: result.fingerprint,
            verifiedAt:
              server.hostKey?.fingerprint === result.fingerprint ? server.hostKey.verifiedAt : now,
            trustSource: result.trustSource,
            ...(result.trustedFile ? { trustedFile: result.trustedFile } : {}),
          }
        } else if (result.status === 'new_fingerprint') {
          delete server.hostKey
        }
      }
      changed = true
    }

    if (changed) await this.persistAndEmit()
    return this.snapshot()
  }

  async upsertCredential(input: SshCredentialUpsertInput): Promise<SshCredentialMeta> {
    const name = input.name.trim().slice(0, MAX_CRED_NAME_CHARS)
    if (!name) throw new Error('Credential name is required.')
    if (input.passphrase !== undefined && typeof input.passphrase !== 'string') {
      throw new TypeError('Passphrase must be a string.')
    }
    if (input.clearPassphrase !== undefined && typeof input.clearPassphrase !== 'boolean') {
      throw new TypeError('clearPassphrase must be a boolean.')
    }

    const existingIndex = input.id
      ? this.credentials.findIndex((c) => c.id === input.id && !c.deletedAt)
      : -1
    const existing = existingIndex >= 0 ? this.credentials[existingIndex] : undefined
    // Changing a credential's authType allocates a new ID so two synced devices never associate
    // the same ID with conflicting types (e.g. managed_key vs host-local key_file).
    const authTypeChanged = existing !== undefined && existing.authType !== input.authType
    const existingUsedByServer =
      authTypeChanged &&
      this.servers.some(
        (s) =>
          !s.deletedAt && s.credentialId === existing.id && serverSignInMode(s) !== 'ssh_config',
      )
    // Converting a secret-backed credential requires a writable secrets store so old secret
    // material cannot be left orphaned when retiring or replacing it.
    if (authTypeChanged && credentialMayStoreSecret(existing) && this.secrets.isReadOnly()) {
      this.secrets.assertWritable()
    }
    const retireExisting = authTypeChanged && !existingUsedByServer

    if (
      (!existing || (authTypeChanged && !retireExisting)) &&
      this.activeCredentialCount() >= MAX_SSH_CREDENTIALS
    ) {
      throw new Error(`Maximum of ${MAX_SSH_CREDENTIALS} credentials reached.`)
    }

    const id = authTypeChanged ? randomUUID() : (existing?.id ?? randomUUID())
    const now = Date.now()
    let keyAlgorithm = authTypeChanged ? undefined : existing?.keyAlgorithm
    let keyFingerprint = authTypeChanged ? undefined : existing?.keyFingerprint
    let hasPassphrase = authTypeChanged ? undefined : existing?.hasPassphrase
    let keyFilePath: string | undefined
    let agentProvider: SshAgentProvider | undefined
    let agentSocketPath: string | undefined
    let agentPublicKey: string | undefined

    if (input.authType === 'managed_key') {
      const keyPem = input.privateKey?.trim()
      if (keyPem) {
        const { deriveSshKeyFingerprint } = await import('./ssh-key-parse')
        const info = deriveSshKeyFingerprint(keyPem, input.passphrase)
        keyAlgorithm = info.algorithm
        keyFingerprint = info.fingerprint
        hasPassphrase = Boolean(input.passphrase)
        await this.secrets.set(id, {
          privateKey: keyPem,
          ...(input.passphrase ? { passphrase: input.passphrase } : {}),
        })
      } else if (existing?.authType !== input.authType || !this.secrets.has(id)) {
        if (existing?.authType === input.authType && this.secrets.isReadOnly()) {
          this.secrets.assertWritable()
        }
        throw new Error('Private key PEM is required.')
      }
      keyFilePath = undefined
    } else if (input.authType === 'managed_password') {
      if (input.password) {
        await this.secrets.set(id, { password: input.password })
      } else if (existing?.authType !== input.authType || !this.secrets.has(id)) {
        if (existing?.authType === input.authType && this.secrets.isReadOnly()) {
          this.secrets.assertWritable()
        }
        throw new Error('Password is required.')
      }
      keyAlgorithm = undefined
      keyFingerprint = undefined
      hasPassphrase = undefined
      keyFilePath = undefined
    } else if (input.authType === 'key_file') {
      const normalizedPath = input.keyFilePath ? normalizeSshKeyFilePath(input.keyFilePath) : ''
      if (!normalizedPath) throw new Error('Key file path is required.')
      const inspection = await inspectLocalSshKeyFile(normalizedPath)
      if (inspection.status !== 'valid') {
        throw new Error(sshKeyFileErrorMessage(inspection))
      }
      const nextPassphrase = input.passphrase ?? ''
      const clearPassphrase = input.clearPassphrase === true
      if (clearPassphrase && nextPassphrase) {
        throw new Error('Cannot set and clear passphrase at the same time.')
      }
      const editingExistingKeyFile = !authTypeChanged && existing?.authType === 'key_file'
      keyFilePath = normalizedPath
      keyAlgorithm = inspection.algorithm
      keyFingerprint = undefined
      let effectivePassphrase: string | undefined
      if (nextPassphrase) {
        await this.secrets.set(id, { passphrase: nextPassphrase })
        hasPassphrase = true
        effectivePassphrase = nextPassphrase
      } else if (clearPassphrase || !editingExistingKeyFile) {
        if (
          !authTypeChanged &&
          (!this.secrets.isReadOnly() || (existing && credentialMayStoreSecret(existing)))
        ) {
          await this.secrets.delete(id)
        }
        hasPassphrase = false
      } else {
        // Editing an existing key_file credential without providing or clearing a passphrase:
        // preserve any saved passphrase rather than deleting it.
        const savedPassphrase = this.secrets.isReadOnly()
          ? undefined
          : this.secrets.get(id)?.passphrase
        hasPassphrase = this.secrets.isReadOnly()
          ? Boolean(existing.hasPassphrase)
          : Boolean(savedPassphrase)
        effectivePassphrase = savedPassphrase
      }
      // Best-effort derive public key fingerprint for display (encrypted keys without passphrase skip).
      const resolvedKeyPath = resolveLocalSshKeyPath(normalizedPath)
      if (resolvedKeyPath) {
        try {
          const pem = await readFile(resolvedKeyPath, 'utf8')
          const { deriveSshKeyFingerprint } = await import('./ssh-key-parse')
          const derived = deriveSshKeyFingerprint(pem, effectivePassphrase)
          keyAlgorithm = derived.algorithm
          keyFingerprint = derived.fingerprint
        } catch {
          // Leave fingerprint undefined when encrypted key cannot be decrypted without passphrase.
        }
      }
    } else if (input.authType === 'ssh_agent') {
      const provider: SshAgentProvider = input.agentProvider ?? 'system'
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
        const { parseSshPublicKeyFilter } = await import('./ssh-key-parse')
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
      if (
        !authTypeChanged &&
        (!this.secrets.isReadOnly() || (existing && credentialMayStoreSecret(existing)))
      ) {
        await this.secrets.delete(id)
      }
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

    const prevMeta =
      !authTypeChanged && existingIndex >= 0 ? this.credentials[existingIndex] : undefined
    const prevRetiredUpdatedAt = retireExisting && existing ? existing.updatedAt : undefined
    if (!authTypeChanged && existingIndex >= 0) {
      this.credentials[existingIndex] = meta
    } else {
      this.credentials.push(meta)
      if (retireExisting && existing) {
        existing.deletedAt = now
        existing.updatedAt = now
      }
    }

    try {
      await this.persistAndEmit()
    } catch (error) {
      if (!authTypeChanged && existingIndex >= 0) {
        if (this.credentials[existingIndex] === meta && prevMeta) {
          this.credentials[existingIndex] = prevMeta
        }
      } else {
        const idx = this.credentials.indexOf(meta)
        if (idx >= 0) this.credentials.splice(idx, 1)
        if (retireExisting && existing && existing.deletedAt === now) {
          delete existing.deletedAt
          if (prevRetiredUpdatedAt !== undefined) existing.updatedAt = prevRetiredUpdatedAt
        }
      }
      throw error
    }
    if (retireExisting && existing && !this.secrets.isReadOnly()) {
      await this.secrets.delete(existing.id)
    }
    return { ...meta }
  }

  /**
   * Upserts portable SSH credential metadata (`managed_key` or `managed_password`) synced from
   * another device, preserving the remote id without touching `ssh-secrets.json` or local paths.
   */
  async upsertSyncedCredential(input: {
    id: string
    name: string
    authType: 'managed_key' | 'managed_password'
    keyAlgorithm?: string
    keyFingerprint?: string
    hasPassphrase?: boolean
  }): Promise<SshCredentialMeta> {
    if (typeof input.id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(input.id)) {
      throw new Error('Invalid synced credential id.')
    }
    const name = input.name.trim().slice(0, MAX_CRED_NAME_CHARS)
    if (!name) throw new Error('Credential name is required.')
    if (input.authType !== 'managed_key' && input.authType !== 'managed_password') {
      throw new Error('Only managed SSH credentials can be synced.')
    }

    const existingIndex = this.credentials.findIndex((c) => c.id === input.id)
    const existing = existingIndex >= 0 ? this.credentials[existingIndex] : undefined
    if (existing && !existing.deletedAt && !isPortableSshAuthType(existing.authType)) {
      throw new SshCredentialSourceConflictError(input.id, existing.authType)
    }
    const isActivating = !existing || Boolean(existing.deletedAt)
    if (isActivating && this.activeCredentialCount() >= MAX_SSH_CREDENTIALS) {
      throw new Error(`Maximum of ${MAX_SSH_CREDENTIALS} credentials reached.`)
    }

    const keyAlgorithm =
      input.authType === 'managed_key' &&
      typeof input.keyAlgorithm === 'string' &&
      input.keyAlgorithm.trim().length > 0
        ? input.keyAlgorithm.trim().slice(0, 64)
        : undefined
    const keyFingerprint =
      input.authType === 'managed_key' &&
      typeof input.keyFingerprint === 'string' &&
      input.keyFingerprint.trim().length > 0
        ? input.keyFingerprint.trim().slice(0, 128)
        : undefined
    const hasPassphrase =
      input.authType === 'managed_key' && typeof input.hasPassphrase === 'boolean'
        ? input.hasPassphrase
        : undefined

    if (
      existing &&
      !existing.deletedAt &&
      existing.name === name &&
      existing.authType === input.authType &&
      existing.keyAlgorithm === keyAlgorithm &&
      existing.keyFingerprint === keyFingerprint &&
      existing.hasPassphrase === hasPassphrase
    ) {
      return { ...existing }
    }

    const meta: SshCredentialMeta = {
      id: input.id,
      name,
      authType: input.authType,
      ...(keyAlgorithm ? { keyAlgorithm } : {}),
      ...(keyFingerprint ? { keyFingerprint } : {}),
      ...(hasPassphrase !== undefined ? { hasPassphrase } : {}),
      updatedAt: Date.now(),
    }

    const prevMeta = existingIndex >= 0 ? this.credentials[existingIndex] : undefined
    if (existingIndex >= 0) {
      this.credentials[existingIndex] = meta
    } else {
      this.credentials.push(meta)
    }

    try {
      await this.persistAndEmit()
    } catch (error) {
      if (existingIndex >= 0) {
        if (this.credentials[existingIndex] === meta && prevMeta) {
          this.credentials[existingIndex] = prevMeta
        }
      } else {
        const idx = this.credentials.indexOf(meta)
        if (idx >= 0) this.credentials.splice(idx, 1)
      }
      throw error
    }
    return { ...meta }
  }

  async deleteCredential(id: string): Promise<SshVaultSnapshot> {
    const cred = this.credentials.find((c) => c.id === id && !c.deletedAt)
    if (!cred) return this.snapshot()
    const users = this.servers.filter(
      (s) => !s.deletedAt && s.credentialId === id && serverSignInMode(s) !== 'ssh_config',
    )
    if (users.length > 0) {
      // Deleting a login never silently unbinds servers: they would stop signing in.
      throw new Error(
        `This login is still used by ${users.map((s) => s.name?.trim() || s.alias).join(', ')}.`,
      )
    }
    if (this.secrets.isReadOnly() && credentialMayStoreSecret(cred)) {
      // Fail before mutating ssh-servers.json so metadata stays consistent with the read-only secrets file.
      this.secrets.assertWritable()
    }
    const prevCredUpdatedAt = cred.updatedAt
    const detachedServers: Array<{ server: ManagedSshServer; prevUpdatedAt: number }> = []
    const now = Date.now()
    cred.deletedAt = now
    cred.updatedAt = now
    for (const server of this.servers) {
      if (!server.deletedAt && server.credentialId === id) {
        detachedServers.push({ server, prevUpdatedAt: server.updatedAt })
        delete server.credentialId
        server.updatedAt = now
      }
    }
    try {
      await this.persistAndEmit()
    } catch (error) {
      if (cred.deletedAt === now) {
        delete cred.deletedAt
        cred.updatedAt = prevCredUpdatedAt
      }
      for (const { server, prevUpdatedAt } of detachedServers) {
        if (!server.deletedAt && server.credentialId === undefined && server.updatedAt === now) {
          server.credentialId = id
          server.updatedAt = prevUpdatedAt
        }
      }
      throw error
    }
    if (!this.secrets.isReadOnly()) {
      await this.secrets.delete(id)
    }
    return this.snapshot()
  }

  /** Soft-deletes synced portable credentials only; never deletes host-local key_file/ssh_agent entries. */
  async deleteSyncedCredentials(ids: readonly string[]): Promise<SshVaultSnapshot> {
    const targetSet = new Set(ids)
    const now = Date.now()
    const deletedCreds: Array<{ cred: SshCredentialMeta; prevUpdatedAt: number }> = []

    for (const cred of this.credentials) {
      if (
        !cred.deletedAt &&
        targetSet.has(cred.id) &&
        (cred.authType === 'managed_key' || cred.authType === 'managed_password')
      ) {
        deletedCreds.push({ cred, prevUpdatedAt: cred.updatedAt })
        cred.deletedAt = now
        cred.updatedAt = now
      }
    }
    if (deletedCreds.length === 0) return this.snapshot()

    const deletedSet = new Set(deletedCreds.map((entry) => entry.cred.id))
    const detachedServers: Array<{
      server: ManagedSshServer
      prevCredentialId: string
      prevUpdatedAt: number
    }> = []
    for (const server of this.servers) {
      if (!server.deletedAt && server.credentialId && deletedSet.has(server.credentialId)) {
        detachedServers.push({
          server,
          prevCredentialId: server.credentialId,
          prevUpdatedAt: server.updatedAt,
        })
        delete server.credentialId
        server.updatedAt = now
      }
    }
    try {
      await this.persistAndEmit()
    } catch (error) {
      for (const { cred, prevUpdatedAt } of deletedCreds) {
        if (cred.deletedAt === now) {
          delete cred.deletedAt
          cred.updatedAt = prevUpdatedAt
        }
      }
      for (const { server, prevCredentialId, prevUpdatedAt } of detachedServers) {
        if (!server.deletedAt && server.credentialId === undefined && server.updatedAt === now) {
          server.credentialId = prevCredentialId
          server.updatedAt = prevUpdatedAt
        }
      }
      throw error
    }
    if (!this.secrets.isReadOnly()) {
      for (const { cred } of deletedCreds) {
        await this.secrets.delete(cred.id)
      }
    }
    return this.snapshot()
  }

  /** Reads host topology from `~/.ssh/config` via the OpenSSH parser, including Git-only hosts. */
  async discoverFromSshConfig(options?: {
    home?: string
    file?: string
    platform?: NodeJS.Platform
    resolve?: Resolve
  }): Promise<SshConfigDiscoveryResult> {
    const mergedOptions =
      this.sshConfigOptions || options ? { ...this.sshConfigOptions, ...options } : undefined
    const result = await listSshConfigEntries(mergedOptions)
    if (result.state !== 'ok') {
      return { state: 'failed', reason: result.reason }
    }
    const existingAliases = new Set(
      this.servers.filter((s) => !s.deletedAt).map((s) => s.alias.toLowerCase()),
    )
    const candidates: SshImportCandidate[] = result.entries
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
        source: 'ssh_config' as const,
        configFile: h.configFile,
        ...(h.proxyJump ? { jumpAlias: h.proxyJump } : {}),
        ...(h.gitOnly ? { gitOnly: true } : {}),
        alreadyAdded: existingAliases.has(h.alias.toLowerCase()),
      }))
    return {
      state: 'ok',
      candidates,
      ...(result.nonAscii ? { nonAsciiHosts: result.nonAscii } : {}),
    }
  }

  /** Bulk imports candidates, defaulting config imports to system SSH and wiring jump hosts. */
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
    const needsConfigCheck = candidates.some(
      (c) =>
        isRecord(c) &&
        c.source === 'ssh_config' &&
        typeof c.configFile === 'string' &&
        c.configFile.trim().length > 0,
    )
    const trustedConfigFiles = needsConfigCheck
      ? await this.discoverTrustedSshConfigSet()
      : undefined

    for (const c of candidates) {
      if (
        !isRecord(c) ||
        typeof c.alias !== 'string' ||
        typeof c.host !== 'string' ||
        typeof c.username !== 'string' ||
        typeof c.port !== 'number'
      ) {
        continue
      }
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
      const rawGroups = Array.isArray(c.groups)
        ? c.groups.filter((g): g is string => typeof g === 'string')
        : []
      const groups = normalizeSshGroups([...rawGroups, ...(options.group ? [options.group] : [])])
      const fromConfig = c.source === 'ssh_config'
      const signIn: SshSignInMode =
        options.signIn ??
        (options.credentialId ? 'credential' : fromConfig ? 'ssh_config' : 'credential')
      const verifiedConfigFile =
        fromConfig && typeof c.configFile === 'string' && c.configFile.trim().length > 0
          ? await this.verifyTrustedConfigFile(c.configFile, trustedConfigFiles)
          : null
      const record: ManagedSshServer = {
        id: randomUUID(),
        alias: c.alias,
        host: c.host,
        port: c.port,
        username: c.username,
        groups,
        tier: options.tier ?? (c.tier === 'production' ? 'production' : 'standard'),
        note: (typeof c.note === 'string' ? c.note : '').trim().slice(0, MAX_NOTE_CHARS),
        signIn,
        source: fromConfig ? 'ssh_config' : 'manual',
        ...(fromConfig && typeof c.jumpAlias === 'string' && c.jumpAlias
          ? { proxyJump: c.jumpAlias }
          : {}),
        ...(verifiedConfigFile ? { configFile: verifiedConfigFile } : {}),
        ...(signIn === 'credential' && options.credentialId
          ? { credentialId: options.credentialId }
          : {}),
        updatedAt: now,
      }
      this.servers.push(record)
      imported.push(record)
      if (typeof c.jumpAlias === 'string' && c.jumpAlias) {
        pendingJumps.push({ server: record, jumpAlias: c.jumpAlias })
      }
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
    const run = async (): Promise<void> => {
      if (this.unread) return
      const fileData: VaultFile = {
        version: 1,
        enabled: this.enabled,
        ...(this.configSignInMigrated ? { configSignInMigrated: true } : {}),
        servers: this.servers,
        credentials: this.credentials,
      }
      return writeFileAtomic(this.file, `${JSON.stringify(fileData, null, 2)}\n`)
    }
    const next = this.writeQueue.then(run, run)
    this.writeQueue = next.catch(() => {})
    await next
    this.onChanged(this.snapshot())
  }
}
