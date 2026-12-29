// The host key of a synced SSH bookmark: what of it is the same on every computer, and when two
// computers trust different ones.

import type { SyncConflictCopy } from '@shared/config-sync'
import {
  isPortableSshAuthType,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshHostKey,
  type SshSignInMode,
  type SshSyncCredentialIssue,
} from '@shared/ssh-vault'
import type { CollectionItemRecord } from './merge'

export type PortableHostKey = Pick<SshHostKey, 'algorithm' | 'fingerprint'>

const SSH_BOOKMARK_PREFIX = 'ssh-bookmark:'

interface Bookmark {
  kind: 'ssh_bookmark'
  host: string
  port: number
  hostKey?: PortableHostKey
}

function isBookmark(value: unknown): value is Bookmark {
  return (value as { kind?: unknown } | null)?.kind === 'ssh_bookmark'
}

/** The key without when and where this computer came to trust it, or undefined if it is not one. */
export function portableHostKey(key: unknown): PortableHostKey | undefined {
  const { algorithm, fingerprint } = (key ?? {}) as Partial<SshHostKey>
  if (typeof algorithm !== 'string' || typeof fingerprint !== 'string') return undefined
  return algorithm && fingerprint ? { algorithm, fingerprint } : undefined
}

/** A bookmark as it is compared and synced. Versions before 0.1.105 send the whole host key. */
export function portableBookmark<T>(value: T): T {
  if (!isBookmark(value) || value.hostKey === undefined) return value
  const { hostKey, ...rest } = value
  const key = portableHostKey(hostKey)
  if (key && Object.keys(hostKey).length === 2) return value
  return { ...rest, ...(key ? { hostKey: key } : {}) } as T
}

/** The two host keys when both sides trust one for the same address, but not the same. */
export function differingHostKeys(
  local: unknown,
  remote: unknown,
): { local: PortableHostKey; remote: PortableHostKey } | null {
  if (!isBookmark(local) || !isBookmark(remote)) return null
  if (local.host !== remote.host || local.port !== remote.port) return null
  const keys = { local: portableHostKey(local.hostKey), remote: portableHostKey(remote.hostKey) }
  if (!keys.local || !keys.remote || keys.local.fingerprint === keys.remote.fingerprint) return null
  return { local: keys.local, remote: keys.remote }
}

/** Brings what an earlier version kept of bookmarks to the form they are compared in now. */
export function updateKeptBookmarks(
  state: {
    items: Record<string, { record: CollectionItemRecord }>
    conflicts: SyncConflictCopy[]
  },
  checksumOf: (value: unknown) => string,
): void {
  for (const { record } of Object.values(state.items)) {
    const value = portableBookmark(record.value)
    if (value === record.value) continue
    const checksum = checksumOf(value)
    if (record.baseChecksum === record.checksum) record.baseChecksum = checksum
    record.value = value
    record.checksum = checksum
  }
  for (const conflict of state.conflicts) {
    const value = portableBookmark(conflict.remoteValue)
    if (conflict.resolved || value === conflict.remoteValue) continue
    conflict.remoteValue = value
    conflict.remoteChecksum = checksumOf(value)
  }
}

/** The conflict of the same bookmark in the other of the two domains it is synced in. */
export function twinConflict<T extends SyncConflictCopy>(
  conflicts: readonly T[],
  conflict: SyncConflictCopy,
): T | undefined {
  if (!conflict.itemId.startsWith(SSH_BOOKMARK_PREFIX)) return undefined
  return conflicts.find(
    (other) =>
      !other.resolved && other.itemId === conflict.itemId && other.domain !== conflict.domain,
  )
}

/** The conflicts the user has to settle, each bookmark once. */
export function openConflicts<T extends SyncConflictCopy>(conflicts: readonly T[]): T[] {
  return conflicts.filter(
    (conflict) =>
      !conflict.resolved && !(conflict.domain === 'optional' && twinConflict(conflicts, conflict)),
  )
}

