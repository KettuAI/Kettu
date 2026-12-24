// Shared types, validation rules, batch CSV parsing, and command safety helpers for Managed SSH
// Servers. Servers and credentials stay local to each host; secrets never cross to clients.

export type SshServerTier = 'standard' | 'production'
export type SshSignInMode = 'ssh_config' | 'credential'
export type SshServerSource = 'ssh_config' | 'manual'
export type SshHostKeyTrustSource = 'user_known_hosts' | 'kettu_known_hosts' | 'vault'
export type SshRemoteOsFamily = 'linux' | 'darwin' | 'windows' | 'other'
export type SshServerCheckStatus =
  'ready' | 'signin_failed' | 'new_host_key' | 'host_key_changed' | 'unreachable' | 'git_only'
export type SshAuthFailureReason =
  | 'password_required'
  | 'publickey_rejected'
  | 'too_many_failures'
  | 'no_credential'
  | 'unsupported_key_format'
  | 'key_file_missing'
  | 'key_file_unreadable'
  | 'passphrase_required'
  | 'passphrase_invalid'
  | 'agent_unavailable'
  | 'other'
export type SshProbeErrorCode =
  | 'unsupported_key_format'
  | 'key_file_missing'
  | 'key_file_unreadable'
  | 'passphrase_required'
  | 'passphrase_invalid'
  | 'auth_failed'
  | 'password_required'
  | 'publickey_rejected'
  | 'too_many_failures'
  | 'no_credential'
  | 'agent_unavailable'
  | 'host_key_untrusted'
  | 'host_key_changed'
  | 'timeout'
  | 'dns_failed'
  | 'connection_refused'
  | 'no_route'
  | 'network_unreachable'
  | 'jump_host_failed'
  | 'connection_closed'
  | 'ssh_config_missing'
  | 'ssh_client_missing'
  /** The server asked the user to sign in, which was not completed. */
  | 'sign_in_needed'
  /** The server did not accept what the user filled in. */
  | 'sign_in_rejected'
  | 'unknown'
export type SshKeyFileValidationStatus =
  | 'valid'
  | 'invalid_path'
  | 'not_found'
  | 'unreadable'
  | 'is_directory'
  | 'not_regular_file'
  | 'empty'
  | 'too_large'
  | 'unsupported_ppk'
  | 'public_key'
  | 'unsupported_format'
export type SshKeyFileFormat = 'openssh' | 'pem'
export interface SshKeyFileInspection {
  status: SshKeyFileValidationStatus
  /** Detected private key format when `status === 'valid'`. */
  format?: SshKeyFileFormat
  /** True when the private key header indicates encryption requiring a passphrase. */
  encrypted?: boolean
  /** Key algorithm parsed from unencrypted header metadata when available. */
  algorithm?: string
}
export type SshAuthType = 'managed_key' | 'managed_password' | 'key_file' | 'ssh_agent'
/** SSH agent source preset: system SSH_AUTH_SOCK (default), 1Password, or a custom socket path. */
export type SshAgentProvider = '1password' | 'system' | 'custom'
export type SshAccessLevel = 'read' | 'exec'
/** Lease duration in minutes; 0 means valid until the session ends or is revoked. */
export type SshLeaseDurationMinutes = 15 | 30 | 0
export type SshAuditAction =
  'grant' | 'revoke' | 'read_file' | 'exec' | 'list_ports' | 'port_forward' | 'blocked'

/** Hard caps shared between main, agent-host and renderer. */
export const MAX_MANAGED_SSH_SERVERS = 500
export const MAX_SSH_CREDENTIALS = 100
export const MAX_SSH_ALIAS_CHARS = 64
/** Display names are free text in any language, shown in the list, approvals and the audit log. */
export const MAX_SSH_SERVER_NAME_CHARS = 40
/** How long the Add dialog waits for a server to answer before calling it unreachable. */
export const SSH_DRAFT_PROBE_TIMEOUT_MS = 10_000
export const MAX_SSH_JUMP_HOPS = 3
export const MAX_SSH_COMMAND_BYTES = 16 * 1024
export const MAX_SSH_READ_LINES = 2000
export const MAX_SSH_READ_BYTES = 100 * 1024
export const MAX_SSH_EXEC_OUTPUT_BYTES = 64 * 1024
export const MAX_SSH_BATCH_CONCURRENCY = 5
export const SSH_CANARY_THRESHOLD = 3
export const DEFAULT_SSH_EXEC_TIMEOUT_SEC = 60
export const MAX_SSH_EXEC_TIMEOUT_SEC = 300
export const DEFAULT_SSH_LEASE_MINUTES: SshLeaseDurationMinutes = 30
export const SSH_APPROVAL_WAIT_MS = 10 * 60_000
/** 单会话允许同时保持的 SSH 本地端口转发隧道上限。 */
export const MAX_SSH_PORT_FORWARDS_PER_SESSION = 8
/** 单主机全局允许同时保持的 SSH 本地端口转发隧道上限。 */
export const MAX_SSH_PORT_FORWARDS_TOTAL = 20
/** 显式指定本地转发端口时的最小非特权端口（省略或传 0 表示随机分配）。 */
export const MIN_SSH_LOCAL_FORWARD_PORT = 1024
export const MAX_SSH_PORT_NUMBER = 65535

/** Verified remote host public key fingerprint, checked on every connection. */
export interface SshHostKey {
  algorithm: string
  /** OpenSSH SHA-256 format, e.g. `SHA256:...`. */
  fingerprint: string
  verifiedAt: number
  /** Where this host key is trusted; omitted on legacy ssh2 records (treated as `'vault'`). */
  trustSource?: SshHostKeyTrustSource
  /** Path to the known_hosts file trusting this key, when trusted via OpenSSH known_hosts. */
  trustedFile?: string
}

/** Host key offered by a server during a check when unverified or changed. */
export interface SshOfferedHostKey {
  algorithm: string
  fingerprint: string
  /** Base64 wire public key blob, used to write Kettu's known_hosts file on Trust. */
  publicKeyBase64?: string
  /** Resolved OpenSSH known_hosts host pattern (e.g. `192.168.2.1` or `[host]:2222`). */
  hostPattern?: string
}

/** Expected host key summary recorded when a check detects a host key mismatch. */
export interface SshExpectedHostKey {
  algorithm: string
  fingerprint: string
  trustedFile?: string
}

/** Persisted summary of the last connectivity and host-key check for one server. */
export interface SshServerCheckState {
  status: SshServerCheckStatus
  checkedAt: number
  latencyMs?: number
  /** Short cause for `unreachable` taken from ssh's output (e.g. `timed out`). */
  unreachableCause?: string
  authReason?: SshAuthFailureReason
  /** Structured failure classification preserved across probe backends. */
  errorCode?: SshProbeErrorCode
  error?: string
  offeredKey?: SshOfferedHostKey
  expectedKey?: SshExpectedHostKey
}

/**
 * Credential metadata visible to settings clients. Secret values (private key PEM, passphrase,
 * password) are kept in `ssh-secrets.json` and pushed only to agent-host memory.
 */
