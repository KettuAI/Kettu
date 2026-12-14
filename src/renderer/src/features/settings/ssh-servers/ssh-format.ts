// Pure formatting and classification helpers for Managed SSH Servers UI.

import type { TFunction } from 'i18next'
import {
  classifySshProbeError,
  isConfigSshServer,
  MAX_SSH_ALIAS_CHARS,
  sanitizeSshRawError,
  serverSignInMode,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshKeyFileInspection,
  type SshManualServerValidationError,
  type SshProbeErrorCode,
  type SshRemoteOsFamily,
  type SshServerCheckStatus,
} from '@shared/ssh-vault'
import type { SystemLogoName } from '@renderer/components/system-logo'

export type SshRowDisplayStatus = SshServerCheckStatus | 'checking' | 'unchecked'

/** Maps an OpenSSH algorithm name (`ssh-ed25519`, `ecdsa-sha2-nistp256`) to a compact badge label. */
export function shortHostKeyAlgo(algorithm?: string): string {
  if (!algorithm) return 'KEY'
  const lower = algorithm.toLowerCase()
  if (lower.includes('ed25519')) return 'ED25519'
  if (lower.includes('ecdsa')) return 'ECDSA'
  if (lower.includes('rsa')) return 'RSA'
  if (lower.includes('dss') || lower.includes('dsa')) return 'DSA'
  return algorithm.replace(/^ssh-/i, '').toUpperCase().slice(0, 12)
}

/** Compacts a long SHA256 fingerprint for inline alerts (`SHA256:3f9aE…Lq0`). */
export function compactFingerprint(fingerprint: string): string {
  if (fingerprint.length <= 20) return fingerprint
  return `${fingerprint.slice(0, 12)}…${fingerprint.slice(-3)}`
}

/** Formats `user@host` (omitting `:22` on the default SSH port). */
export function formatServerAddress(
  server: Pick<ManagedSshServer, 'username' | 'host' | 'port'>,
  alwaysIncludePort = false,
): string {
  if (alwaysIncludePort || server.port !== 22) {
    return `${server.username}@${server.host}:${server.port}`
  }
  return `${server.username}@${server.host}`
}

/** Maps a server's probed OS family to a Kettu SystemLogo name, or null for generic server icon. */
export function serverOsLogo(osFamily?: SshRemoteOsFamily): SystemLogoName | null {
  if (osFamily === 'linux') return 'linux'
  if (osFamily === 'darwin') return 'apple'
  if (osFamily === 'windows') return 'windows'
  return null
}

/** True when a status requires user action (included in the "N servers need you" summary). */
export function isNeedsYouStatus(status: SshRowDisplayStatus): boolean {
  return status === 'new_host_key' || status === 'signin_failed' || status === 'host_key_changed'
}

/** Effective status of a server row given active in-flight check IDs. */
export function effectiveServerStatus(
  server: ManagedSshServer,
  checkingIds: ReadonlySet<string>,
): SshRowDisplayStatus {
  if (checkingIds.has(server.id)) return 'checking'
  if (server.lastCheck) return server.lastCheck.status
  if (
    server.hostKey &&
    (serverSignInMode(server) === 'ssh_config' || Boolean(server.credentialId))
  ) {
    return 'ready'
  }
  if (serverSignInMode(server) === 'credential' && !server.credentialId) {
    return 'signin_failed'
  }
  return 'unchecked'
}

/** Shortens a local config or known_hosts path for display (e.g. `~/.ssh/config`). */
export function displayConfigPath(raw?: string, fallback = '~/.ssh/config'): string {
  if (!raw) return fallback
  const norm = raw.replace(/\\/g, '/')
  const idx = norm.indexOf('/.ssh/')
  if (idx >= 0) return `~${norm.slice(idx)}`
  return raw
}

