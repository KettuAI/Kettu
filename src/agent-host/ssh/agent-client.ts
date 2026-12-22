// Finding this computer's SSH agent and talking to it, for sign-ins that keep their key there.

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix as posixPath } from 'node:path'
import type { Duplex } from 'node:stream'
import {
  OpenSSHAgent,
  utils as sshUtils,
  type GetStreamCallback,
  type IdentityCallback,
  type ParsedKey,
  type PublicKeyEntry,
} from 'ssh2'
import {
  normalizeSshAgentSocketPath,
  type SshAgentProvider,
  type SshCredentialMeta,
} from '@shared/ssh-vault'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'

const WINDOWS_DEFAULT_AGENT_PIPE = String.raw`\\.\pipe\openssh-ssh-agent`

export function expandHome(rawPath: string, home = homedir()): string {
  if (rawPath === '~') return home
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return `${home}${rawPath.slice(1)}`
  }
  return rawPath
}

async function defaultPathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

/** 将 Windows 正斜杠命名管道路径（//./pipe/...）规范化为 Node net.Socket 兼容的反斜杠形式。 */
function normalizeWindowsPipe(rawPath: string): string {
  return rawPath.replace(/^[/\\]{2}\.[/\\]pipe[/\\]/i, '\\\\.\\pipe\\')
}

export interface ResolvedAgentEndpoint {
  provider: SshAgentProvider
  endpoint: string
}

/**
 * 解析 SSH Agent 凭据在当前主机上的连接端点：
 * - 1Password：按平台返回默认端点（Linux 下自动回落检查 Flatpak / Snap 常见路径）
 * - system：读取 SSH_AUTH_SOCK（Windows 下回落默认 OpenSSH 命名管道）
 * - custom：使用用户配置的自定义路径
 */
export async function resolveSshAgentEndpoint(
  meta: Pick<SshCredentialMeta, 'name' | 'agentProvider' | 'agentSocketPath'>,
  options?: {
    platform?: NodeJS.Platform
    home?: string
    env?: NodeJS.ProcessEnv
    pathExists?: (targetPath: string) => Promise<boolean>
  },
): Promise<ResolvedAgentEndpoint> {
  const platform = options?.platform ?? process.platform
  const home = options?.home ?? homedir()
  const env = options?.env ?? process.env
  const pathExists = options?.pathExists ?? defaultPathExists
  const provider: SshAgentProvider = meta.agentProvider ?? 'system'

  const explicit = meta.agentSocketPath ? normalizeSshAgentSocketPath(meta.agentSocketPath) : ''
  if (explicit) {
    const endpoint =
      platform === 'win32' ? normalizeWindowsPipe(explicit) : expandHome(explicit, home)
    return { provider, endpoint }
  }

  if (provider === '1password') {
    if (platform === 'win32') {
      return { provider, endpoint: WINDOWS_DEFAULT_AGENT_PIPE }
    }
    if (platform === 'darwin') {
      return {
        provider,
        endpoint: posixPath.join(
          home,
          'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
        ),
      }
    }
    const candidates = [
      posixPath.join(home, '.1password/agent.sock'),
      posixPath.join(home, '.var/app/com.onepassword.OnePassword/data/.1password/agent.sock'),
      posixPath.join(home, 'snap/1password/current/.1password/agent.sock'),
    ]
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return { provider, endpoint: candidate }
      }
    }
    return { provider, endpoint: candidates[0]! }
  }

  if (provider === 'system') {
    const envSock = env.SSH_AUTH_SOCK?.trim()
    if (envSock) {
      return {
        provider,
        endpoint: platform === 'win32' ? normalizeWindowsPipe(envSock) : envSock,
      }
    }
    if (platform === 'win32') {
      return { provider, endpoint: WINDOWS_DEFAULT_AGENT_PIPE }
    }
    throw new Error(
      `SSH_AUTH_SOCK is not set on this host. Start an SSH agent or switch credential "${meta.name}" to 1Password or a custom socket path.`,
    )
  }

  throw new Error(`SSH agent socket path for credential "${meta.name}" is missing.`)
}

