// Safe, header-only inspection of local SSH private key files and native picker defaults.
// Never reads beyond a small header prefix and never returns private key contents across IPC.

import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { normalizeSshKeyFilePath, type SshKeyFileInspection } from '@shared/ssh-vault'

/** Maximum accepted size for a local private key file (matches SshSecretsStore limit). */
export const SSH_KEY_FILE_MAX_BYTES = 64 * 1024

/** Bounded prefix read used to inspect key format headers without reading the full key payload. */
const SSH_KEY_HEADER_READ_BYTES = 2048
const MAX_KEY_PATH_CHARS = 4096
const OPENSSH_MAGIC = Buffer.from('openssh-key-v1\0', 'ascii')
// eslint-disable-next-line no-control-regex
const PATH_CONTROL_RE = /[\u0000-\u001f\u007f]/
const PUTTY_HEADER_RE = /^PuTTY-User-Key-File-\d+:/i
const PUBLIC_KEY_PEM_RE =
  /^-----BEGIN (?:(?:RSA|EC|DSA|SSH2) )?PUBLIC KEY-----|^---- BEGIN SSH2 PUBLIC KEY ----/
const PUBLIC_KEY_OPENSSH_RE =
  /^(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+[A-Za-z0-9+/=]{16,}/
const OPENSSH_PRIVATE_RE = /^-----BEGIN OPENSSH PRIVATE KEY-----\n([\s\S]*)/
const LEGACY_PEM_PRIVATE_RE = /^-----BEGIN (RSA|EC|DSA) PRIVATE KEY-----\n([\s\S]*)/
const BASE64_BODY_RE = /^[A-Za-z0-9+/=]+$/

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
  }
  return value.startsWith('/')
}

/** Expands a leading `~` against `home` and returns the resolved path, or null when invalid. */
export function resolveLocalSshKeyPath(
  rawPath: string,
  options?: { home?: string; platform?: NodeJS.Platform },
): string | null {
  const normalized = normalizeSshKeyFilePath(rawPath)
  if (!normalized || normalized.length > MAX_KEY_PATH_CHARS || PATH_CONTROL_RE.test(normalized)) {
    return null
  }
  const platform = options?.platform ?? process.platform
  const home = options?.home ?? homedir()
  const p = platform === 'win32' ? path.win32 : path.posix

  let expanded = normalized
  if (normalized === '~') {
    expanded = home
  } else if (
    normalized.startsWith('~/') ||
    (platform === 'win32' && normalized.startsWith('~\\'))
  ) {
    expanded = p.join(home, normalized.slice(2))
  }
  if (!isAbsoluteForPlatform(expanded, platform)) return null
  return expanded
}

function readSshString(buf: Buffer, offset: number): { value: Buffer; next: number } | null {
  if (offset + 4 > buf.length) return null
  const len = buf.readUInt32BE(offset)
  const start = offset + 4
  const end = start + len
  if (end > buf.length) return null
  return { value: buf.subarray(start, end), next: end }
}

/** Parses only the unencrypted openssh-key-v1 binary header (ciphername, kdfname, pubkey type). */
function parseOpenSshHeader(bodyAfterBegin: string): SshKeyFileInspection {
  const lines = bodyAfterBegin.split('\n')
  const base64Chunks: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('-----END OPENSSH PRIVATE KEY-----')) break
    if (!BASE64_BODY_RE.test(trimmed)) return { status: 'unsupported_format' }
    base64Chunks.push(trimmed)
  }
  const joined = base64Chunks.join('')
  // A bounded prefix read may cut off mid-base64-line; align down to a 4-char quantum.
  const alignedLen = joined.length - (joined.length % 4)
  if (alignedLen < 32) return { status: 'unsupported_format' }

  const raw = Buffer.from(joined.slice(0, alignedLen), 'base64')
  if (raw.length < OPENSSH_MAGIC.length + 12) return { status: 'unsupported_format' }
  if (!raw.subarray(0, OPENSSH_MAGIC.length).equals(OPENSSH_MAGIC)) {
    return { status: 'unsupported_format' }
  }

  let offset = OPENSSH_MAGIC.length
  const cipher = readSshString(raw, offset)
  if (!cipher || cipher.value.length === 0 || cipher.value.length > 64) {
    return { status: 'unsupported_format' }
  }
  const cipherName = cipher.value.toString('ascii')
  offset = cipher.next

  const kdf = readSshString(raw, offset)
  if (!kdf || kdf.value.length === 0 || kdf.value.length > 64) {
    return { status: 'unsupported_format' }
  }
  const kdfName = kdf.value.toString('ascii')
  offset = kdf.next

  let algorithm: string | undefined
  const kdfOpts = readSshString(raw, offset)
  if (kdfOpts && kdfOpts.next + 4 <= raw.length) {
    const numKeys = raw.readUInt32BE(kdfOpts.next)
    if (numKeys >= 1) {
      const pubBlob = readSshString(raw, kdfOpts.next + 4)
      if (pubBlob) {
        const keyType = readSshString(pubBlob.value, 0)
        if (keyType && keyType.value.length > 0 && keyType.value.length <= 64) {
          const parsedAlgo = keyType.value.toString('ascii')
          if (/^[A-Za-z0-9@._-]+$/.test(parsedAlgo)) {
            algorithm = parsedAlgo
          }
        }
      }
    }
  }

  const encrypted = cipherName !== 'none' || kdfName !== 'none'
  return {
    status: 'valid',
    format: 'openssh',
    encrypted,
    ...(algorithm ? { algorithm } : {}),
  }
}