export interface SshCredentialMeta {
  id: string
  name: string
  authType: SshAuthType
  /** Derived public key algorithm (e.g. `ssh-ed25519`) for managed keys. */
  keyAlgorithm?: string
  /** Derived SHA-256 public key fingerprint for display. */
  keyFingerprint?: string
  hasPassphrase?: boolean
  /** Local file path when `authType === 'key_file'` (host-local only, never synced). */
  keyFilePath?: string
  /** SSH agent source preset when `authType === 'ssh_agent'` (defaults to `'system'`). */
  agentProvider?: SshAgentProvider
  /** 当 `authType === 'ssh_agent'` 时的自定义本地套接字或 Windows 命名管道路径。 */
  agentSocketPath?: string
  /** 可选公钥过滤（OpenSSH 公钥文本或 `SHA256:...` 指纹），用于限定 Agent 仅提供单把密钥。 */
  agentPublicKey?: string
  updatedAt: number
  /** Soft-delete tombstone retained for forward-compatible sync. */
  deletedAt?: number
}

/** Secret material kept strictly on the host (main/daemon -> agent-host memory). */
export interface SshCredentialSecret {
  privateKey?: string
  passphrase?: string
  password?: string
}

/** All credential secrets keyed by credential id, pushed to agent-host over host control. */
export interface SshSecretsPush {
  byId: Record<string, SshCredentialSecret>
  plainText: boolean
}

/** One managed remote SSH target stored on this host. */
export interface ManagedSshServer {
  id: string
  /**
   * Internal ASCII id agents and `ssh` use: generated for servers added by hand, the Host alias
   * for servers from `~/.ssh/config`. The list shows `name` when there is one.
   */
  alias: string
  /** Optional display name, any text (see `sshServerDisplayName`). */
  name?: string
  host: string
  port: number
  username: string
  groups: string[]
  tier: SshServerTier
  note: string
  /** How Kettu connects: system `ssh <alias>` or a Kettu vault credential. */
  signIn?: SshSignInMode
  /** Origin of this entry (`'ssh_config'` keeps its resolved address read-only). */
  source?: SshServerSource
  /** Resolved ProxyJump target from `~/.ssh/config` for display. */
  proxyJump?: string
  /** Path to the SSH config file defining this host alias. */
  configFile?: string
  jumpServerId?: string
  credentialId?: string
  hostKey?: SshHostKey
  /** Last detected remote OS family and label from a check. */
  remoteOs?: SshRemoteOsFamily
  remoteOsLabel?: string
  /** Last connectivity / host-key check outcome. */
  lastCheck?: SshServerCheckState
  updatedAt: number
  /** Soft-delete tombstone retained for forward-compatible sync. */
  deletedAt?: number
}

/** Returns the effective sign-in mode for a server (`'ssh_config'` vs `'credential'`). */
export function serverSignInMode(server: Pick<ManagedSshServer, 'signIn'>): SshSignInMode {
  return server.signIn === 'ssh_config' ? 'ssh_config' : 'credential'
}

/** True when this server originates from `~/.ssh/config` (address managed in config). */
export function isConfigSshServer(server: Pick<ManagedSshServer, 'source' | 'signIn'>): boolean {
  return server.source === 'ssh_config' || server.signIn === 'ssh_config'
}

/** Safe client-facing snapshot of this host's managed SSH configuration (no secret material). */
export interface SshVaultSnapshot {
  enabled: boolean
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  /** True when the host stores secrets in a 0600 file without OS keychain encryption (e.g. daemon). */
  plainTextSecrets: boolean
}

/** Active session-scoped SSH access lease. */
export interface SshAccessLease {
  id: string
  sessionId: string
  agentName: string
  /** Concrete server ids resolved and frozen when the user approved the lease. */
  serverIds: string[]
  serverAliases: string[]
  groupLabel?: string
  tier: SshServerTier
  level: SshAccessLevel
  createdAt: number
  /** Unix ms expiration, or null for the lifetime of the session. */
  expiresAt: number | null
  approvedByDevice: string
}

/** Parameters for `ssh.revokeLease`: revoke one lease by id, or revoke all active leases. */
export type SshRevokeLeaseParams =
  { leaseId: string; all?: false } | { all: true; leaseId?: undefined }

/** Builds the `ssh.revokeLease` RPC payload for revoking one lease or all active leases. */
export function buildSshRevokeLeaseParams(
  lease?: Pick<SshAccessLease, 'id'> | null,
): SshRevokeLeaseParams {
  return lease ? { leaseId: lease.id } : { all: true }
}

/** 远端 SSH 主机上探测到的活跃 TCP LISTEN 监听端口。 */
export interface SshRemoteListeningPort {
  port: number
  bindAddress: string
  pid: number | null
  process: string
  command: string
}

/** 活跃的托管 SSH 本地 127.0.0.1 端口转发隧道快照。 */
export interface SshPortForward {
  id: string
  sessionId: string
  serverId: string
  serverAlias: string
  /** 仅允许远端回环地址：127.0.0.1 / ::1 / localhost。 */
  remoteHost: '127.0.0.1' | '::1' | 'localhost'
  remotePort: number
  /** 严格绑定在宿主机的 127.0.0.1 回环接口。 */
  localHost: '127.0.0.1'
  localPort: number
  /** 可直接交给内置浏览器预览的本地地址（如 http://127.0.0.1:54321）。 */
  previewUrl: string
  createdAt: number
}

/** One local append-only SSH audit event (no credentials, no command output bodies). */
export interface SshAuditRecord {
  id: string
  timestamp: number
  hostName: string
  sessionId: string
  agentName: string
  action: SshAuditAction
  servers: string[]
  tier?: SshServerTier
  command?: string
  path?: string
  summary: string
  exitCodes?: Record<string, number | null>
  approvedByDevice?: string
  ok: boolean
}

/** Result of probing one server's connectivity and host key fingerprint. */
export interface SshTestResult {
  serverId: string
  alias: string
  host: string
  port: number
  username: string
  jumpAlias?: string
  status:
    | 'verified'
    | 'new_fingerprint'
    | 'mismatch'
    | 'auth_failed'
    | 'git_only'
    | 'unreachable'
    | 'error'
  algorithm?: string
  fingerprint?: string
  /** Base64 wire public key blob for writing into Kettu's known_hosts file on Trust. */
  publicKeyBase64?: string
  /** Resolved OpenSSH known_hosts host pattern for this server. */
  hostPattern?: string
  trustSource?: SshHostKeyTrustSource
  trustedFile?: string
  expectedAlgorithm?: string
  expectedFingerprint?: string
  expectedFile?: string
  remoteOs?: SshRemoteOsFamily
  remoteOsLabel?: string
  unreachableCause?: string
  authReason?: SshAuthFailureReason
  /** Structured failure classification preserved across probe backends. */
  errorCode?: SshProbeErrorCode
  /** Refreshed values resolved from `ssh -G <alias>` during a system-ssh check. */
  resolvedHost?: string
  resolvedPort?: number
  resolvedUsername?: string
  resolvedProxyJump?: string
  latencyMs?: number
  error?: string
}

/** Input entry for trusting or replacing a server's host key. */
export interface SshTrustHostKeyEntry {
  serverId: string
  algorithm: string
  fingerprint: string
  publicKeyBase64?: string
  hostPattern?: string
  replace?: boolean
}

/** Candidate parsed from `~/.ssh/config` or batch CSV for bulk import. */
export interface SshImportCandidate {
  alias: string
  host: string
  port: number
  username: string
  groups: string[]
  tier: SshServerTier
  note?: string
  jumpAlias?: string
  source?: SshServerSource
  configFile?: string
  /** True when the host only serves Git (user `git` or a known code host). */
  gitOnly?: boolean
  alreadyAdded?: boolean
}

