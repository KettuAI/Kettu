import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Logger } from './log'
import { cleanupStaleUpdateCache, updaterCacheDir } from './update-cache'

const noopLog: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

describe('update-cache (#4070)', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kettu-update-cache-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('按平台推导正确的 updaterCacheDir', () => {
    expect(
      updaterCacheDir('win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a'),
    ).toBe(join('C:\\Users\\a\\AppData\\Local', 'kettu-updater'))
    expect(updaterCacheDir('darwin', {}, '/Users/tester')).toBe(
      join('/Users/tester', 'Library', 'Caches', 'kettu-updater'),
    )
    expect(updaterCacheDir('linux', { XDG_CACHE_HOME: '/tmp/xdg' }, '/home/tester')).toBe(
      join('/tmp/xdg', 'kettu-updater'),
    )
  })

  it('Windows 删除冗余 installer.exe 与过期 pending/，但保留待安装的更高版本 pending/', async () => {
    const cacheDir = join(root, 'win-stale')
    const pendingDir = join(cacheDir, 'pending')
    await mkdir(pendingDir, { recursive: true })
    await writeFile(join(cacheDir, 'installer.exe'), 'old-installer')
    await writeFile(join(pendingDir, 'Kettu-0.1.49-x64-setup.exe'), 'old-setup')
    await writeFile(
      join(pendingDir, 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.1.49-x64-setup.exe' }),
    )

    await cleanupStaleUpdateCache({
      platform: 'win32',
      currentVersion: '0.1.49',
      cacheDir,
      log: noopLog,
    })

    expect(await exists(join(cacheDir, 'installer.exe'))).toBe(false)
    expect(await exists(pendingDir)).toBe(false)

    // 更高版本 pending 必须保留，避免误删已下载未重启的更新。
    const newerCache = join(root, 'win-newer')
    const newerPending = join(newerCache, 'pending')
    await mkdir(newerPending, { recursive: true })
    await writeFile(join(newerCache, 'installer.exe'), 'old-installer')
    await writeFile(join(newerPending, 'Kettu-0.1.50-x64-setup.exe'), 'new-setup')
    await writeFile(
      join(newerPending, 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.1.50-x64-setup.exe' }),
    )

    await cleanupStaleUpdateCache({
      platform: 'win32',
      currentVersion: '0.1.49',
      cacheDir: newerCache,
      log: noopLog,
    })

    expect(await exists(join(newerCache, 'installer.exe'))).toBe(false)
    expect(await exists(join(newerPending, 'Kettu-0.1.50-x64-setup.exe'))).toBe(true)
  })

  it('macOS 清理过期 pending/ 与旧 dmg/part，并保留增量基准 update.zip、current.blockmap 与新版本 dmg', async () => {
    const cacheDir = join(root, 'mac-cache')
    const pendingDir = join(cacheDir, 'pending')
    const dmgFolder = join(root, 'updates')
    await mkdir(pendingDir, { recursive: true })
    await mkdir(dmgFolder, { recursive: true })

    await writeFile(join(cacheDir, 'update.zip'), 'baseline-zip')
    await writeFile(join(cacheDir, 'current.blockmap'), 'baseline-blockmap')
    await writeFile(join(pendingDir, 'Kettu-0.1.49-arm64-mac.zip'), 'stale-zip')
    await writeFile(
      join(pendingDir, 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.1.49-arm64-mac.zip' }),
    )

    await writeFile(join(dmgFolder, 'Kettu-0.1.48-arm64.dmg'), 'older-dmg')
    await writeFile(join(dmgFolder, 'Kettu-0.1.49-arm64.dmg'), 'current-dmg')
    await writeFile(join(dmgFolder, 'Kettu-0.1.50-arm64.dmg'), 'newer-dmg')
    await writeFile(join(dmgFolder, 'Kettu-0.1.50-arm64.dmg.part'), 'partial')

    await cleanupStaleUpdateCache({
      platform: 'darwin',
      currentVersion: '0.1.49',
      cacheDir,
      dmgFolder,
      log: noopLog,
    })

    expect(await exists(pendingDir)).toBe(false)
    expect(await exists(join(cacheDir, 'update.zip'))).toBe(true)
    expect(await exists(join(cacheDir, 'current.blockmap'))).toBe(true)
    expect(await exists(join(dmgFolder, 'Kettu-0.1.48-arm64.dmg'))).toBe(false)
    expect(await exists(join(dmgFolder, 'Kettu-0.1.49-arm64.dmg'))).toBe(false)
    expect(await exists(join(dmgFolder, 'Kettu-0.1.50-arm64.dmg.part'))).toBe(false)
    expect(await exists(join(dmgFolder, 'Kettu-0.1.50-arm64.dmg'))).toBe(true)
  })

  it('目录缺失或 update-info.json 损坏/无版本号时静默跳过且不误删', async () => {
    await expect(
      cleanupStaleUpdateCache({
        platform: 'darwin',
        currentVersion: '0.1.49',
        cacheDir: join(root, 'missing-cache'),
        dmgFolder: join(root, 'missing-dmg'),
        log: noopLog,
      }),
    ).resolves.toBeUndefined()

    const badCache = join(root, 'bad-json')
    const badPending = join(badCache, 'pending')
    await mkdir(badPending, { recursive: true })
    await writeFile(join(badPending, 'update-info.json'), '{not-json')
    await writeFile(join(badPending, 'keep-me'), 'keep')

    await cleanupStaleUpdateCache({
      platform: 'darwin',
      currentVersion: '0.1.49',
      cacheDir: badCache,
      log: noopLog,
    })
    expect(await exists(join(badPending, 'keep-me'))).toBe(true)

    const noVersionCache = join(root, 'no-version')
    const noVersionPending = join(noVersionCache, 'pending')
    await mkdir(noVersionPending, { recursive: true })
    await writeFile(
      join(noVersionPending, 'update-info.json'),
      JSON.stringify({ fileName: 'installer-without-semver.exe' }),
    )
    await cleanupStaleUpdateCache({
      platform: 'win32',
      currentVersion: '0.1.49',
      cacheDir: noVersionCache,
      log: noopLog,
    })
    expect(await exists(noVersionPending)).toBe(true)
  })
})