/** Settles the conflicts of bookmarks that are the same on both sides by now. */
export function settleAgreedBookmarks(
  state: {
    conflicts: SyncConflictCopy[]
    items: Record<string, { record: CollectionItemRecord; conflictHold?: boolean }>
  },
  checksumHere: (conflict: SyncConflictCopy) => string | null,
  keyOf: (conflict: SyncConflictCopy) => string,
): void {
  for (const conflict of state.conflicts) {
    if (conflict.resolved || !conflict.itemId.startsWith(SSH_BOOKMARK_PREFIX)) continue
    const entry = state.items[keyOf(conflict)]
    if (!entry || checksumHere(conflict) !== conflict.remoteChecksum) continue
    conflict.resolved = true
    delete entry.conflictHold
    entry.record = {
      ...entry.record,
      value: structuredClone(conflict.remoteValue),
      checksum: conflict.remoteChecksum,
      baseChecksum: conflict.remoteChecksum,
      updatedAt: conflict.remoteUpdatedAt,
      deviceId: conflict.remoteDeviceId ?? entry.record.deviceId,
    }
  }
}

export interface SyncedBookmarkCredentialResolution {
  signIn: SshSignInMode | undefined
  credentialId: string | null | undefined
  syncCredentialIssue: SshSyncCredentialIssue | null
  deferredReason: 'missing_ssh_credential' | 'ssh_credential_source_conflict' | null
}

/**
 * Resolves how a synced SSH bookmark binds to local credentials:
 * - When the remote bookmark specifies a managed `credentialId`, bind only if a portable
 *   credential (`managed_key` / `managed_password`) with that id exists locally.
 * - If the id is missing locally or collides with a host-local credential (`key_file` /
 *   `ssh_agent`), fail closed by clearing any existing local credential binding and surfacing a
 *   sync issue so the receiver never silently authenticates with a different local key.
 * - When the remote bookmark carries no portable `credentialId`, preserve an existing host-local
 *   binding on this device while clearing stale portable bindings.
 */
export function resolveSyncedBookmarkCredential(params: {
  item: { signIn?: SshSignInMode; credentialId?: string }
  existingServer: Pick<ManagedSshServer, 'credentialId'> | undefined
  credentials: readonly Pick<SshCredentialMeta, 'id' | 'authType'>[]
  deletedCredentialIds: ReadonlySet<string>
}): SyncedBookmarkCredentialResolution {
  const { item, existingServer, credentials, deletedCredentialIds } = params
  const existingCred = existingServer?.credentialId
    ? credentials.find((c) => c.id === existingServer.credentialId)
    : undefined
  const existingIsPortable =
    existingCred !== undefined && isPortableSshAuthType(existingCred.authType)

  if (item.signIn === 'ssh_config') {
    return {
      signIn: 'ssh_config',
      credentialId: null,
      syncCredentialIssue: null,
      deferredReason: null,
    }
  }

  if (item.credentialId) {
    const targetCred = credentials.find((c) => c.id === item.credentialId)
    if (targetCred && isPortableSshAuthType(targetCred.authType)) {
      return {
        signIn: item.signIn ?? 'credential',
        credentialId: item.credentialId,
        syncCredentialIssue: null,
        deferredReason: null,
      }
    }
    if (targetCred) {
      return {
        signIn: item.signIn ?? 'credential',
        credentialId: null,
        syncCredentialIssue: 'source_conflict',
        deferredReason: 'ssh_credential_source_conflict',
      }
    }
    const deletedInBatch = deletedCredentialIds.has(item.credentialId)
    return {
      signIn: item.signIn ?? 'credential',
      credentialId: null,
      syncCredentialIssue: deletedInBatch ? null : 'waiting_credential',
      deferredReason: deletedInBatch ? null : 'missing_ssh_credential',
    }
  }

  return {
    signIn: item.signIn,
    credentialId: existingIsPortable ? null : undefined,
    syncCredentialIssue: null,
    deferredReason: null,
  }
}