/** What the import list finds in `~/.ssh/config`. */
export type SshConfigDiscoveryResult =
  | {
      state: 'ok'
      candidates: SshImportCandidate[]
      /** Hosts it cannot offer, as their `Host` name is not ASCII; older hosts leave it out. */
      nonAsciiHosts?: string[]
    }
  | { state: 'failed'; reason: string }

export interface SshServerUpsertInput {
  id?: string
  /** Omitted for a new server added by hand: the vault generates one from the address. */
  alias?: string
  /** Display name; null or empty clears it. Omitted keeps the current one on edits. */
  name?: string | null
  host: string
  port?: number
  username: string
  groups?: string[]
  tier: SshServerTier
  note?: string
  signIn?: SshSignInMode
  source?: SshServerSource
  proxyJump?: string | null
  configFile?: string | null
  jumpServerId?: string | null
  credentialId?: string | null
}

export interface SshCredentialUpsertInput {
  id?: string
  name: string
  authType: SshAuthType
  privateKey?: string
  passphrase?: string
  /** Explicitly removes a saved passphrase when editing an existing `key_file` credential. */
  clearPassphrase?: boolean
  password?: string
  keyFilePath?: string
  agentProvider?: SshAgentProvider
  agentSocketPath?: string
  agentPublicKey?: string
}

export interface SshBulkUpdatePatch {
  addGroup?: string
  replaceGroups?: string[]
  tier?: SshServerTier
  signIn?: SshSignInMode
  credentialId?: string | null
}

export interface SshBatchImportOptions {
  group?: string
  tier?: SshServerTier
  signIn?: SshSignInMode
  credentialId?: string | null
}

export interface SshAuditQuery {
  action?: SshAuditAction | 'all'
  query?: string
  limit?: number
}

export type SshAliasError =
  'empty' | 'nonAscii' | 'whitespace' | 'invalidChars' | 'invalidStart' | 'tooLong'

const ALIAS_ALLOWED_RE = /^[A-Za-z0-9._-]+$/
const ALIAS_ALLOWED_WITH_SPACE_RE = /^[A-Za-z0-9._\s-]+$/
const ALIAS_START_RE = /^[A-Za-z0-9]/
const HOST_RE = /^[A-Za-z0-9._:-]{1,253}$/
// Allow Unicode letters, numbers, combining marks (for scripts such as Devanagari/Thai and NFD
// accents), and POSIX-safe ._- while rejecting leading '-', whitespace, control/invisible chars,
// and shell or user@host delimiters.
const USER_RE = /^[\p{L}\p{N}._][\p{L}\p{N}\p{M}._-]{0,63}$/u
const USER_IGNORABLE_RE = /\p{Default_Ignorable_Code_Point}/u
// Group names are shown as headings, so any language works; no spaces or punctuation beyond ._-.
const GROUP_RE = /^[\p{L}\p{N}._-][\p{L}\p{N}\p{M}._-]{0,47}$/u

/** Characters that can disguise what a shell command actually executes. */
const DISGUISE_CONTROL_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true
  }
  return false
}

/**
 * Validates a managed SSH server alias, returning null when valid or a specific error code.
 * Rules: starts with an ASCII letter or digit, uses only ASCII letters, digits, `.`, `_`, or `-`,
 * and is at most `MAX_SSH_ALIAS_CHARS` characters long.
 */
export function validateSshAlias(alias: string): SshAliasError | null {
  if (alias.length === 0) return 'empty'
  if (!ALIAS_ALLOWED_RE.test(alias)) {
    if (hasNonAscii(alias)) return 'nonAscii'
    if (/\s/.test(alias) && ALIAS_ALLOWED_WITH_SPACE_RE.test(alias)) return 'whitespace'
    return 'invalidChars'
  }
  if (!ALIAS_START_RE.test(alias)) return 'invalidStart'
  if (alias.length > MAX_SSH_ALIAS_CHARS) return 'tooLong'
  return null
}

/** Plain English validation reason for SSH server alias errors. */
export function sshAliasErrorMessage(error: SshAliasError, alias?: string): string {
  const prefix = alias ? `Invalid server alias "${alias}": ` : 'Invalid server alias: '
  switch (error) {
    case 'empty':
      return `Server alias is required. Start with an ASCII letter or digit and use only letters, digits, ".", "_", or "-" (max ${MAX_SSH_ALIAS_CHARS} characters).`
    case 'nonAscii':
      return `${prefix}only ASCII letters, digits, ".", "_", and "-" are allowed (no non-ASCII characters, max ${MAX_SSH_ALIAS_CHARS} characters).`
    case 'whitespace':
      return `${prefix}spaces are not allowed. Start with an ASCII letter or digit and use only letters, digits, ".", "_", or "-" (max ${MAX_SSH_ALIAS_CHARS} characters).`
    case 'invalidChars':
      return `${prefix}contains unsupported characters. Use only ASCII letters, digits, ".", "_", or "-" (max ${MAX_SSH_ALIAS_CHARS} characters).`
    case 'invalidStart':
      return `${prefix}must start with an ASCII letter or digit (A-Z, a-z, 0-9).`
    case 'tooLong':
      return `${prefix}must be at most ${MAX_SSH_ALIAS_CHARS} characters.`
  }
}

export function isValidSshAlias(alias: string): boolean {
  return validateSshAlias(alias) === null
}

export function isValidSshHost(host: string): boolean {
  return HOST_RE.test(host) && !host.startsWith('-')
}

export function isValidSshUsername(username: string): boolean {
  return USER_RE.test(username) && !username.startsWith('-') && !USER_IGNORABLE_RE.test(username)
}

export function isValidSshPort(port: number): boolean {
  return Number.isSafeInteger(port) && port >= 1 && port <= MAX_SSH_PORT_NUMBER
}

export type SshManualServerField = 'alias' | 'host' | 'username' | 'port' | 'jump'

export type SshManualServerValidationError =
  | { field: 'alias'; code: SshAliasError | 'duplicate' }
  | { field: 'host'; code: 'invalidHost' }
  | { field: 'username'; code: 'invalidUsername' }
  | { field: 'port'; code: 'invalidPort' }
  | { field: 'jump'; code: 'invalidJump'; message: string }

export interface SshManualServerDraft {
  alias: string
  host: string
  username: string
  port: string
  jumpServerId?: string | null
}

export type SshManualServerValidationResult =
  | {
      ok: true
      alias: string
      host: string
      username: string
      port: number
      jumpServerId: string | null
    }
  | {
      ok: false
      error: SshManualServerValidationError
    }

const DIGITS_ONLY_RE = /^\d+$/
const ELECTRON_IPC_ERROR_PREFIX_RE =
  /^Error invoking remote method ['"][^'"]+['"]:\s*(?:[A-Za-z]*Error:\s*)?/

/**
 * Validates manually entered SSH server fields before invoking IPC so dialog forms can display
 * field-specific inline errors rather than failing opaquely after submission.
 */
