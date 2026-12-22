// The sign-in fields' state: what was typed per method, and turning it into a login to save.

import type { TFunction } from 'i18next'
import {
  sshServerDisplayName,
  type ManagedSshServer,
  type SshAgentProvider,
  type SshCredentialMeta,
  type SshLoginInput,
} from '@shared/ssh-vault'

export type SshLoginMethod = 'password' | 'key' | 'agent' | 'ssh_config'

/** Everything typed into the sign-in fields, kept per method while the user switches. */
export interface SshLoginDraft {
  method: SshLoginMethod
  password: string
  keySource: 'file' | 'text'
  keyPath: string
  keyText: string
  /** Whether the chosen key needs a passphrase; null while not known. */
  keyEncrypted: boolean | null
  passphrase: string
  agentProvider: SshAgentProvider
  agentSocket: string
  /** A login another server uses, chosen instead of typing one. */
  savedId: string | null
}

export function emptyLoginDraft(method: SshLoginMethod = 'password'): SshLoginDraft {
  return {
    method,
    password: '',
    keySource: 'file',
    keyPath: '',
    keyText: '',
    keyEncrypted: null,
    passphrase: '',
    agentProvider: 'system',
    agentSocket: '',
    savedId: null,
  }
}

/** True when the selected method has what it needs. */
export function loginDraftReady(draft: SshLoginDraft): boolean {
  if (draft.savedId) return true
  switch (draft.method) {
    case 'ssh_config':
      return true
    case 'password':
      return draft.password.length > 0
    case 'key':
      if (draft.keySource === 'text') return draft.keyText.trim().length > 0
      return draft.keyPath.length > 0 && (draft.keyEncrypted !== true || draft.passphrase !== '')
    case 'agent':
      return draft.agentProvider !== 'custom' || draft.agentSocket.trim().length > 0
  }
}

/** The login the fields describe, or null for SSH config or a saved login. */
export function loginDraftInput(draft: SshLoginDraft): SshLoginInput | null {
  if (draft.savedId) return null
  switch (draft.method) {
    case 'ssh_config':
      return null
    case 'password':
      return { authType: 'managed_password', password: draft.password }
    case 'key':
      return draft.keySource === 'text'
        ? {
            authType: 'managed_key',
            privateKey: draft.keyText.trim(),
            ...(draft.passphrase ? { passphrase: draft.passphrase } : {}),
          }
        : {
            authType: 'key_file',
            keyFilePath: draft.keyPath,
            ...(draft.passphrase ? { passphrase: draft.passphrase } : {}),
          }
    case 'agent':
      return {
        authType: 'ssh_agent',
        agentProvider: draft.agentProvider,
        ...(draft.agentProvider === 'custom' && draft.agentSocket.trim()
          ? { agentSocketPath: draft.agentSocket.trim() }
          : {}),
      }
  }
}

/** The fields' method for a saved login, to show what a server uses today. */
export function loginMethodOf(cred: SshCredentialMeta | undefined): SshLoginMethod {
  if (!cred || cred.authType === 'managed_password') return 'password'
  if (cred.authType === 'ssh_agent') return 'agent'
  return 'key'
}

/** Detects an encrypted private key from its text, as far as the headers tell. */
export function pastedKeyEncrypted(text: string): boolean {
  if (/Proc-Type:\s*4,ENCRYPTED|BEGIN ENCRYPTED PRIVATE KEY/.test(text)) return true
  const body = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END/.exec(text)?.[1]
  if (!body) return false
  try {
    return atob(body.replace(/\s+/g, '')).slice(0, 64).includes('bcrypt')
  } catch {
    return false
  }
}

/** Default name of a login typed for one server. */
export function defaultLoginName(
  serverName: string,
  method: SshLoginMethod,
  t: TFunction<'settings'>,
): string {
  if (method === 'key') return t('sshServers.login.keyOf', { name: serverName })
  if (method === 'agent') return t('sshServers.login.agentOf', { name: serverName })
  return t('sshServers.login.passwordOf', { name: serverName })
}

/** "Used by A, B" for a saved login, or that no server uses it. */
export function loginUsersText(users: ManagedSshServer[], t: TFunction<'settings'>): string {
  if (users.length === 0) return t('sshServers.login.usedByNone')
  const names = users.slice(0, 3).map(sshServerDisplayName)
  const more = users.length > 3 ? t('sshServers.login.andMore', { count: users.length - 3 }) : ''
  return t('sshServers.login.usedBy', { names: names.join('、') + more })
}

/** The text field look of the SSH dialogs. */
export const SSH_INPUT_CLASS =
  'h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field outline-none focus:border-(--control-on) focus:shadow-[0_0_0_3px_var(--control-on-tint)] aria-invalid:border-(--tone-red) aria-invalid:focus:border-(--tone-red) disabled:opacity-60'
