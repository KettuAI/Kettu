// Probes a server the Add dialog has not saved yet. No secret leaves this computer before the
// server's host key is trusted: the user confirmed this exact fingerprint in the dialog, or the
// user's or Kettu's known_hosts already lists it for this host and port.

import { homedir } from 'node:os'
import path from 'node:path'
import {
  sanitizeSshRawError,
  SSH_DRAFT_PROBE_TIMEOUT_MS,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshCredentialSecret,
  type SshDraftLogin,
  type SshDraftProbeParams,
  type SshDraftProbeResult,
  type SshHostKey,
  type SshSecretsPush,
  type SshTestResult,
} from '@shared/ssh-vault'
import {
  defaultUserKnownHostsFiles,
  evaluateKnownHostsTrust,
  formatKnownHostsHostPattern,
  sshKnownHostsFile,
} from '../../main/ssh-known-hosts'
import { probeManagedSshServer } from './client-pool'
import type { SshSignIn } from './sign-in'

export interface SshDraftProbeOptions {
  servers: readonly ManagedSshServer[]
  credentials: readonly SshCredentialMeta[]
  /** The host's secrets; read only, never changed. */
  secrets: SshSecretsPush
  signal?: AbortSignal
  timeoutMs?: number
  signIn?: SshSignIn
  /** Kettu's data folder, whose `ssh-known-hosts` file is Kettu's own known_hosts. */
  dataPath?: string
  /** Overrides the known_hosts files read, for tests. */
  knownHosts?: { userFiles: readonly string[]; kettuFile: string }
  home?: string
  platform?: NodeJS.Platform
}

const CANCELLED = 'The check was cancelled.'

/** A credential and its secret built from what was typed, never stored. */
function typedLogin(
  id: string,
  login: Exclude<SshDraftLogin, { kind: 'saved' }>,
): { meta: SshCredentialMeta; secret: SshCredentialSecret } {
  const base = { id, name: 'New server', updatedAt: Date.now() }
  switch (login.authType) {
    case 'managed_password':
      return {
        meta: { ...base, authType: 'managed_password' },
        secret: { password: login.password },
      }
    case 'managed_key':
      return {
        meta: { ...base, authType: 'managed_key', hasPassphrase: Boolean(login.passphrase) },
        secret: {
          privateKey: login.privateKey,
          ...(login.passphrase ? { passphrase: login.passphrase } : {}),
        },
      }
    case 'key_file':
      return {
        meta: {
          ...base,
          authType: 'key_file',
          keyFilePath: login.keyFilePath,
          hasPassphrase: Boolean(login.passphrase),
        },
        secret: login.passphrase ? { passphrase: login.passphrase } : {},
      }
    case 'ssh_agent':
      return {
        meta: {
          ...base,
          authType: 'ssh_agent',
          agentProvider: login.agentProvider,
          ...(login.agentSocketPath ? { agentSocketPath: login.agentSocketPath } : {}),
          ...(login.agentPublicKey ? { agentPublicKey: login.agentPublicKey } : {}),
        },
        secret: {},
      }
  }
}

function toDraftResult(result: SshTestResult, keepTrustSource: boolean): SshDraftProbeResult {
  return {
    status: result.status,
    ...(result.algorithm ? { algorithm: result.algorithm } : {}),
    ...(result.fingerprint ? { fingerprint: result.fingerprint } : {}),
    ...(keepTrustSource && result.trustSource ? { trustSource: result.trustSource } : {}),
    ...(result.expectedAlgorithm ? { expectedAlgorithm: result.expectedAlgorithm } : {}),
    ...(result.expectedFingerprint ? { expectedFingerprint: result.expectedFingerprint } : {}),
    ...(result.remoteOs ? { remoteOs: result.remoteOs } : {}),
    ...(result.remoteOsLabel ? { remoteOsLabel: result.remoteOsLabel } : {}),
    ...(result.unreachableCause ? { unreachableCause: result.unreachableCause } : {}),
    ...(result.authReason ? { authReason: result.authReason } : {}),
    ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    ...(result.error ? { error: sanitizeSshRawError(result.error) } : {}),
    ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
  }
}

/**
 * The key saved servers trust for this address when none of them trusts the offered one. The same
 * address behind another jump host is another machine, and a key of another type says nothing.
 */
function pinnedHostKey(
  params: SshDraftProbeParams,
  servers: readonly ManagedSshServer[],
  offered: { algorithm: string; fingerprint: string },
): SshHostKey | undefined {
  const host = params.host.toLowerCase()
  const keys = servers.flatMap((s) =>
    !s.deletedAt &&
    s.hostKey?.algorithm === offered.algorithm &&
    s.host.toLowerCase() === host &&
    s.port === params.port &&
    s.jumpServerId === params.jumpServerId &&
    !s.proxyJump
      ? [s.hostKey]
      : [],
  )
  return keys.some((key) => key.fingerprint === offered.fingerprint) ? undefined : keys[0]
}