export function validateManualSshServerInput(
  draft: SshManualServerDraft,
  existingServers: readonly ManagedSshServer[],
  options?: { editingServerId?: string },
): SshManualServerValidationResult {
  const alias = draft.alias.trim()
  const aliasError = validateSshAlias(alias)
  if (aliasError) {
    return { ok: false, error: { field: 'alias', code: aliasError } }
  }

  const editingServerId = options?.editingServerId
  const lowerAlias = alias.toLowerCase()
  const duplicate = existingServers.some(
    (s) => !s.deletedAt && s.id !== editingServerId && s.alias.toLowerCase() === lowerAlias,
  )
  if (duplicate) {
    return { ok: false, error: { field: 'alias', code: 'duplicate' } }
  }

  const host = draft.host.trim()
  if (!isValidSshHost(host)) {
    return { ok: false, error: { field: 'host', code: 'invalidHost' } }
  }

  const username = draft.username.trim()
  if (!isValidSshUsername(username)) {
    return { ok: false, error: { field: 'username', code: 'invalidUsername' } }
  }

  const rawPort = draft.port.trim()
  let port = 22
  if (rawPort.length > 0) {
    if (!DIGITS_ONLY_RE.test(rawPort)) {
      return { ok: false, error: { field: 'port', code: 'invalidPort' } }
    }
    const parsedPort = Number(rawPort)
    if (!isValidSshPort(parsedPort)) {
      return { ok: false, error: { field: 'port', code: 'invalidPort' } }
    }
    port = parsedPort
  }

  const jumpServerId = draft.jumpServerId?.trim() || null
  if (jumpServerId) {
    const jumpError = validateJumpChain(existingServers, editingServerId, jumpServerId)
    if (jumpError) {
      return { ok: false, error: { field: 'jump', code: 'invalidJump', message: jumpError } }
    }
  }

  return { ok: true, alias, host, username, port, jumpServerId }
}

/** Formats an IPC or validation failure into a clean user-facing error message inside SSH dialogs. */
export function formatSshDialogError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const cleaned = raw.replace(ELECTRON_IPC_ERROR_PREFIX_RE, '').trim()
  return cleaned || raw.trim()
}

const MAX_RAW_SSH_ERROR_CHARS = 1024
const PEM_PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi
const PUTTY_KEY_BODY_RE = /(?:Public|Private)-Lines:\s*\d+[\s\S]*?(?:Private-MAC:\s*\S+|$)/gi
const INLINE_SECRET_ASSIGN_RE =
  /\b(passphrase|password|passwd|secret|private[_-]?key)\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi
