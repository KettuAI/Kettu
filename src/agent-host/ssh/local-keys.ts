// What the Add server dialog offers as a login: the private key files in the user's `~/.ssh` and
// the keys an SSH agent holds. Neither answer carries key material.

import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  sanitizeSshRawError,
  type SshAgentKeyInfo,
  type SshAgentKeysResult,
  type SshAgentProvider,
  type SshLocalKeyFile,
} from '@shared/ssh-vault'
import { inspectLocalSshKeyFile } from '../../main/ssh-key-file'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { CancellableOpenSSHAgent, extractParsedKey, resolveSshAgentEndpoint } from './agent-client'

const MAX_KEY_FILES = 50
/** Files looked at before giving up, so a crowded `~/.ssh` stays quick. */
const MAX_KEY_CANDIDATES = 200
const AGENT_LIST_TIMEOUT_MS = 3_000

function isKeyFileCandidate(name: string): boolean {
  const lower = name.toLowerCase()
  return !(
    lower.startsWith('.') ||
    lower.endsWith('.pub') ||
    lower.startsWith('known_hosts') ||
    lower.startsWith('authorized_keys') ||
    lower === 'config' ||
    lower.endsWith('.sock')
  )
}

/** Private key files at the top of `~/.ssh`, by name, with whether each needs a passphrase. */
export async function listLocalSshKeyFiles(options?: {
  home?: string
  platform?: NodeJS.Platform
}): Promise<SshLocalKeyFile[]> {
  const home = options?.home ?? homedir()
  const platform = options?.platform ?? process.platform
  const join = platform === 'win32' ? path.win32.join : path.posix.join
  const dir = join(home, '.ssh')
  let names: string[]
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    names = entries
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && isKeyFileCandidate(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_KEY_CANDIDATES)
  } catch {
    return []
  }
  const found: SshLocalKeyFile[] = []
  for (const name of names) {
    if (found.length >= MAX_KEY_FILES) break
    const filePath = join(dir, name)
    const inspection = await inspectLocalSshKeyFile(filePath, { home, platform })
    if (inspection.status !== 'valid') continue
    found.push({
      path: filePath,
      displayPath: `~/.ssh/${name}`,
      ...(inspection.algorithm ? { algorithm: inspection.algorithm } : {}),
      encrypted: Boolean(inspection.encrypted),
    })
  }
  return found
}

/** The keys an SSH agent holds, or why it could not be asked. */
export async function listSshAgentKeys(
  params: { agentProvider: SshAgentProvider; agentSocketPath?: string },
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; home?: string },
): Promise<SshAgentKeysResult> {
  let endpoint: string
  try {
    endpoint = (
      await resolveSshAgentEndpoint(
        {
          name: 'SSH agent',
          agentProvider: params.agentProvider,
          ...(params.agentSocketPath ? { agentSocketPath: params.agentSocketPath } : {}),
        },
        { env: options?.env, home: options?.home },
      )
    ).endpoint
  } catch (error) {
    return { state: 'unavailable', reason: sanitizeSshRawError((error as Error).message) }
  }

  const abort = new AbortController()
  const agent = new CancellableOpenSSHAgent(endpoint, abort.signal)
  return new Promise<SshAgentKeysResult>((resolve) => {
    let settled = false
    const done = (result: SshAgentKeysResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      agent.detach(true)
      resolve(result)
    }
    const timer = setTimeout(() => {
      abort.abort()
      done({ state: 'unavailable', reason: 'The SSH agent did not answer in time.' })
    }, options?.timeoutMs ?? AGENT_LIST_TIMEOUT_MS)
    try {
      agent.getIdentities((err, keys) => {
        if (err) {
          done({ state: 'unavailable', reason: sanitizeSshRawError(err.message) })
          return
        }
        const list: SshAgentKeyInfo[] = []
        for (const entry of Array.isArray(keys) ? keys : []) {
          const parsed = extractParsedKey(entry)
          if (!parsed) continue
          list.push({
            algorithm: parsed.type,
            fingerprint: formatHostKeyFingerprint(parsed.getPublicSSH()),
            comment: typeof parsed.comment === 'string' ? parsed.comment : '',
          })
        }
        done({ state: 'ok', keys: list })
      })
    } catch (error) {
      done({ state: 'unavailable', reason: sanitizeSshRawError((error as Error).message) })
    }
  })
}
