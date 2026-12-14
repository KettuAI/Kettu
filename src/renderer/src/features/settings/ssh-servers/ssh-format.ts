// Pure formatting and classification helpers for Managed SSH Servers UI.

import type { TFunction } from 'i18next'
import {
  isConfigSshServer,
  MAX_SSH_ALIAS_CHARS,
  serverSignInMode,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshManualServerValidationError,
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

/** Formats the sign-in failure explanation sentence shown under a server row. */
export function formatSignInFailureReason(
  server: ManagedSshServer,
  t: TFunction<'settings'>,
): string {
  const mode = serverSignInMode(server)
  const reason = server.lastCheck?.authReason
  if (mode === 'ssh_config') {
    if (reason === 'password_required') {
      return t('sshServers.fix.signinNeedsPassword', { alias: server.alias })
    }
    if (reason === 'too_many_failures') {
      return t('sshServers.fix.signinTooManyFailures', { alias: server.alias })
    }
    return t('sshServers.fix.signinConfigFailed', { alias: server.alias })
  }
  if (!server.credentialId || reason === 'no_credential') {
    return t('sshServers.fix.signinNoCredential', { alias: server.alias })
  }
  return t('sshServers.fix.signinCredentialFailed', { alias: server.alias })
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