const JSON_SECRET_FIELD_RE =
  /(["'])(passphrase|password|passwd|secret|private[_-]?key)\1\s*:\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,}\]]+)/gi
// eslint-disable-next-line no-control-regex
const RAW_ERROR_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

/**
 * Strips any private key material, passphrases, passwords, and unsafe control characters from raw
 * SSH error text before storing or showing it for troubleshooting.
 */
export function sanitizeSshRawError(raw: string): string {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(PEM_PRIVATE_KEY_BLOCK_RE, '[REDACTED PRIVATE KEY]')
    .replace(PUTTY_KEY_BODY_RE, '[REDACTED KEY MATERIAL]')
    .replace(INLINE_SECRET_ASSIGN_RE, '$1=[REDACTED]')
    .replace(JSON_SECRET_FIELD_RE, '$1$2$1:"[REDACTED]"')
    .replace(RAW_ERROR_CONTROL_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (normalized.length <= MAX_RAW_SSH_ERROR_CHARS) return normalized
  return `${normalized.slice(0, MAX_RAW_SSH_ERROR_CHARS - 1).trimEnd()}…`
}

const SSH_CREDENTIAL_ERROR_CODES: ReadonlySet<SshProbeErrorCode> = new Set([
  'unsupported_key_format',
  'key_file_missing',
  'key_file_unreadable',
  'passphrase_required',
  'passphrase_invalid',
  'auth_failed',
  'password_required',
  'publickey_rejected',
  'too_many_failures',
  'no_credential',
  'agent_unavailable',
])

/** True when a classified probe error belongs to credential loading or SSH authentication. */
export function isSshCredentialErrorCode(code: SshProbeErrorCode): boolean {
  return SSH_CREDENTIAL_ERROR_CODES.has(code)
}

/**
 * Classifies an SSH probe error from ssh2, OpenSSH stderr, or local key loading into a stable
 * error code so the UI can explain the failure clearly and consistently.
 */
export function classifySshProbeError(
  message: string,
  options?: { errnoCode?: string; status?: SshTestResult['status'] | SshServerCheckStatus },
): SshProbeErrorCode {
  const text = message.trim()
  const errno = options?.errnoCode?.toUpperCase()
  const status = options?.status

  if (
    status === 'mismatch' ||
    status === 'host_key_changed' ||
    /REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .+ has changed|fingerprint mismatch/i.test(
      text,
    )
  ) {
    return 'host_key_changed'
  }
  if (
    status === 'new_fingerprint' ||
    status === 'new_host_key' ||
    /Host key verification failed|No \S+ host key is known|has no trusted host fingerprint/i.test(
      text,
    )
  ) {
    return 'host_key_untrusted'
  }
  if (/OpenSSH client \(ssh\) is not installed|spawn ssh ENOENT/i.test(text)) {
    return 'ssh_client_missing'
  }
  if (/not in SSH config|Could not resolve .+ from ~\/\.ssh\/config/i.test(text)) {
    return 'ssh_config_missing'
  }

  // Local key file existence and permission failures.
  if (
    errno === 'ENOENT' ||
    /\bENOENT\b|no such file or directory|no such identity:|Identity file .+ not accessible/i.test(
      text,
    )
  ) {
    return 'key_file_missing'
  }
  if (
    errno === 'EACCES' ||
    errno === 'EPERM' ||
    errno === 'EISDIR' ||
    /\b(?:EACCES|EPERM|EISDIR)\b|UNPROTECTED PRIVATE KEY FILE|bad permissions|Permissions \d+ for .+ are too open|is a directory|not a regular file|Key file is empty|Key file exceeds|permission denied, open/i.test(
      text,
    )
  ) {
    return 'key_file_unreadable'
  }

  // Passphrase errors must match before generic private-key parse errors.
  if (
    /bad passphrase|incorrect passphrase|wrong passphrase|bad decrypt|failed to decrypt|decryption failed|integrity check failed|EVP_DecryptFinal|cipher final failed/i.test(
      text,
    )
  ) {
    return 'passphrase_invalid'
  }
  if (
    /Encrypted (?:private )?OpenSSH (?:private )?key detected.*no passphrase|no passphrase given|passphrase (?:is )?required|Enter passphrase for key|key is encrypted/i.test(
      text,
    )
  ) {
    return 'passphrase_required'
  }

  // Unsupported or malformed private key formats (including PuTTY .ppk and public keys).
  if (
    /Unsupported key format|PuTTY-User-Key-File|\.ppk\b|Cannot parse privateKey|privateKey value does not contain|Malformed (?:encrypted )?(?:OpenSSH |PPK )?private key|No private key available|Load key .*: invalid format|error in libcrypto|Invalid private key|Unsupported cipher for OpenSSH key|Unsupported OpenSSH (?:key magic|private key type)/i.test(
      text,
    )
  ) {
    return 'unsupported_key_format'
  }

  // Credential binding and SSH agent errors.
  if (
    /No credential bound|Credential for server .+ was not found|missing from the secret store|Key file path for credential .+ is missing/i.test(
      text,
    )
  ) {
    return 'no_credential'
  }
  if (
    /SSH_AUTH_SOCK is not set|Could not connect to the (?:1Password )?SSH agent|SSH agent authentication failed|Pinned public key .+ was not found in the SSH agent|failed to connect to agent|agent socket path .+ is missing/i.test(
      text,
    )
  ) {
    return 'agent_unavailable'
  }

  // Server authentication rejections.
  if (/Too many authentication failures/i.test(text)) {
    return 'too_many_failures'
  }
  if (
    /Permission denied \([^)]*(?:password|keyboard-interactive)[^)]*\)|No more authentication methods to try/i.test(
      text,
    )
  ) {
    return 'password_required'
  }
  if (/Permission denied \(publickey\)/i.test(text)) {
    return 'publickey_rejected'
  }
  if (
    /All configured authentication methods failed|Permission denied|Authentication failed/i.test(
      text,
    )
  ) {
    return 'auth_failed'
  }

  // Network and transport reachability failures.
  if (/timed out|\bETIMEDOUT\b|timeout|client-timeout/i.test(text)) {
    return 'timeout'
  }
  if (
    /Could not resolve hostname|Temporary failure in name resolution|Name or service not known|nodename nor servname|\bENOTFOUND\b|\bEAI_AGAIN\b/i.test(
      text,
    )
  ) {
    return 'dns_failed'
  }
  if (/Connection refused|\bECONNREFUSED\b/i.test(text)) {
    return 'connection_refused'
  }
  if (/No route to host|\bEHOSTUNREACH\b/i.test(text)) {
    return 'no_route'
  }
  if (/Network is unreachable|\bENETUNREACH\b/i.test(text)) {
    return 'network_unreachable'
  }
  if (/ProxyCommand|stdio forwarding failed|Jump host|Jump chain/i.test(text)) {
    return 'jump_host_failed'
  }
  if (
    /Connection reset|Connection closed|kex_exchange_identification|ssh_exchange_identification|banner exchange|\bECONNRESET\b|\bEPIPE\b/i.test(
      text,
    )
  ) {
    return 'connection_closed'
  }

  if (status === 'auth_failed' || status === 'signin_failed') {
    return 'auth_failed'
  }
  return 'unknown'
}

/** Strips outer whitespace and paired quotes from a pasted local SSH key file path. */
export function normalizeSshKeyFilePath(raw: string): string {
  return normalizeSshAgentSocketPath(raw)
}

/** 允许转发的远端回环主机白名单，严格防止通过 SSH 端口转发穿透远端内网其他主机。 */
export type SshForwardRemoteHost = '127.0.0.1' | '::1' | 'localhost'

/**
 * 规范化并严格校验端口转发目标远端主机：
 * 仅允许回环地址 `127.0.0.1`、`::1`（兼容 `[::1]` 写法）或 `localhost`；缺省时回落为 `127.0.0.1`。
 * 任何非回环 IP、内网域名或含异常字符的输入均返回 `null`。
 */
export function normalizeSshForwardRemoteHost(raw?: string): SshForwardRemoteHost | null {
  if (raw === undefined) return '127.0.0.1'
  const trimmed = raw.trim()
  if (!trimmed) return '127.0.0.1'
  const lower = trimmed.toLowerCase()
  if (lower === '127.0.0.1') return '127.0.0.1'
  if (lower === '::1' || lower === '[::1]') return '::1'
  if (lower === 'localhost') return 'localhost'
  return null
}

/**
 * 校验可选的本地监听端口：
 * 省略或传 `0` 表示由操作系统在 `127.0.0.1` 上分配随机可用端口；
 * 显式指定时必须落在非特权安全范围 `1024..65535`。
 */
export function validateSshForwardLocalPort(port: number | undefined): string | null {
  if (port === undefined || port === 0) return null
  if (
    !Number.isSafeInteger(port) ||
    port < MIN_SSH_LOCAL_FORWARD_PORT ||
    port > MAX_SSH_PORT_NUMBER
  ) {
    return `localPort must be an integer between ${MIN_SSH_LOCAL_FORWARD_PORT} and ${MAX_SSH_PORT_NUMBER} (or omitted for a random port).`
  }
  return null
}

/** 校验 SSH Agent 来源预设值是否合法。 */
export function isValidSshAgentProvider(value: unknown): value is SshAgentProvider {
  return value === '1password' || value === 'system' || value === 'custom'
}

/**
 * 规范化用户输入的 SSH Agent 套接字/管道路径：
 * 去除首尾空白，并剥离从 `~/.ssh/config` 复制 `IdentityAgent` 时常附带的成对单/双引号。
 */
export function normalizeSshAgentSocketPath(raw: string): string {
  let trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function normalizeSshGroups(groups: readonly string[] | undefined): string[] {
  if (!groups) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of groups) {
    const trimmed = raw.trim()
    if (!trimmed || !GROUP_RE.test(trimmed)) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
    if (out.length >= 16) break
  }
  return out
}

/**
 * Validates that assigning `jumpServerId` to `serverId` forms no cycle and stays within
 * `MAX_SSH_JUMP_HOPS` hops. Returns an error message or null when valid.
 */
export function validateJumpChain(
  servers: readonly ManagedSshServer[],
  serverId: string | undefined,
  jumpServerId: string | undefined,
): string | null {
  if (!jumpServerId) return null
  if (serverId && jumpServerId === serverId) return 'A server cannot use itself as a jump host.'
  const byId = new Map(servers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
  if (!byId.has(jumpServerId)) return 'Selected jump host does not exist.'

  const visited = new Set<string>(serverId ? [serverId] : [])
  let current: string | undefined = jumpServerId
  let hops = 0
  while (current) {
    if (visited.has(current)) return 'Jump host chain contains a cycle.'
    visited.add(current)
    hops++
    if (hops > MAX_SSH_JUMP_HOPS) {
      return `Jump host chain cannot exceed ${MAX_SSH_JUMP_HOPS} hops.`
    }
    current = byId.get(current)?.jumpServerId
  }
  return null
}

const UTF8 = new TextEncoder()

/** Validates a non-interactive SSH command before display and execution. */
export function validateSshCommand(command: string): string | null {
  const trimmed = command.trim()
  if (!trimmed) return 'Command must not be empty.'
  if (UTF8.encode(command).byteLength > MAX_SSH_COMMAND_BYTES) {
    return `Command exceeds the ${MAX_SSH_COMMAND_BYTES} byte limit.`
  }
  if (DISGUISE_CONTROL_RE.test(command)) {
    return 'Command contains invisible or disallowed control characters.'
  }
  return null
}

export interface HighRiskMatch {
  id: string
  label: string
}

interface HighRiskRule {
  id: string
  label: string
  pattern: RegExp
}

const HIGH_RISK_RULES: readonly HighRiskRule[] = [
  {
    id: 'destructive_rm',
    label: 'Recursive deletion (rm -rf)',
    // An option is read up to its first r or f, so that there is one way to read many of them.
    pattern:
      /(?:^|[;&|]\s*|sudo\s+)rm\s+(?:-[^\srf]*[rf]\S*\s+)+(?:\/(?:$|\s|\*|etc|var|usr|bin|sbin|lib|boot|root|home|opt|srv)\b|~|\$HOME)/i,
  },
  {
    id: 'disk_wipe',
    label: 'Filesystem format or raw disk write (mkfs/dd/shred/wipefs)',
    pattern:
      /(?:^|[;&|]\s*|sudo\s+)(?:mkfs(?:\.[a-z0-9]+)?|wipefs|shred)\b|\bdd\b[^\n]*\bof=\/dev\//i,
  },
  {
    id: 'host_power',
    label: 'Host reboot or shutdown',
    pattern:
      /(?:^|[;&|]\s*|sudo\s+)(?:reboot|shutdown|poweroff|halt|init\s+[06]|systemctl\s+(?:reboot|poweroff|halt))\b/i,
  },
  {
    id: 'firewall_reset',
    label: 'Firewall flush or disable',
    pattern:
      /(?:iptables|ip6tables)\s+[^\n]*(?:-F|--flush|-X)|ufw\s+disable|nft\s+flush\s+ruleset/i,
  },
  {
    id: 'ssh_lockout',
    label: 'SSH daemon or authorized_keys modification',
    pattern: /\/etc\/ssh\/|authorized_keys|\b(?:passwd|usermod|visudo|chpasswd)\b/i,
  },
  {
    id: 'remote_pipe_shell',
    label: 'Unreviewed remote script piped to shell',
    pattern:
      /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|python3?)\b|base64\s+(?:-d|--decode)\s*\|\s*(?:sudo\s+)?(?:sh|bash)/i,
  },
]

/** Detects common catastrophic shell patterns to force confirmation even on standard servers. */
export function detectHighRiskSshCommand(command: string): HighRiskMatch[] {
  const hits: HighRiskMatch[] = []
  for (const rule of HIGH_RISK_RULES) {
    if (rule.pattern.test(command)) hits.push({ id: rule.id, label: rule.label })
  }
  return hits
}

const SECRET_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_(?:rsa|ed25519|ecdsa|dsa)|[^/]*\.pem|[^/]*\.key|shadow|gshadow|credentials\.json|secrets?\.(?:ya?ml|json|toml))$/i