/** Parses only legacy RSA/EC/DSA PEM headers (encryption metadata and base64 presence). */
function parseLegacyPemHeader(
  kind: 'RSA' | 'EC' | 'DSA',
  bodyAfterBegin: string,
): SshKeyFileInspection {
  const lines = bodyAfterBegin.split('\n')
  let encrypted = false
  let hasBody = false
  let inHeaders = true

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      inHeaders = false
      continue
    }
    if (trimmed === `-----END ${kind} PRIVATE KEY-----`) break
    if (inHeaders && /^[A-Za-z0-9-]+:\s*\S/.test(trimmed)) {
      if (/^Proc-Type:\s*4,\s*ENCRYPTED$/i.test(trimmed) || /^DEK-Info:\s*\S+/i.test(trimmed)) {
        encrypted = true
      }
      continue
    }
    inHeaders = false
    if (!BASE64_BODY_RE.test(trimmed)) return { status: 'unsupported_format' }
    hasBody = true
  }

  if (!hasBody) return { status: 'unsupported_format' }
  const algorithm = kind === 'RSA' ? 'ssh-rsa' : kind === 'EC' ? 'ecdsa' : 'ssh-dss'
  return {
    status: 'valid',
    format: 'pem',
    encrypted,
    algorithm,
  }
}

/**
 * Inspects a bounded key-file header buffer and classifies format & encryption without exposing
 * any secret material.
 */
export function inspectSshKeyHeader(headerBuf: Buffer): SshKeyFileInspection {
  if (headerBuf.length === 0) return { status: 'empty' }
  if (headerBuf.includes(0)) return { status: 'unsupported_format' }

  const text = headerBuf
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trimStart()
  if (!text) return { status: 'empty' }

  if (PUTTY_HEADER_RE.test(text)) {
    return { status: 'unsupported_ppk' }
  }
  if (PUBLIC_KEY_PEM_RE.test(text) || PUBLIC_KEY_OPENSSH_RE.test(text)) {
    return { status: 'public_key' }
  }

  const openSshMatch = OPENSSH_PRIVATE_RE.exec(text)
  if (openSshMatch) {
    return parseOpenSshHeader(openSshMatch[1]!)
  }

  const pemMatch = LEGACY_PEM_PRIVATE_RE.exec(text)
  if (pemMatch) {
    return parseLegacyPemHeader(pemMatch[1] as 'RSA' | 'EC' | 'DSA', pemMatch[2]!)
  }

  return { status: 'unsupported_format' }
}

/**
 * Asynchronously verifies that `rawPath` points to a readable regular file and inspects only its
 * leading header bytes to determine whether the SSH private key format is supported.
 */
export async function inspectLocalSshKeyFile(
  rawPath: string,
  options?: { home?: string; platform?: NodeJS.Platform },
): Promise<SshKeyFileInspection> {
  const resolved = resolveLocalSshKeyPath(rawPath, options)
  if (!resolved) return { status: 'invalid_path' }

  let info
  try {
    info = await stat(resolved)
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'not_found' }
    if (code === 'EACCES' || code === 'EPERM') return { status: 'unreadable' }
    return { status: 'unreadable' }
  }

  if (info.isDirectory()) return { status: 'is_directory' }
  if (!info.isFile()) return { status: 'not_regular_file' }
  if (info.size === 0) return { status: 'empty' }
  if (info.size > SSH_KEY_FILE_MAX_BYTES) return { status: 'too_large' }

  const toRead = Math.min(info.size, SSH_KEY_HEADER_READ_BYTES)
  let handle
  try {
    handle = await open(resolved, 'r')
    const buf = Buffer.alloc(toRead)
    const { bytesRead } = await handle.read(buf, 0, toRead, 0)
    return inspectSshKeyHeader(buf.subarray(0, bytesRead))
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'not_found' }
    if (code === 'EISDIR') return { status: 'is_directory' }
    return { status: 'unreadable' }
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Plain English error reason for rejecting an invalid key file path in the main process. */
export function sshKeyFileErrorMessage(inspection: SshKeyFileInspection): string {
  switch (inspection.status) {
    case 'invalid_path':
      return 'Enter an absolute private key file path or a path starting with ~/.'
    case 'not_found':
      return 'Private key file was not found at this path.'
    case 'unreadable':
      return 'Private key file could not be read. Check file permissions.'
    case 'is_directory':
      return 'The selected path is a folder, not a private key file.'
    case 'not_regular_file':
      return 'The selected path is not a regular file.'
    case 'empty':
      return 'The selected private key file is empty.'
    case 'too_large':
      return 'Private key file exceeds the 64 KB size limit.'
    case 'unsupported_ppk':
      return 'PuTTY .ppk private keys are not supported. Convert the key to OpenSSH or PEM format first.'
    case 'public_key':
      return 'This is a public key (.pub). Select the matching private key file instead.'
    case 'unsupported_format':
      return 'Unsupported private key format. Select an OpenSSH or PEM (RSA/EC/DSA) private key.'
    case 'valid':
      return ''
  }
}

async function isExistingDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/** Picks the initial directory for the native SSH key file chooser (`~/.ssh` when it exists). */
export async function resolveSshKeyDialogDefaultPath(
  currentPath?: string,
  options?: { home?: string; platform?: NodeJS.Platform },
): Promise<string> {
  const home = options?.home ?? homedir()
  const platform = options?.platform ?? process.platform
  const p = platform === 'win32' ? path.win32 : path.posix

  if (currentPath?.trim()) {
    const resolved = resolveLocalSshKeyPath(currentPath, options)
    if (resolved) {
      if (await isExistingDirectory(resolved)) return resolved
      const parent = p.dirname(resolved)
      if (parent && (await isExistingDirectory(parent))) return parent
    }
  }

  const sshDir = p.join(home, '.ssh')
  if (await isExistingDirectory(sshDir)) return sshDir
  return home
}
