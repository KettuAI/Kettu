// Detects macOS Finder alias files (both modern bookmark-based aliases and classic FinderInfo
// resource-fork aliases) asynchronously without resolving or executing alias targets.

import { execFile, type ExecFileException } from 'node:child_process'
import { open } from 'node:fs/promises'
import type { Platform } from '@shared/platform'

const MACOS_BOOKMARK_HEADER_BYTES = 16
const BOOKMARK_PREFIX = Buffer.from('book', 'ascii')
const BOOKMARK_MARKER = Buffer.from('mark', 'ascii')
const BOOKMARK_RESERVED = Buffer.alloc(4)
const FINDER_INFO_XATTR = 'com.apple.FinderInfo'
const FINDER_INFO_FLAGS_OFFSET = 8
const FINDER_FLAG_IS_ALIAS = 0x8000
const XATTR_TIMEOUT_MS = 5_000
const XATTR_MAX_BUFFER = 64 * 1024

const XATTR_MISSING_PATTERN = /No such xattr|\bENOATTR\b|\[Errno 93\]/i
const XATTR_UNSUPPORTED_PATTERN =
  /\b(?:ENOTSUP|EOPNOTSUPP|ENOSYS)\b|\[Errno (?:45|78)\]|Operation not supported|Function not implemented/i

export type RunXattrCommand = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; maxBuffer: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>

export interface IsMacosFinderAliasOptions {
  /** Override host platform (defaults to `process.platform`) for cross-platform unit tests. */
  hostPlatform?: Platform
  /** Override reading the leading bytes of the file for unit tests. */
  readHeader?: (filePath: string, maxBytes: number) => Promise<Uint8Array>
  /** Override reading `com.apple.FinderInfo` raw bytes for unit tests. */
  readFinderInfo?: (filePath: string) => Promise<Uint8Array | null>
  /** Override executing `/usr/bin/xattr` for unit tests. */
  runCommand?: RunXattrCommand
}

function runSystemXattr(
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; maxBuffer: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        env: options.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as ExecFileException & { stdout?: string; stderr?: string }
          err.stdout = stdout
          err.stderr = stderr
          reject(err)
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

async function readFileHeader(filePath: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function bytesEqualAt(haystack: Uint8Array, offset: number, expected: Uint8Array): boolean {
  if (haystack.byteLength < offset + expected.byteLength) return false
  for (let i = 0; i < expected.byteLength; i++) {
    if (haystack[offset + i] !== expected[i]) return false
  }
  return true
}

/**
 * Whether `bytes` starts with Apple's macOS bookmark / Finder alias header
 * (`book<4 bytes>mark\0\0\0\0`, typically `book\0\0\0\0mark\0\0\0\0`).
 */
export function hasMacosBookmarkAliasHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MACOS_BOOKMARK_HEADER_BYTES) return false
  return (
    bytesEqualAt(bytes, 0, BOOKMARK_PREFIX) &&
    bytesEqualAt(bytes, 8, BOOKMARK_MARKER) &&
    bytesEqualAt(bytes, 12, BOOKMARK_RESERVED)
  )
}

/** Parses `/usr/bin/xattr -px` whitespace-separated hexadecimal output into raw bytes. */
export function parseXattrHexOutput(stdout: string): Uint8Array | null {
  const compact = stdout.replace(/\s+/g, '')
  if (compact.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(compact)) return null
  return Uint8Array.from(Buffer.from(compact, 'hex'))
}

/**
 * Whether a 32-byte `com.apple.FinderInfo` payload has the `kIsAlias` flag (`0x8000`) set in
 * big-endian `fdFlags` at bytes 8..9.
 */
export function hasFinderInfoAliasFlag(finderInfo: Uint8Array): boolean {
  if (finderInfo.byteLength < FINDER_INFO_FLAGS_OFFSET + 2) return false
  const flags =
    (finderInfo[FINDER_INFO_FLAGS_OFFSET]! << 8) | finderInfo[FINDER_INFO_FLAGS_OFFSET + 1]!
  return (flags & FINDER_FLAG_IS_ALIAS) !== 0
}

function isIgnorableXattrError(error: unknown): boolean {
  const err = error as (NodeJS.ErrnoException & { stderr?: string }) | undefined
  const code = typeof err?.code === 'string' ? err.code : ''
  if (code === 'ENOATTR' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') {
    return true
  }
  const detail = `${err?.stderr ?? ''}\n${err?.message ?? ''}`
  return XATTR_MISSING_PATTERN.test(detail) || XATTR_UNSUPPORTED_PATTERN.test(detail)
}

/**
 * Reads `com.apple.FinderInfo` bytes for `filePath` via `/usr/bin/xattr -s -px`.
 * Returns `null` when the attribute is absent or the filesystem does not support extended
 * attributes; throws on unexpected failures or malformed output so callers fail closed.
 */
export async function readMacosFinderInfo(
  filePath: string,
  runCommand: RunXattrCommand = runSystemXattr,
): Promise<Uint8Array | null> {
  try {
    const { stdout, stderr } = await runCommand(
      '/usr/bin/xattr',
      ['-s', '-px', '--', FINDER_INFO_XATTR, filePath],
      {
        timeoutMs: XATTR_TIMEOUT_MS,
        maxBuffer: XATTR_MAX_BUFFER,
        env: { ...process.env, LC_ALL: 'C' },
      },
    )
    if (stderr.trim() !== '') {
      throw new Error(`Failed to inspect macOS FinderInfo: ${stderr.trim()}`)
    }
    const bytes = parseXattrHexOutput(stdout)
    if (bytes === null) {
      throw new Error('Failed to parse macOS FinderInfo hex output')
    }
    return bytes
  } catch (error) {
    if (isIgnorableXattrError(error)) return null
    const detail =
      (error as { stderr?: string } | undefined)?.stderr?.trim() ||
      (error instanceof Error ? error.message : String(error))
    throw new Error(`Unable to inspect macOS FinderInfo: ${detail}`, { cause: error })
  }
}

/**
 * Returns whether `filePath` is a macOS Finder alias file, checking both the bookmark file magic
 * header and the `com.apple.FinderInfo` `kIsAlias` flag (`0x8000`). Throws on unexpected I/O or
 * extended-attribute inspection errors so callers fail closed.
 */
export async function isMacosFinderAlias(
  filePath: string,
  options: IsMacosFinderAliasOptions = {},
): Promise<boolean> {
  const readHeader = options.readHeader ?? readFileHeader
  const header = await readHeader(filePath, MACOS_BOOKMARK_HEADER_BYTES)
  if (hasMacosBookmarkAliasHeader(header)) return true

  let finderInfo: Uint8Array | null = null
  if (options.readFinderInfo) {
    finderInfo = await options.readFinderInfo(filePath)
  } else if (options.runCommand || (options.hostPlatform ?? process.platform) === 'darwin') {
    finderInfo = await readMacosFinderInfo(filePath, options.runCommand)
  }
  return finderInfo !== null && hasFinderInfoAliasFlag(finderInfo)
}