/**
 * Checks an unsaved server. Without `trustedKey` it first reads the host key with no login
 * offered, then signs in only when known_hosts already trusts that key; otherwise it answers
 * `new_fingerprint` for the user to confirm, and the dialog probes again with `trustedKey`.
 */
export async function probeSshDraft(
  params: SshDraftProbeParams,
  options: SshDraftProbeOptions,
): Promise<SshDraftProbeResult> {
  const { signal } = options
  const timeoutMs = options.timeoutMs ?? SSH_DRAFT_PROBE_TIMEOUT_MS
  const draftId = `draft:${params.requestId}`

  let credentialId: string
  let credentials = options.credentials
  let secrets = options.secrets
  if (params.login.kind === 'saved') {
    credentialId = params.login.credentialId
  } else {
    credentialId = draftId
    const { meta, secret } = typedLogin(draftId, params.login)
    credentials = [...options.credentials.filter((c) => c.id !== draftId), meta]
    secrets = { ...options.secrets, byId: { ...options.secrets.byId, [draftId]: secret } }
  }

  const server: ManagedSshServer = {
    id: draftId,
    alias: params.host,
    host: params.host,
    port: params.port,
    username: params.username,
    groups: [],
    tier: 'standard',
    note: '',
    signIn: 'credential',
    source: 'manual',
    credentialId,
    ...(params.jumpServerId ? { jumpServerId: params.jumpServerId } : {}),
    updatedAt: Date.now(),
  }
  const allServers = [...options.servers.filter((s) => s.id !== draftId), server]
  const probe = (hostKey?: SshHostKey): Promise<SshTestResult> =>
    probeManagedSshServer(
      hostKey ? { ...server, hostKey } : server,
      allServers,
      credentials,
      secrets,
      undefined,
      { timeoutMs, signal, signIn: options.signIn },
    )
  const cancelled = (): SshDraftProbeResult => ({
    status: 'error',
    errorCode: 'unknown',
    error: CANCELLED,
  })

  try {
    if (signal?.aborted) return cancelled()

    if (params.trustedKey) {
      const result = await probe({
        algorithm: params.trustedKey.algorithm,
        fingerprint: params.trustedKey.fingerprint,
        verifiedAt: Date.now(),
      })
      return signal?.aborted ? cancelled() : toDraftResult(result, false)
    }

    // With no host key pinned the probe stops before authentication, so nothing is sent.
    const first = await probe()
    if (signal?.aborted) return cancelled()
    if (first.status !== 'new_fingerprint' || !first.algorithm || !first.fingerprint) {
      return toDraftResult(first, false)
    }
    const offered = { algorithm: first.algorithm, fingerprint: first.fingerprint }

    const home = options.home ?? homedir()
    const knownHosts = options.knownHosts ?? {
      userFiles: defaultUserKnownHostsFiles(home, options.platform),
      kettuFile: options.dataPath
        ? sshKnownHostsFile(options.dataPath)
        : path.join(home, '.kettu', 'ssh-known-hosts'),
    }
    const decision = await evaluateKnownHostsTrust({
      hostPattern: formatKnownHostsHostPattern(params.host, params.port),
      userFiles: knownHosts.userFiles,
      kettuFile: knownHosts.kettuFile,
      receivedKey: offered,
    })
    if (signal?.aborted) return cancelled()

    if (decision.status === 'trusted') {
      const result = await probe({
        algorithm: offered.algorithm,
        fingerprint: offered.fingerprint,
        verifiedAt: Date.now(),
        trustSource: decision.trustSource,
        trustedFile: decision.trustedFile,
      })
      return signal?.aborted ? cancelled() : toDraftResult(result, true)
    }
    if (decision.status === 'changed' && decision.expectedAlgorithm === offered.algorithm) {
      return {
        status: 'mismatch',
        ...offered,
        expectedAlgorithm: decision.expectedAlgorithm,
        expectedFingerprint: decision.expectedFingerprint,
        errorCode: 'host_key_changed',
        ...(first.latencyMs !== undefined ? { latencyMs: first.latencyMs } : {}),
      }
    }
    if (decision.status === 'revoked') {
      return {
        status: 'error',
        ...offered,
        errorCode: 'host_key_untrusted',
        error: 'known_hosts marks the host key this server offered as revoked.',
      }
    }
    const pinned = pinnedHostKey(params, options.servers, offered)
    if (pinned) {
      return {
        status: 'mismatch',
        ...offered,
        expectedAlgorithm: pinned.algorithm,
        expectedFingerprint: pinned.fingerprint,
        errorCode: 'host_key_changed',
        ...(first.latencyMs !== undefined ? { latencyMs: first.latencyMs } : {}),
      }
    }
    return {
      status: 'new_fingerprint',
      ...offered,
      ...(first.latencyMs !== undefined ? { latencyMs: first.latencyMs } : {}),
    }
  } catch (error) {
    if (signal?.aborted) return cancelled()
    return {
      status: 'error',
      errorCode: 'unknown',
      error: sanitizeSshRawError(error instanceof Error ? error.message : String(error)),
    }
  }
}
