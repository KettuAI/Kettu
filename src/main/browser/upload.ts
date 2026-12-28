// 浏览器本地文件上传路径安全核验：解析相对与家目录路径、阻断设备/控制字符路径、
// 核验存在性/非目录/常规文件/可读性，并通过 realpath 揭示符号链接真实目标。

import { createHash } from 'node:crypto'
import { access, constants as fsConstants, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_PATH_CHARS,
  type BrowserUploadFileInfo,
} from '@shared/browser'
import { ToolFailure } from './cdp'

/** 校验失败时的错误码与文件系统依赖，便于单测注入模拟文件系统。 */
export interface UploadFileSystem {
  stat(filePath: string): Promise<{ isFile(): boolean; isDirectory(): boolean; size: number }>
  realpath(filePath: string): Promise<string>
  access(filePath: string, mode: number): Promise<void>
}

export interface ValidateUploadFilesOptions {
  /** 解析相对路径所用的基准目录（一般为会话工作目录或项目路径）。 */
  baseDir?: string
  /** 家目录路径，用于展开 `~/` 或 `~\`。 */
  homeDir?: string
  /** 路径实现（默认 `path`，测试时可切换 `path.win32` / `path.posix`）。 */
  pathImpl?: Pick<typeof path, 'isAbsolute' | 'resolve' | 'join' | 'basename'>
  /** 可选注入的文件系统实现。 */
  fs?: UploadFileSystem
  /** 是否按 Windows 规则大小写不敏感去重并拦截 Windows 设备命名空间路径。 */
  win32?: boolean
}

const DEFAULT_FS: UploadFileSystem = {
  stat: (filePath) => stat(filePath),
  realpath: (filePath) => realpath(filePath),
  access: (filePath, mode) => access(filePath, mode),
}

// 匹配 ASCII 控制字符（含 NUL）。
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
// 匹配 Windows 设备/命名空间前缀（如 \\.\COM1、\\?\C:\...、//./...）。
const WINDOWS_DEVICE_PREFIX = /^(?:\\\\[.?]\\|\/\/[.?]\/)/

/** 返回 http(s) URL 的规范化 origin（`scheme://host`）；非 http(s) 返回 null。 */
export function originOf(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const parsed = URL.parse(url)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  return parsed.origin
}

