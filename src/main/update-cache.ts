// 清理已安装完成的过期更新缓存文件（不依赖 Electron，便于单元测试）。

import { readdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Platform } from '@shared/platform'
import type { Logger } from './log'
import {
  cleanupStaleParts,
  DEFAULT_PART_TTL_MS,
  DESKTOP_RESUME_DIR_NAME,
} from './update-range-resume'
import { compareVersions } from './update-state'

const UPDATER_CACHE_DIR_NAME = 'kettu-updater'
// Matches versioned desktop installer filenames such as Kettu-0.1.49-x64-setup.exe,
// Kettu-0.1.49-beta.1-x64-setup.exe, Kettu-0.1.49-arm64-mac.zip, and Kettu-0.1.49-arm64.dmg.
const VERSION_BEFORE_ARTIFACT_SUFFIX =
  /Kettu-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)*?)-(?:x64|arm64|ia32|universal|amd64|setup|mac)(?=[-.]|$)/
const VERSION_IN_FILENAME = /Kettu-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-/

/** 返回当前平台下 electron-updater 使用的缓存目录。 */
export function updaterCacheDir(
  platform: Platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), UPDATER_CACHE_DIR_NAME)
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Caches', UPDATER_CACHE_DIR_NAME)
  }
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), UPDATER_CACHE_DIR_NAME)
}

function versionFromFilename(name: string): string | null {
  return (
    VERSION_BEFORE_ARTIFACT_SUFFIX.exec(name)?.[1] ?? VERSION_IN_FILENAME.exec(name)?.[1] ?? null
  )
}

/**
 * Reads the version recorded in `<cacheDir>/pending/update-info.json`, or returns null when no
 * pending update metadata exists or cannot be parsed.
 */
export async function readPendingUpdateVersion(cacheDir: string): Promise<string | null> {
  try {
    const raw = await readFile(join(cacheDir, 'pending', 'update-info.json'), 'utf8')
    const info = JSON.parse(raw) as { fileName?: unknown }
    const fileName = typeof info.fileName === 'string' ? info.fileName : null
    return fileName ? versionFromFilename(fileName) : null
  } catch {
    return null
  }
}

/**
 * 清理已安装完成的过期更新缓存：
 * - 所有平台：若 pending/update-info.json 指向的版本 <= currentVersion，则清空 pending/
 *   （保留版本号 > currentVersion 的待安装更新，避免误删已下载未重启的更新）。
 * - Windows：因已禁用增量下载（disableDifferentialDownload = true），额外删除根目录冗余的 installer.exe。
 * - macOS：保留根目录 update.zip 和 current.blockmap 以维持增量下载；
 *   同时清理 Link 模式 <userData>/updates/ 下版本号 <= currentVersion 的 .dmg 及残留 .part。
 */
export async function cleanupStaleUpdateCache(options: {
  platform: Platform
  currentVersion: string
  cacheDir?: string
  dmgFolder?: string
  log: Logger
}): Promise<void> {
  const cacheDir = options.cacheDir ?? updaterCacheDir(options.platform)
  const pendingDir = join(cacheDir, 'pending')

  // 1. 清理 pending/（仅当缓存版本 <= 当前运行版本时）
  try {
    const raw = await readFile(join(pendingDir, 'update-info.json'), 'utf8')
    const info = JSON.parse(raw) as { fileName?: unknown }
    const fileName = typeof info.fileName === 'string' ? info.fileName : null
    const cachedVersion = fileName ? versionFromFilename(fileName) : null
    if (cachedVersion && compareVersions(cachedVersion, options.currentVersion) <= 0) {
      await rm(pendingDir, { recursive: true, force: true })
      options.log.info(
        `Cleaned stale pending update cache (${cachedVersion} <= ${options.currentVersion})`,
      )
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      options.log.debug(`Skipped pending update cleanup: ${String(error)}`)
    }
  }

  // 2. Windows 清理根目录冗余的 installer.exe（Windows 已禁用增量下载）
  if (options.platform === 'win32') {
    await rm(join(cacheDir, 'installer.exe'), { force: true }).catch(() => undefined)
  }

  // 3. macOS Link 模式清理已过期的 .dmg / 残留 .part
  if (options.platform === 'darwin' && options.dmgFolder) {
    try {
      for (const entry of await readdir(options.dmgFolder)) {
        if (entry.endsWith('.part')) {
          await rm(join(options.dmgFolder, entry), { force: true })
          continue
        }
        if (entry.endsWith('.dmg')) {
          const ver = versionFromFilename(entry)
          if (ver && compareVersions(ver, options.currentVersion) <= 0) {
            await rm(join(options.dmgFolder, entry), { force: true })
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        options.log.debug(`Skipped dmg cache cleanup: ${String(error)}`)
      }
    }
  }

  // 4. Clean expired or already-installed resumable `.part` files in `kettu-updater/resume`.
  await cleanupStaleParts(join(cacheDir, DESKTOP_RESUME_DIR_NAME), {
    now: Date.now(),
    ttlMs: DEFAULT_PART_TTL_MS,
    maxVersion: options.currentVersion,
  }).catch(() => undefined)
}