/** Returns true when a remote file path looks like it may contain credentials or keys. */
export function isLikelySecretFile(remotePath: string): boolean {
  return SECRET_FILE_RE.test(remotePath.trim())
}

export interface CsvParseError {
  line: number
  reason: string
  aliasError?: SshAliasError
}

export interface CsvParseResult {
  candidates: SshImportCandidate[]
  errors: CsvParseError[]
}

/**
 * Parses multi-line CSV / quick-paste batches:
 * - `alias, user@host:port, group, tier`
 * - `user@host:port` (alias defaults to sanitized host)
 */
export function parseSshCsvBatch(
  text: string,
  existingAliases: ReadonlySet<string> = new Set(),
): CsvParseResult {
  const candidates: SshImportCandidate[] = []
  const errors: CsvParseError[] = []
  const seen = new Set<string>()
  const lines = text.replace(/\r/g, '').split('\n')

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim()
    if (!raw || raw.startsWith('#')) continue
    const lineNo = i + 1
    const cols = raw.split(',').map((c) => c.trim())

    let alias: string
    let endpoint: string
    let groupCol = ''
    let tierCol = ''

    if (cols.length === 1) {
      endpoint = cols[0]!
      const at = endpoint.indexOf('@')
      const hostPort = at >= 0 ? endpoint.slice(at + 1) : endpoint
      const colon = hostPort.lastIndexOf(':')
      const hostOnly = colon > 0 ? hostPort.slice(0, colon) : hostPort
      alias = hostOnly.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, MAX_SSH_ALIAS_CHARS)
    } else {
      alias = cols[0] ?? ''
      endpoint = cols[1] ?? ''
      groupCol = cols[2] ?? ''
      tierCol = cols[3] ?? ''
    }

    const at = endpoint.indexOf('@')
    if (at <= 0) {
      errors.push({
        line: lineNo,
        reason: 'Endpoint must be in user@host or user@host:port format.',
      })
      continue
    }
    const username = endpoint.slice(0, at)
    const hostPort = endpoint.slice(at + 1)
    let host = hostPort
    let port = 22
    const colon = hostPort.lastIndexOf(':')
    if (colon > 0 && !hostPort.endsWith(']')) {
      const parsedPort = Number(hostPort.slice(colon + 1))
      if (!isValidSshPort(parsedPort)) {
        errors.push({ line: lineNo, reason: `Invalid port in "${endpoint}".` })
        continue
      }
      host = hostPort.slice(0, colon)
      port = parsedPort
    }

    const aliasError = validateSshAlias(alias)
    if (aliasError) {
      errors.push({ line: lineNo, reason: sshAliasErrorMessage(aliasError, alias), aliasError })
      continue
    }
    if (!isValidSshUsername(username)) {
      errors.push({ line: lineNo, reason: `Invalid username "${username}".` })
      continue
    }
    if (!isValidSshHost(host)) {
      errors.push({ line: lineNo, reason: `Invalid host "${host}".` })
      continue
    }

    const lowerAlias = alias.toLowerCase()
    if (seen.has(lowerAlias)) {
      errors.push({ line: lineNo, reason: `Duplicate alias "${alias}" in batch.` })
      continue
    }
    seen.add(lowerAlias)

    const tier: SshServerTier =
      tierCol.toLowerCase() === 'production' || tierCol.toLowerCase() === 'prod'
        ? 'production'
        : 'standard'
    const groups = normalizeSshGroups(groupCol ? groupCol.split(/[;|\s]+/) : [])

    candidates.push({
      alias,
      host,
      port,
      username,
      groups,
      tier,
      alreadyAdded: existingAliases.has(lowerAlias),
    })
  }

  return { candidates, errors }
}

/**
 * Finds one active server by what an agent or a person calls it: its alias (the internal id), its
 * display name, its record id, or its address as `host`, `host:port`, `user@host` or
 * `user@host:port`. A name or address that several servers have matches none of them.
 */
export function findSshServerBySelector(
  servers: readonly ManagedSshServer[],
  selector: string,
): ManagedSshServer | undefined {
  const sel = selector.trim()
  if (!sel) return undefined
  const active = servers.filter((s) => !s.deletedAt)
  const called = sshServersCalled(active, sel)
  if (called.length > 0) return called.length === 1 ? called[0] : undefined
  const byId = active.find((s) => s.id === sel)
  if (byId) return byId
  const parts = parseSshAddressInput(sel)
  if (!parts) return undefined
  const hits = active.filter(
    (s) =>
      s.host.toLowerCase() === parts.host.toLowerCase() &&
      (parts.port === undefined || s.port === parts.port) &&
      (parts.username === undefined || s.username === parts.username),
  )
  return hits.length === 1 ? hits[0] : undefined
}

/** The active servers with `called` as their alias or display name, more than one if it is ambiguous. */
export function sshServersCalled(
  servers: readonly ManagedSshServer[],
  called: string,
): ManagedSshServer[] {
  const alias = called.trim().toLowerCase()
  const name = sshServerNameKey(called)
  return servers.filter(
    (s) =>
      !s.deletedAt &&
      // Invisible characters alone clean to nothing, which must not match a server without a name.
      (s.alias.toLowerCase() === alias || (name !== '' && sshServerNameKey(s.name) === name)),
  )
}