/** Formats the sign-in method suffix shown on a server row only when not using SSH config. */
export function formatCredentialRowSummary(
  cred: SshCredentialMeta | undefined,
  t: TFunction<'settings'>,
): string | null {
  if (!cred) return null
  const kind =
    cred.authType === 'managed_password'
      ? t('sshServers.signIn.shortPassword')
      : cred.authType === 'ssh_agent'
        ? t('sshServers.signIn.shortAgent')
        : t('sshServers.signIn.shortKey')
  return `${kind} · ${cred.name}`
}

/** Formats a credential's type label for dropdown menus. */
export function formatCredentialType(cred: SshCredentialMeta, t: TFunction<'settings'>): string {
  return t(`sshServers.credentials.types.${cred.authType}`)
}

/** Formats a relative "checked X ago" string for the Edit dialog subtitle. */
export function formatCheckedAgo(
  timestamp: number | undefined,
  now: number,
  t: TFunction<'settings'>,
): string | null {
  if (!timestamp) return null
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000))
  if (diffSec < 45) return t('sshServers.time.justNow')
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return t('sshServers.time.minutesAgo', { count: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t('sshServers.time.hoursAgo', { count: hours })
  const days = Math.floor(hours / 24)
  return t('sshServers.time.daysAgo', { count: days })
}

/** Returns a concise hint describing where a server's host key is trusted. */
export function formatHostKeyTrustHint(server: ManagedSshServer, t: TFunction<'settings'>): string {
  const hk = server.hostKey
  if (!hk) return t('sshServers.edit.hostKeyUnchecked')
  if (hk.trustSource === 'user_known_hosts') {
    return t('sshServers.edit.trustedInKnownHosts', {
      path: displayConfigPath(hk.trustedFile, '~/.ssh/known_hosts'),
    })
  }
  if (hk.trustSource === 'kettu_known_hosts') {
    return t('sshServers.edit.trustedInKettuKnownHosts')
  }
  return t('sshServers.edit.trustedInKettu')
}

/** Resolves the structured probe error code, falling back to classifying legacy check records. */
export function resolveProbeErrorCode(server: ManagedSshServer): SshProbeErrorCode {
  const check = server.lastCheck
  if (check?.errorCode) return check.errorCode
  if (check?.authReason && check.authReason !== 'other') {
    return check.authReason
  }
  if (check) {
    return classifySshProbeError(check.error ?? check.unreachableCause ?? '', {
      status: check.status,
    })
  }
  if (serverSignInMode(server) === 'credential' && !server.credentialId) {
    return 'no_credential'
  }
  return 'unknown'
}

/** Returns the sanitized raw error string for troubleshooting disclosure, or null if absent. */
export function probeRawErrorText(server: ManagedSshServer): string | null {
  const raw = server.lastCheck?.error
  if (!raw) return null
  const sanitized = sanitizeSshRawError(raw)
  return sanitized.length > 0 ? sanitized : null
}

function shortProbeErrorLabel(code: SshProbeErrorCode, tSsh: TFunction<'ssh'>): string | null {
  switch (code) {
    case 'unsupported_key_format':
      return tSsh('probeError.short.unsupportedKeyFormat')
    case 'key_file_missing':
      return tSsh('probeError.short.keyFileMissing')
    case 'key_file_unreadable':
      return tSsh('probeError.short.keyFileUnreadable')
    case 'passphrase_required':
      return tSsh('probeError.short.passphraseRequired')
    case 'passphrase_invalid':
      return tSsh('probeError.short.passphraseInvalid')
    case 'agent_unavailable':
      return tSsh('probeError.short.agentUnavailable')
    case 'timeout':
      return tSsh('probeError.short.timeout')
    case 'dns_failed':
      return tSsh('probeError.short.dnsFailed')
    case 'connection_refused':
      return tSsh('probeError.short.connectionRefused')
    case 'no_route':
      return tSsh('probeError.short.noRoute')
    case 'network_unreachable':
      return tSsh('probeError.short.networkUnreachable')
    case 'jump_host_failed':
      return tSsh('probeError.short.jumpHostFailed')
    case 'connection_closed':
      return tSsh('probeError.short.connectionClosed')
    case 'ssh_config_missing':
      return tSsh('probeError.short.sshConfigMissing')
    case 'ssh_client_missing':
      return tSsh('probeError.short.sshClientMissing')
    default:
      return null
  }
}

/** Formats the concise localized status label for an unreachable server row. */
export function formatUnreachableStatusLabel(
  server: ManagedSshServer,
  t: TFunction<'settings'>,
  tSsh: TFunction<'ssh'>,
): string {
  const short = shortProbeErrorLabel(resolveProbeErrorCode(server), tSsh)
  return short
    ? `${t('sshServers.status.unreachable')} · ${short}`
    : t('sshServers.status.unreachable')
}

/** Formats the concise localized status label for a sign-in failed server row. */
export function formatSignInStatusLabel(
  server: ManagedSshServer,
  t: TFunction<'settings'>,
  tSsh: TFunction<'ssh'>,
): string {
  const code = resolveProbeErrorCode(server)
  switch (code) {
    case 'unsupported_key_format':
    case 'key_file_missing':
    case 'key_file_unreadable':
    case 'passphrase_required':
    case 'passphrase_invalid':
    case 'agent_unavailable': {
      const short = shortProbeErrorLabel(code, tSsh)
      return short
        ? `${t('sshServers.status.signinFailed')} · ${short}`
        : t('sshServers.status.signinFailed')
    }
    default:
      return t('sshServers.status.signinFailed')
  }
}

/** Formats a clear localized failure explanation shown under a failed server row. */
export function formatProbeErrorSummary(
  server: ManagedSshServer,
  t: TFunction<'settings'>,
  tSsh: TFunction<'ssh'>,
): string {
  const mode = serverSignInMode(server)
  const code = resolveProbeErrorCode(server)
  switch (code) {
    case 'no_credential':
      return t('sshServers.fix.signinNoCredential', { alias: server.alias })
    case 'password_required':
      return mode === 'ssh_config'
        ? t('sshServers.fix.signinNeedsPassword', { alias: server.alias })
        : t('sshServers.fix.signinCredentialFailed', { alias: server.alias })
    case 'too_many_failures':
      return t('sshServers.fix.signinTooManyFailures', { alias: server.alias })
    case 'publickey_rejected':
      return mode === 'ssh_config'
        ? t('sshServers.fix.signinConfigFailed', { alias: server.alias })
        : tSsh('probeError.detail.publickeyRejected', { alias: server.alias })
    case 'auth_failed':
      return mode === 'ssh_config'
        ? t('sshServers.fix.signinConfigFailed', { alias: server.alias })
        : t('sshServers.fix.signinCredentialFailed', { alias: server.alias })
    case 'unsupported_key_format':
      return tSsh('probeError.detail.unsupportedKeyFormat', { alias: server.alias })
    case 'key_file_missing':
      return tSsh('probeError.detail.keyFileMissing', { alias: server.alias })
    case 'key_file_unreadable':
      return tSsh('probeError.detail.keyFileUnreadable', { alias: server.alias })
    case 'passphrase_required':
      return tSsh('probeError.detail.passphraseRequired', { alias: server.alias })
    case 'passphrase_invalid':
      return tSsh('probeError.detail.passphraseInvalid', { alias: server.alias })
    case 'agent_unavailable':
      return tSsh('probeError.detail.agentUnavailable', { alias: server.alias })
    case 'host_key_untrusted':
      return tSsh('probeError.detail.hostKeyUntrusted', { alias: server.alias })
    case 'host_key_changed':
      return tSsh('probeError.detail.hostKeyChanged', { alias: server.alias })
    case 'timeout':
      return tSsh('probeError.detail.timeout', {
        alias: server.alias,
        host: server.host,
        port: server.port,
      })
    case 'dns_failed':
      return tSsh('probeError.detail.dnsFailed', {
        alias: server.alias,
        host: server.host,
      })
    case 'connection_refused':
      return tSsh('probeError.detail.connectionRefused', {
        alias: server.alias,
        host: server.host,
        port: server.port,
      })
    case 'no_route':
      return tSsh('probeError.detail.noRoute', {
        alias: server.alias,
        host: server.host,
      })
    case 'network_unreachable':
      return tSsh('probeError.detail.networkUnreachable', { alias: server.alias })
    case 'jump_host_failed':
      return tSsh('probeError.detail.jumpHostFailed', { alias: server.alias })
    case 'connection_closed':
      return tSsh('probeError.detail.connectionClosed', { alias: server.alias })
    case 'ssh_config_missing':
      return tSsh('probeError.detail.sshConfigMissing', { alias: server.alias })
    case 'ssh_client_missing':
      return tSsh('probeError.detail.sshClientMissing')
    case 'unknown':
      return tSsh('probeError.detail.unknown', { alias: server.alias })
  }
}

/** Formats the sign-in failure explanation sentence shown under a server row. */
export function formatSignInFailureReason(
  server: ManagedSshServer,
  t: TFunction<'settings'>,
  tSsh: TFunction<'ssh'>,
): string {
  return formatProbeErrorSummary(server, t, tSsh)
}

/** Formats a local SSH key file inspection result into localized dialog feedback copy. */
export function formatKeyFileInspectionMessage(
  inspection: SshKeyFileInspection,
  tSsh: TFunction<'ssh'>,
): string {
  switch (inspection.status) {
    case 'valid': {
      const format = inspection.format === 'pem' ? 'PEM' : 'OpenSSH'
      const algorithm = inspection.algorithm
      if (inspection.encrypted) {
        return algorithm
          ? tSsh('keyFile.check.validEncryptedWithAlgo', { format, algorithm })
          : tSsh('keyFile.check.validEncrypted', { format })
      }
      return algorithm
        ? tSsh('keyFile.check.validWithAlgo', { format, algorithm })
        : tSsh('keyFile.check.valid', { format })
    }
    case 'invalid_path':
      return tSsh('keyFile.check.invalidPath')
    case 'not_found':
      return tSsh('keyFile.check.notFound')
    case 'unreadable':
      return tSsh('keyFile.check.unreadable')
    case 'is_directory':
      return tSsh('keyFile.check.isDirectory')
    case 'not_regular_file':
      return tSsh('keyFile.check.notRegularFile')
    case 'empty':
      return tSsh('keyFile.check.empty')
    case 'too_large':
      return tSsh('keyFile.check.tooLarge')
    case 'unsupported_ppk':
      return tSsh('keyFile.check.unsupportedPpk')
    case 'public_key':
      return tSsh('keyFile.check.publicKey')
    case 'unsupported_format':
      return tSsh('keyFile.check.unsupportedFormat')
  }
}

/** True when a server can offer "SSH config" as a sign-in option. */
export function canUseSshConfigSignIn(server: ManagedSshServer): boolean {
  return isConfigSshServer(server)
}

/** Maps a structured manual SSH server validation error to a localized message. */
export function formatManualSshValidationError(
  error: SshManualServerValidationError,
  alias: string,
  t: TFunction<'settings'>,
): string {
  switch (error.field) {
    case 'alias':
      if (error.code === 'duplicate') {
        return t('sshServers.aliasError.duplicate', { alias: alias.trim() })
      }
      return t(`sshServers.aliasError.${error.code}`, { max: MAX_SSH_ALIAS_CHARS })
    case 'host':
      return t('sshServers.validation.invalidHost')
    case 'username':
      return t('sshServers.validation.invalidUsername')
    case 'port':
      return t('sshServers.validation.invalidPort')
    case 'jump':
      return error.message
  }
}
