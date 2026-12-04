// Safely reads a Codex-generated image saved under `$CODEX_HOME/generated_images/<threadId>/`
// when a replayed `imageGeneration` item omits inline `result` bytes.

import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { readBytes } from '../files'
import { imageType } from '../media'
import { canonicalizePath, isAbsolutePath, isInside, samePath } from '../paths'
import { IMAGE_GENERATION_MAX_BYTES } from './mapper'

const SAFE_THREAD_ID = /^[^\\/\0]+$/

export interface ReadCodexGeneratedImageOptions {
  codexHome: string
  threadId: string
  savedPath: string
  platform: Platform
  maxBytes?: number
}

/**
 * Reads a regular raster image strictly owned by `threadId` inside
 * `<codexHome>/generated_images/<threadId>/`, refusing any symlink escape, cross-thread path,
 * oversized file, or non-image payload. Returns raw Base64 bytes, or null when refused/unreadable.
 */
export async function readCodexGeneratedImage(
  options: ReadCodexGeneratedImageOptions,
): Promise<string | null> {
  const { codexHome, threadId, savedPath, platform } = options
  const maxBytes = options.maxBytes ?? IMAGE_GENERATION_MAX_BYTES
  if (!codexHome || !savedPath || codexHome.includes('\0') || savedPath.includes('\0')) return null
  if (!threadId || threadId === '.' || threadId === '..' || !SAFE_THREAD_ID.test(threadId)) {
    return null
  }
  if (!isAbsolutePath(codexHome, platform) || !isAbsolutePath(savedPath, platform)) return null

  const p = platform === 'win32' ? path.win32 : path.posix
  let realFile: string
  try {
    const realHome = await canonicalizePath(codexHome, platform, realpath)
    const expectedDir = p.join(realHome, 'generated_images', threadId)
    const realDir = await canonicalizePath(expectedDir, platform, realpath)
    // Reject symlinks replacing `generated_images` or `<threadId>` itself.
    if (!samePath(realDir, expectedDir, platform)) return null

    // Reject symlinks at the target file path itself before resolving its canonical path.
    const linkInfo = await lstat(savedPath)
    if (!linkInfo.isFile()) return null

    realFile = await canonicalizePath(savedPath, platform, realpath)
    if (!isInside(realFile, realDir, platform)) return null
  } catch {
    return null
  }

  let handle: FileHandle | null = null
  try {
    handle = await open(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null
    const bytes = await readBytes(handle, info.size + 1)
    if (bytes.byteLength !== info.size || bytes.byteLength > maxBytes) return null
    if (imageType(bytes) === null) return null
    return bytes.toString('base64')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}