/** 当凭据限定了公钥指纹但 SSH Agent 中未找到匹配密钥时抛出的明确错误。 */
export class SshAgentKeyNotFoundError extends Error {
  constructor(
    readonly expectedFingerprint: string,
    readonly availableCount: number,
  ) {
    super(
      `Pinned public key (${expectedFingerprint}) was not found in the SSH agent (${availableCount} key(s) available). Unlock the agent or verify that this key is enabled.`,
    )
    this.name = 'SshAgentKeyNotFoundError'
  }
}

/** 判断对象是否为 ssh2 已解析的 ParsedKey 实例。 */
function isParsedKey(value: unknown): value is ParsedKey {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getPublicSSH' in value &&
    typeof (value as { getPublicSSH?: unknown }).getPublicSSH === 'function'
  )
}

/** 从 OpenSSHAgent.getIdentities 返回的条目中提取标准 ParsedKey。 */
export function extractParsedKey(entry: ParsedKey | PublicKeyEntry): ParsedKey | null {
  if (isParsedKey(entry)) return entry
  const inner = entry.pubKey
  if (isParsedKey(inner)) return inner
  const raw = inner.pubKey
  if (isParsedKey(raw)) return raw
  const parsed = sshUtils.parseKey(raw)
  return parsed instanceof Error || Array.isArray(parsed) ? null : parsed
}

/** OpenSSHAgent subclass that destroys active agent sockets immediately when aborted. */
export class CancellableOpenSSHAgent extends OpenSSHAgent {
  private readonly activeStreams = new Set<Duplex>()
  private readonly onAbort = (): void => {
    for (const stream of [...this.activeStreams]) {
      this.activeStreams.delete(stream)
      try {
        stream.destroy()
      } catch {
        // Ignore agent stream teardown errors.
      }
    }
  }

  constructor(
    socketPath: string,
    private readonly signal?: AbortSignal,
  ) {
    super(socketPath)
    this.signal?.addEventListener('abort', this.onAbort, { once: true })
  }

  detach(destroyActive: boolean): void {
    this.signal?.removeEventListener('abort', this.onAbort)
    if (destroyActive) this.onAbort()
  }

  override getStream(cb: GetStreamCallback): void {
    if (this.signal?.aborted) {
      cb(new Error('SSH agent request was cancelled.'))
      return
    }
    super.getStream((err, stream) => {
      if (err || !stream) {
        cb(err, stream)
        return
      }
      if (this.signal?.aborted) {
        try {
          stream.destroy()
        } catch {
          // Ignore agent stream teardown errors.
        }
        cb(new Error('SSH agent request was cancelled.'))
        return
      }
      this.activeStreams.add(stream)
      stream.once('close', () => {
        this.activeStreams.delete(stream)
      })
      cb(null, stream)
    })
  }
}

/**
 * 带公钥指纹过滤的 OpenSSHAgent：仅返回与指定 SHA-256 指纹匹配的密钥，
 * 等价于 OpenSSH `IdentitiesOnly yes`，避免密钥数超过服务器 `MaxAuthTries` 上限。
 */
export class FilteredOpenSSHAgent extends CancellableOpenSSHAgent {
  constructor(
    socketPath: string,
    private readonly expectedFingerprint: string,
    signal?: AbortSignal,
  ) {
    super(socketPath, signal)
  }

  override getIdentities(cb: IdentityCallback<ParsedKey>): void {
    super.getIdentities((err, keys) => {
      if (err) {
        cb(err)
        return
      }
      const list = Array.isArray(keys) ? keys : []
      const matched: ParsedKey[] = []
      for (const entry of list) {
        const parsed = extractParsedKey(entry)
        if (!parsed) continue
        if (formatHostKeyFingerprint(parsed.getPublicSSH()) === this.expectedFingerprint) {
          matched.push(parsed)
        }
      }
      if (matched.length === 0) {
        cb(new SshAgentKeyNotFoundError(this.expectedFingerprint, list.length))
        return
      }
      cb(null, matched)
    })
  }
}