/** 展开路径开头的 `~` 并按需基于 `baseDir` 解析为绝对路径（保留原始空格与中文字符）。 */
export function resolveLocalUploadPath(
  rawPath: string,
  options: Pick<ValidateUploadFilesOptions, 'baseDir' | 'homeDir' | 'pathImpl' | 'win32'> = {},
): string {
  const pathImpl = options.pathImpl ?? path
  const homeDir = options.homeDir ?? homedir()
  const trimmed = rawPath.trim()
  if (trimmed === '') {
    throw new ToolFailure('invalid', 'File path must not be empty.')
  }
  if (trimmed.length > MAX_UPLOAD_PATH_CHARS) {
    throw new ToolFailure(
      'invalid',
      `File path exceeds the maximum length of ${MAX_UPLOAD_PATH_CHARS} characters.`,
    )
  }
  if (CONTROL_CHARS.test(rawPath)) {
    throw new ToolFailure('invalid', 'File path contains unsupported control characters.')
  }
  if (WINDOWS_DEVICE_PREFIX.test(trimmed)) {
    throw new ToolFailure('not_allowed', `Device or namespace path is not allowed: "${trimmed}".`)
  }
  let expanded = trimmed
  if (expanded === '~') {
    expanded = homeDir
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = pathImpl.join(homeDir, expanded.slice(2))
  }
  if (pathImpl.isAbsolute(expanded)) {
    return pathImpl.resolve(expanded)
  }
  const baseDir = options.baseDir?.trim() ?? ''
  if (baseDir === '') {
    throw new ToolFailure(
      'invalid',
      `Relative path "${trimmed}" requires a session working directory. Pass an absolute local file path instead.`,
    )
  }
  return pathImpl.resolve(baseDir, expanded)
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

const HASH_CHUNK_BYTES = 64 * 1024

/** Content and metadata fingerprint captured when an upload approval is issued. */
export interface UploadFileFingerprint {
  path: string
  sha256: string
  size: number
  mtimeMs: number
  ino: number
}

/** Computes a SHA-256 content hash plus size/mtime/inode metadata on an open read-only handle. */
export async function fingerprintLocalUploadFile(
  canonicalPath: string,
): Promise<UploadFileFingerprint> {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(canonicalPath, openFlags)
  } catch (caught) {
    const code = errnoCode(caught)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ToolFailure('invalid', `Local file does not exist: "${canonicalPath}".`)
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
      throw new ToolFailure('not_allowed', `Local file cannot be read safely: "${canonicalPath}".`)
    }
    throw new ToolFailure(
      'invalid',
      `Cannot read local file "${canonicalPath}": ${(caught as Error)?.message ?? String(caught)}`,
    )
  }

  try {
    const before = await handle.stat()
    if (before.isDirectory()) {
      throw new ToolFailure(
        'invalid',
        `"${canonicalPath}" is a directory, not a file. Specify one or more regular files to upload.`,
      )
    }
    if (!before.isFile()) {
      throw new ToolFailure(
        'invalid',
        `"${canonicalPath}" is not a regular file and cannot be uploaded.`,
      )
    }

    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    let totalBytes = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      totalBytes += bytesRead
    }

    const after = await handle.stat()
    if (
      totalBytes !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ino !== after.ino
    ) {
      throw new ToolFailure(
        'not_allowed',
        'Local file changed while being inspected for upload. Call browser_upload_file again to request approval.',
      )
    }

    const size = Number.isFinite(before.size) && before.size >= 0 ? Math.trunc(before.size) : 0
    return {
      path: canonicalPath,
      sha256: hash.digest('hex'),
      size,
      mtimeMs: before.mtimeMs,
      ino: before.ino,
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Fingerprints every validated local upload file in order. */
export async function fingerprintLocalUploadFiles(
  files: readonly BrowserUploadFileInfo[],
): Promise<UploadFileFingerprint[]> {
  const out: UploadFileFingerprint[] = []
  for (const file of files) {
    out.push(await fingerprintLocalUploadFile(file.path))
  }
  return out
}

/** Verifies that two upload file fingerprint sequences match identically in path, content, and metadata. */
export function uploadFingerprintsMatch(
  expected: readonly UploadFileFingerprint[],
  actual: readonly UploadFileFingerprint[],
): boolean {
  if (expected.length !== actual.length) return false
  return expected.every((item, index) => {
    const candidate = actual[index]!
    return (
      item.path === candidate.path &&
      item.sha256 === candidate.sha256 &&
      item.size === candidate.size &&
      item.mtimeMs === candidate.mtimeMs &&
      item.ino === candidate.ino
    )
  })
}

/**
 * 校验 `browser_upload_file` 传入的本机文件列表：
 * 1. 校验数量、非空、无控制字符与无危险设备路径前缀；
 * 2. 校验每个路径在本地磁盘存在、为常规文件（拒绝目录/管道/设备）且当前进程具备读权限；
 * 3. 解析 `realpath` 揭示符号链接真实目标（防止符号链接欺骗审批卡展示），并按规范路径去重。
 */
export async function validateLocalUploadFiles(
  rawPaths: unknown,
  options: ValidateUploadFilesOptions = {},
): Promise<BrowserUploadFileInfo[]> {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_UPLOAD_FILES) {
    throw new ToolFailure('invalid', `paths must list 1 to ${MAX_UPLOAD_FILES} local file paths.`)
  }
  const fsOps = options.fs ?? DEFAULT_FS
  const pathImpl = options.pathImpl ?? path
  const isWin = options.win32 ?? process.platform === 'win32'
  const out: BrowserUploadFileInfo[] = []
  const seen = new Set<string>()

  for (const item of rawPaths) {
    if (typeof item !== 'string') {
      throw new ToolFailure('invalid', 'Every entry in paths must be a file path string.')
    }
    const resolved = resolveLocalUploadPath(item, options)
    let info: { isFile(): boolean; isDirectory(): boolean; size: number }
    try {
      info = await fsOps.stat(resolved)
    } catch (caught) {
      const code = errnoCode(caught)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new ToolFailure('invalid', `Local file does not exist: "${item}".`)
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw new ToolFailure('not_allowed', `No read permission for local file: "${item}".`)
      }
      throw new ToolFailure(
        'invalid',
        `Cannot inspect local file "${item}": ${(caught as Error)?.message ?? String(caught)}`,
      )
    }
    if (info.isDirectory()) {
      throw new ToolFailure(
        'invalid',
        `"${item}" is a directory, not a file. Specify one or more regular files to upload.`,
      )
    }
    if (!info.isFile()) {
      throw new ToolFailure('invalid', `"${item}" is not a regular file and cannot be uploaded.`)
    }
    let canonical: string
    try {
      canonical = await fsOps.realpath(resolved)
    } catch (caught) {
      const code = errnoCode(caught)
      if (code === 'EACCES' || code === 'EPERM') {
        throw new ToolFailure('not_allowed', `No read permission for local file: "${item}".`)
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new ToolFailure('invalid', `Local file does not exist: "${item}".`)
      }
      throw new ToolFailure(
        'invalid',
        `Cannot resolve local file "${item}": ${(caught as Error)?.message ?? String(caught)}`,
      )
    }
    try {
      await fsOps.access(canonical, fsConstants.R_OK)
    } catch (caught) {
      const code = errnoCode(caught)
      if (code === 'EACCES' || code === 'EPERM') {
        throw new ToolFailure('not_allowed', `No read permission for local file: "${canonical}".`)
      }
      throw new ToolFailure(
        'invalid',
        `Local file is not readable "${canonical}": ${(caught as Error)?.message ?? String(caught)}`,
      )
    }
    const dedupeKey = isWin ? canonical.toLowerCase() : canonical
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const size = Number.isFinite(info.size) && info.size >= 0 ? Math.trunc(info.size) : 0
    out.push({
      path: canonical,
      name: pathImpl.basename(canonical) || canonical,
      size,
    })
  }
  return out
}