/** Resolves server names, aliases, addresses or `group:<name>` selectors into unique active servers. */
export function resolveSshTargets(
  servers: readonly ManagedSshServer[],
  selectors: readonly string[],
): { matched: ManagedSshServer[]; missing: string[]; groupLabels: string[] } {
  const active = servers.filter((s) => !s.deletedAt)
  const matched: ManagedSshServer[] = []
  const seen = new Set<string>()
  const missing: string[] = []
  const groupLabels: string[] = []

  for (const raw of selectors) {
    const sel = raw.trim()
    if (!sel) continue
    if (sel.toLowerCase().startsWith('group:')) {
      const groupName = sel.slice('group:'.length).trim()
      const key = groupName.toLowerCase()
      const inGroup = active.filter((s) => s.groups.some((g) => g.toLowerCase() === key))
      if (inGroup.length === 0) {
        missing.push(sel)
      } else {
        if (!groupLabels.includes(groupName)) groupLabels.push(groupName)
        for (const s of inGroup) {
          if (!seen.has(s.id)) {
            seen.add(s.id)
            matched.push(s)
          }
        }
      }
      continue
    }
    const found = findSshServerBySelector(active, sel)
    if (!found) {
      missing.push(sel)
    } else if (!seen.has(found.id)) {
      seen.add(found.id)
      matched.push(found)
    }
  }

  return { matched, missing, groupLabels }
}

// ---------------------------------------------------------------------------------------------
// Display names, addresses, duplicates and login sharing.

/** What draws nothing: controls, lone surrogates, joiners, variation selectors, blank letters. */
const INVISIBLE_RE = /[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\uFFF9-\uFFFB]/gu

/** The name a server shows in the list, approvals and the audit log. */
export function sshServerDisplayName(server: Pick<ManagedSshServer, 'name' | 'alias'>): string {
  return normalizeSshServerName(server.name) || server.alias
}

/** Text in one form, so what looks the same is the same: NFC, nothing invisible, single spaces. */
export function normalizeSshText(raw: string): string {
  return raw.replace(INVISIBLE_RE, '').normalize('NFC').replace(/\s+/g, ' ').trim()
}

/** A display name as it is stored, compared and shown: in one form, 40 characters at most. */
export function normalizeSshServerName(raw: string | null | undefined): string {
  if (!raw) return ''
  return Array.from(normalizeSshText(raw)).slice(0, MAX_SSH_SERVER_NAME_CHARS).join('').trimEnd()
}

function sshServerNameKey(name: string | null | undefined): string {
  return normalizeSshServerName(name).toLowerCase()
}

/**
 * The other server a display name would be confused with, comparing case-insensitively with
 * every other server's name and alias, since agents find servers by either.
 */
export function findSshServerNameConflict(
  servers: readonly ManagedSshServer[],
  name: string,
  exceptId?: string,
): ManagedSshServer | undefined {
  const key = sshServerNameKey(name)
  if (!key) return undefined
  return servers.find(
    (s) =>
      !s.deletedAt &&
      s.id !== exceptId &&
      (s.alias.toLowerCase() === key || sshServerNameKey(s.name) === key),
  )
}

/**
 * An internal alias for a server added by hand, made from its address so agents and logs still
 * read it, and unique among `taken` (lower-cased).
 */
export function generateSshServerAlias(
  host: string,
  taken: ReadonlySet<string>,
  port = 22,
): string {
  const address = port === 22 ? host.trim() : `${host.trim()}-${port}`
  let base = address
    .replace(/^\[|\]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, MAX_SSH_ALIAS_CHARS - 4)
  if (!base) base = 'server'
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}-${n}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `${base}-${Date.now().toString(36)}`
}

/** What a pasted or typed address holds: always a host, and the user and port when it names them. */
export interface SshAddressParts {
  host: string
  username?: string
  port?: number
}

/**
 * Splits `user@host:port`, `ssh://user@host:port`, `host:port`, `[v6]:port` and bare hosts
 * (IPv6 included). Returns null when what is left is no valid host or the port is out of range.
 */
export function parseSshAddressInput(raw: string): SshAddressParts | null {
  let text = raw.trim()
  if (!text) return null
  text = text.replace(/^ssh:\/\//i, '').replace(/\/+$/, '')
  // `ssh root@host -p 2222` as copied from a provider's console.
  let flagPort: number | undefined
  const sshCmd = /^ssh\s+(.+)$/i.exec(text)
  if (sshCmd) {
    const parts = sshCmd[1]!.split(/\s+/)
    const rest: string[] = []
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '-p' && parts[i + 1]) {
        flagPort = Number(parts[++i])
      } else if (!parts[i]!.startsWith('-')) {
        rest.push(parts[i]!)
      }
    }
    if (rest.length !== 1) return null
    text = rest[0]!
  }
  if (/\s/.test(text)) return null

  let username: string | undefined
  const at = text.lastIndexOf('@')
  if (at >= 0) {
    username = text.slice(0, at)
    text = text.slice(at + 1)
    if (!username || !isValidSshUsername(username)) return null
  }

  let host = text
  let port: number | undefined
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(text)
  if (bracket) {
    host = bracket[1]!
    if (bracket[2] !== undefined) port = Number(bracket[2])
  } else {
    const colons = text.split(':').length - 1
    if (colons === 1) {
      const idx = text.indexOf(':')
      const portText = text.slice(idx + 1)
      if (!DIGITS_ONLY_RE.test(portText)) return null
      host = text.slice(0, idx)
      port = Number(portText)
    }
  }
  if (flagPort !== undefined) {
    if (port !== undefined && port !== flagPort) return null
    port = flagPort
  }
  if (!host || !isValidSshHost(host)) return null
  if (port !== undefined && !isValidSshPort(port)) return null
  return {
    host,
    ...(username !== undefined ? { username } : {}),
    ...(port !== undefined ? { port } : {}),
  }
}

/** The server already added at the same host, port and user, compared case-insensitively. */
export function findDuplicateSshServer(
  servers: readonly ManagedSshServer[],
  endpoint: { host: string; port: number; username: string },
  exceptId?: string,
): ManagedSshServer | undefined {
  const host = endpoint.host.trim().toLowerCase()
  const user = endpoint.username.trim()
  return servers.find(
    (s) =>
      !s.deletedAt &&
      s.id !== exceptId &&
      s.host.toLowerCase() === host &&
      s.port === endpoint.port &&
      s.username === user,
  )
}

export type SshPasteLineStatus =
  'ready' | 'missing_address' | 'invalid' | 'duplicate' | 'name_taken'

/** One line of the Add several list, as it was understood. */
export interface SshPasteLine {
  line: number
  status: SshPasteLineStatus
  name?: string
  host?: string
  port?: number
  username?: string
  /** For `duplicate`: the display name of the server already added, or the earlier line's. */
  duplicateOf?: string
}

/**
 * Reads the Add several list, one server per line: `name (optional), user@host:port`. The user
 * defaults to `defaultUser` and the port to 22. Blank lines and `#` comments are skipped. Names are
 * checked as the vault will when the ready lines are saved in order, internal aliases included.
 */
