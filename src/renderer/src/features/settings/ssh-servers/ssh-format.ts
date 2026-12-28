// Pure formatting and classification helpers for Managed SSH Servers UI.

import type { TFunction } from 'i18next'
import {
  classifySshProbeError,
  sanitizeSshRawError,
  serverSignInMode,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshProbeErrorCode,
  type SshRemoteOsFamily,
  type SshServerCheckStatus,
  type SshSyncCredentialIssue,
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

/** Effective status of a server row given active in-flight check IDs. */
export function effectiveServerStatus(
  server: ManagedSshServer,
  checkingIds: ReadonlySet<string>,
): SshRowDisplayStatus {
  if (checkingIds.has(server.id)) return 'checking'
  if (
    serverSignInMode(server) === 'credential' &&
    !server.credentialId &&
    server.syncCredentialIssue
  ) {
    return 'signin_failed'
  }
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

/** Formats a credential's origin, syncability, and compact public key fingerprint for UI lists. */
export function formatCredentialOriginSummary(
  cred: SshCredentialMeta,
  t: TFunction<'settings'>,
): string {
  const parts: string[] = []
  if (cred.authType === 'managed_key') {
    parts.push(t('sshServers.login.originSyncedKey'))
  } else if (cred.authType === 'managed_password') {
    parts.push(t('sshServers.login.originSyncedPassword'))
  } else if (cred.authType === 'key_file') {
    const file = cred.keyFilePath?.split(/[\\/]/).pop()
    parts.push(
      file
        ? t('sshServers.login.originLocalFileNamed', { file })
        : t('sshServers.login.originLocalFile'),
    )
  } else {
    parts.push(
      cred.agentProvider === '1password' ? '1Password' : t('sshServers.login.originLocalAgent'),
    )
  }
  if (cred.keyFingerprint) {
    if (cred.keyAlgorithm) parts.push(shortHostKeyAlgo(cred.keyAlgorithm))
    parts.push(compactFingerprint(cred.keyFingerprint))
  }
  return parts.join(' · ')
}

/**
 * The sign-in part of a row's second line, for servers that do not sign in through SSH config:
 * the method, the key file, or the server it shares the login with.
 */
export function formatLoginRowSummary(
  cred: SshCredentialMeta | undefined,
  sharedWith: ManagedSshServer[],
  t: TFunction<'settings'>,
  syncCredentialIssue?: SshSyncCredentialIssue,
): string | null {
  if (!cred) {
    if (syncCredentialIssue === 'waiting_credential') {
      return t('sshServers.row.waitingCredentialSync')
    }
    if (syncCredentialIssue === 'source_conflict') {
      return t('sshServers.row.credentialSourceConflict')
    }
    return t('sshServers.row.noLogin')
  }
  if (sharedWith.length > 0) {
    const names = sharedWith.slice(0, 2).map(sshServerDisplayName).join('、')
    const base =
      cred.authType === 'managed_password'
        ? t('sshServers.row.sharedPassword', { names })
        : t('sshServers.row.sharedKey', { names })
    return cred.keyFingerprint ? `${base} · ${compactFingerprint(cred.keyFingerprint)}` : base
  }
  return formatCredentialOriginSummary(cred, t)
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

export function shortProbeErrorLabel(
  code: SshProbeErrorCode,
  tSsh: TFunction<'ssh'>,
): string | null {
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
  if (serverSignInMode(server) === 'credential' && !server.credentialId) {
    if (server.syncCredentialIssue === 'waiting_credential') {
      return t('sshServers.status.waitingCredentialSync')
    }
    if (server.syncCredentialIssue === 'source_conflict') {
      return t('sshServers.status.credentialSourceConflict')
    }
  }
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
  const alias = sshServerDisplayName(server)
  if (mode === 'credential' && !server.credentialId) {
    if (server.syncCredentialIssue === 'waiting_credential') {
      return t('sshServers.fix.waitingCredentialSync', { alias })
    }
    if (server.syncCredentialIssue === 'source_conflict') {
      return t('sshServers.fix.credentialSourceConflict', { alias })
    }
  }
  const code = resolveProbeErrorCode(server)
  switch (code) {
    case 'no_credential':
      return t('sshServers.fix.signinNoCredential', { alias })
    case 'password_required':
      return mode === 'ssh_config'
        ? t('sshServers.fix.signinNeedsPassword', { alias })
        : t('sshServers.fix.signinCredentialFailed', { alias })
    case 'too_many_failures':
      return t('sshServers.fix.signinTooManyFailures', { alias })
    case 'publickey_rejected':
      return mode === 'ssh_config'
        ? t('sshServers.fix.signinConfigFailed', { alias })
        : tSsh('probeError.detail.publickeyRejected', { alias })
    case 'auth_failed':
      return mode === 'ssh_config'
        ? t('sshServers.fix.signinConfigFailed', { alias })
        : t('sshServers.fix.signinCredentialFailed', { alias })
    case 'unsupported_key_format':
      return tSsh('probeError.detail.unsupportedKeyFormat', { alias })
    case 'key_file_missing':
      return tSsh('probeError.detail.keyFileMissing', { alias })
    case 'key_file_unreadable':
      return tSsh('probeError.detail.keyFileUnreadable', { alias })
    case 'passphrase_required':
      return tSsh('probeError.detail.passphraseRequired', { alias })
    case 'passphrase_invalid':
      return tSsh('probeError.detail.passphraseInvalid', { alias })
    case 'agent_unavailable':
      return tSsh('probeError.detail.agentUnavailable', { alias })
    case 'host_key_untrusted':
      return tSsh('probeError.detail.hostKeyUntrusted', { alias })
    case 'host_key_changed':
      return tSsh('probeError.detail.hostKeyChanged', { alias })
    case 'timeout':
      return tSsh('probeError.detail.timeout', {
        alias,
        host: server.host,
        port: server.port,
      })
    case 'dns_failed':
      return tSsh('probeError.detail.dnsFailed', {
        alias,
        host: server.host,
      })
    case 'connection_refused':
      return tSsh('probeError.detail.connectionRefused', {
        alias,
        host: server.host,
        port: server.port,
      })
    case 'no_route':
      return tSsh('probeError.detail.noRoute', {
        alias,
        host: server.host,
      })
    case 'network_unreachable':
      return tSsh('probeError.detail.networkUnreachable', { alias })
    case 'jump_host_failed':
      return tSsh('probeError.detail.jumpHostFailed', { alias })
    case 'connection_closed':
      return tSsh('probeError.detail.connectionClosed', { alias })
    case 'ssh_config_missing':
      return tSsh('probeError.detail.sshConfigMissing', { alias })
    case 'ssh_client_missing':
      return tSsh('probeError.detail.sshClientMissing')
    case 'sign_in_needed':
      return tSsh('probeError.detail.signInNeeded', { alias })
    case 'sign_in_rejected':
      return tSsh('probeError.detail.signInRejected', { alias })
    case 'unknown':
      return tSsh('probeError.detail.unknown', { alias })
  }
}