export function parseSshPasteList(
  text: string,
  servers: readonly ManagedSshServer[],
  defaultUser = 'root',
): SshPasteLine[] {
  const out: SshPasteLine[] = []
  const seen = new Map<string, string>()
  const taken = new Set(
    servers
      .filter((s) => !s.deletedAt)
      .flatMap((s) => [s.alias.toLowerCase(), sshServerNameKey(s.name)])
      .filter(Boolean),
  )
  const lines = text.replace(/\r/g, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim()
    if (!raw || raw.startsWith('#')) continue
    const line = i + 1
    const comma = Math.max(raw.lastIndexOf(','), raw.lastIndexOf('，'))
    const nameText = comma >= 0 ? raw.slice(0, comma) : ''
    const addressText = comma >= 0 ? raw.slice(comma + 1).trim() : raw
    const name = normalizeSshServerName(nameText)
    if (!addressText) {
      out.push({ line, status: 'missing_address', ...(name ? { name } : {}) })
      continue
    }
    const parts = parseSshAddressInput(addressText)
    if (!parts) {
      out.push({ line, status: 'invalid', ...(name ? { name } : {}) })
      continue
    }
    const endpoint = {
      host: parts.host,
      port: parts.port ?? 22,
      username: parts.username ?? defaultUser,
    }
    const base = { line, ...(name ? { name } : {}), ...endpoint }
    const existing = findDuplicateSshServer(servers, endpoint)
    const key = `${endpoint.username}@${endpoint.host.toLowerCase()}:${endpoint.port}`
    if (existing) {
      out.push({ ...base, status: 'duplicate', duplicateOf: sshServerDisplayName(existing) })
    } else if (seen.has(key)) {
      out.push({ ...base, status: 'duplicate', duplicateOf: seen.get(key) })
    } else if (name && taken.has(name.toLowerCase())) {
      out.push({ ...base, status: 'name_taken' })
    } else {
      seen.set(key, name || endpoint.host)
      taken.add(generateSshServerAlias(endpoint.host, taken, endpoint.port).toLowerCase())
      if (name) taken.add(name.toLowerCase())
      out.push({ ...base, status: 'ready' })
    }
  }
  return out
}

/**
 * What stays in the Add several list after its ready lines were saved: the lines that failed or
 * still need a fix, with each failure under its new line number. Added lines and servers already
 * there go; empty text means nothing is left to do.
 */
export function remainingSshPasteList(
  text: string,
  parsed: readonly SshPasteLine[],
  failed: ReadonlyMap<number, string>,
): { text: string; errors: string[] } {
  const open = parsed.filter(
    (l) => failed.has(l.line) || (l.status !== 'ready' && l.status !== 'duplicate'),
  )
  const raw = text.replace(/\r/g, '').split('\n')
  return {
    text: open.map((l) => raw[l.line - 1]!.trim()).join('\n'),
    errors: open.flatMap((l, i) => {
      const message = failed.get(l.line)
      return message === undefined ? [] : [`${i + 1}: ${message}`]
    }),
  }
}

/** Which servers use each saved login; a login no server uses maps to an empty list. */
export function sshLoginUsage(
  servers: readonly ManagedSshServer[],
  credentials: readonly SshCredentialMeta[],
): Map<string, ManagedSshServer[]> {
  const usage = new Map<string, ManagedSshServer[]>()
  for (const c of credentials) if (!c.deletedAt) usage.set(c.id, [])
  for (const s of servers) {
    if (s.deletedAt || serverSignInMode(s) === 'ssh_config' || !s.credentialId) continue
    usage.get(s.credentialId)?.push(s)
  }
  return usage
}

/** The vault calls a login change makes, so the dialogs and their tests share one sequence. */
export interface SshLoginVaultApi {
  upsertCredential: (input: SshCredentialUpsertInput) => Promise<SshCredentialMeta>
  deleteCredential: (id: string) => Promise<unknown>
}

/** A login typed in a dialog, before it is saved. */
export type SshLoginInput =
  | { authType: 'managed_password'; password: string }
  | { authType: 'managed_key'; privateKey: string; passphrase?: string }
  | { authType: 'key_file'; keyFilePath: string; passphrase?: string }
  | {
      authType: 'ssh_agent'
      agentProvider: SshAgentProvider
      agentSocketPath?: string
      agentPublicKey?: string
    }

/** What a dialog asks to do with a server's login. */
export type SshLoginChange =
  /** Keep the login as it is. */
  | { kind: 'keep' }
  /** Point the server at a login another server uses. */
  | { kind: 'saved'; credentialId: string }
  /** Change the login in place, for every server that shares it. */
  | { kind: 'update'; credentialId: string; name: string; input: SshLoginInput }
  /** Give the server a login of its own, leaving any shared one to the others. */
  | { kind: 'own'; input: SshLoginInput; name: string }

function loginUpsertInput(
  input: SshLoginInput,
  name: string,
  id?: string,
): SshCredentialUpsertInput {
  return { ...(id ? { id } : {}), name, ...input }
}

/**
 * Saves a login change and answers the credential id the server should point at, or undefined to
 * leave it unchanged. A login the server alone used that it no longer points at is not deleted
 * here; deleting the server deletes it.
 */
export async function applySshLoginChange(
  api: SshLoginVaultApi,
  change: SshLoginChange,
): Promise<{ credentialId: string | undefined; created?: string }> {
  switch (change.kind) {
    case 'keep':
      return { credentialId: undefined }
    case 'saved':
      return { credentialId: change.credentialId }
    case 'update': {
      const existing = await api.upsertCredential(
        loginUpsertInput(change.input, change.name, change.credentialId),
      )
      return { credentialId: existing.id }
    }
    case 'own': {
      const created = await api.upsertCredential(loginUpsertInput(change.input, change.name))
      return { credentialId: created.id, created: created.id }
    }
  }
}

/** Removes a login created for a server whose save then failed, so no orphan is left behind. */
export async function rollbackCreatedSshLogin(
  api: SshLoginVaultApi,
  created: string | undefined,
): Promise<void> {
  if (!created) return
  try {
    await api.deleteCredential(created)
  } catch {
    // The orphan shows under "Use a saved one" as used by no server, where it can be deleted.
  }
}

// ---------------------------------------------------------------------------------------------
// Connecting before saving: the Add dialog probes a server that is not saved yet.

/** The login the Add dialog probes with: one of a saved login or what was typed. */
export type SshDraftLogin =
  { kind: 'saved'; credentialId: string } | ({ kind: 'typed' } & SshLoginInput)

export interface SshDraftProbeParams {
  /** Lets `ssh.cancelDraftProbe` abort this probe. */
  requestId: string
  host: string
  port: number
  username: string
  jumpServerId?: string
  login: SshDraftLogin
  /**
   * The host key the user confirmed in the dialog. Without it, or a matching entry in the user's
   * or Kettu's known_hosts, the probe stops before authentication and sends no secret.
   */
  trustedKey?: { algorithm: string; fingerprint: string }
  /** Shows what the server asks only the user, like a one-time code, in the window that asks. */
  signIn?: boolean
}

export interface SshDraftProbeResult {
  status:
    | 'verified'
    | 'new_fingerprint'
    | 'mismatch'
    | 'auth_failed'
    | 'unreachable'
    | 'git_only'
    | 'error'
  algorithm?: string
  fingerprint?: string
  /** Where the key was already trusted, when the probe signed in without asking. */
  trustSource?: SshHostKeyTrustSource
  expectedAlgorithm?: string
  expectedFingerprint?: string
  remoteOs?: SshRemoteOsFamily
  remoteOsLabel?: string
  unreachableCause?: string
  authReason?: SshAuthFailureReason
  errorCode?: SshProbeErrorCode
  error?: string
  latencyMs?: number
}

/** A private key file found in the user's `~/.ssh`. */
export interface SshLocalKeyFile {
  path: string
  /** Path as shown, with the home folder as `~`. */
  displayPath: string
  algorithm?: string
  encrypted: boolean
}

/** A key an SSH agent holds. */
export interface SshAgentKeyInfo {
  algorithm: string
  fingerprint: string
  comment: string
}

export type SshAgentKeysResult =
  { state: 'ok'; keys: SshAgentKeyInfo[] } | { state: 'unavailable'; reason: string }
