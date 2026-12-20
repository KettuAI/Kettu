import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { INDEX_FILE, INDEX_FORMAT } from '../agent-host/search/index'
import { inThreadWorker } from '../agent-host/testing/thread-worker'
import { ThreadStore } from '../agent-host/threads/store'
import { RELEASE_NOTES_CACHE_FILE } from './release-notes-cache'
import { createStorageCleanupService, SEARCH_INDEX_FORMAT } from './storage-cleanup'

const dirs: string[] = []
const stores: ThreadStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix = 'kettu-storage-cleanup-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function writeSized(filePath: string, content: string | Buffer): number {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  return Buffer.byteLength(content)
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

describe('storage-cleanup', () => {
  it('stays aligned with SearchIndex INDEX_FORMAT', () => {
    expect(SEARCH_INDEX_FORMAT).toBe(INDEX_FORMAT)
  })

  it('scans every category accurately while marking threads.db protected and read-only', async () => {
    const root = makeTempDir()
    const userDataPath = path.join(root, 'userData')
    const logsDir = path.join(root, 'logs')
    const updaterCache = path.join(root, 'kettu-updater')
    const dmgFolder = path.join(userDataPath, 'updates')

    // Active and rotated logs
    writeSized(path.join(logsDir, 'main.log'), 'active-main-log')
    writeSized(path.join(logsDir, 'agent-host.log'), 'active-agent-log')
    writeSized(path.join(logsDir, 'debug-ports.json'), '{}')
    const log1 = writeSized(path.join(logsDir, 'main.1.log'), 'x'.repeat(120))
    const log2 = writeSized(path.join(logsDir, 'verbose-claude.2.log'), 'y'.repeat(80))

    // Chromium/HTTP caches vs protected browser state (Cookies, Local Storage)
    const cache1 = writeSized(
      path.join(userDataPath, 'Cache', 'Cache_Data', 'f_001'),
      'a'.repeat(300),
    )
    const cache2 = writeSized(path.join(userDataPath, 'GPUCache', 'data_0'), 'b'.repeat(200))
    const cache3 = writeSized(
      path.join(userDataPath, 'Partitions', 'kettu-browser', 'Code Cache', 'js', 'entry'),
      'c'.repeat(150),
    )
    const cache4 = writeSized(path.join(userDataPath, RELEASE_NOTES_CACHE_FILE), '{"releases":[]}')
    writeSized(path.join(userDataPath, 'Partitions', 'kettu-browser', 'Cookies'), 'keep-cookies')
    writeSized(
      path.join(userDataPath, 'Local Storage', 'leveldb', '00001.log'),
      'keep-local-storage',
    )
    writeSized(path.join(userDataPath, 'settings.json'), '{"version":1}')

    // Stale vs newer update packages
    const pendingInfo = writeSized(
      path.join(updaterCache, 'pending', 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.1.50-arm64-mac.zip' }),
    )
    const pendingZip = writeSized(
      path.join(updaterCache, 'pending', 'Kettu-0.1.50-arm64-mac.zip'),
      'z'.repeat(500),
    )
    // Differential baseline files must remain untouched
    writeSized(path.join(updaterCache, 'update.zip'), 'keep-diff-zip')
    writeSized(path.join(updaterCache, 'current.blockmap'), 'keep-blockmap')
    const staleDmg = writeSized(path.join(dmgFolder, 'Kettu-0.1.50-arm64.dmg'), 'd'.repeat(400))
    const stalePart = writeSized(
      path.join(dmgFolder, 'Kettu-0.1.60-arm64.dmg.part'),
      'p'.repeat(90),
    )
    // Newer completed DMG must NOT be counted as stale
    writeSized(path.join(dmgFolder, 'Kettu-0.2.0-arm64.dmg'), 'keep-newer-dmg')

    // Search index (active + obsolete) and protected threads.db
    const searchActive = writeSized(path.join(userDataPath, 'state', INDEX_FILE), 's'.repeat(600))
    const searchOld = writeSized(path.join(userDataPath, 'state', 'search-2.db'), 'o'.repeat(450))
    // Future format index must not be touched
    writeSized(path.join(userDataPath, 'state', 'search-99.db'), 'future-format')
    const threadsMain = writeSized(path.join(userDataPath, 'state', 'threads.db'), 't'.repeat(1000))
    const threadsWal = writeSized(
      path.join(userDataPath, 'state', 'threads.db-wal'),
      'w'.repeat(250),
    )

    const service = createStorageCleanupService({
      userDataPath,
      logsDir: () => logsDir,
      platform: 'darwin',
      currentVersion: '0.1.58',
      updaterCacheDir: updaterCache,
      dmgFolder,
      now: () => 1_700_000_000_000,
    })

    const scan = await service.scan()
    const byId = new Map(scan.categories.map((item) => [item.id, item]))

    expect(byId.get('rotatedLogs')).toMatchObject({
      bytes: log1 + log2,
      fileCount: 2,
      protected: false,
      cleanable: true,
    })
    expect(byId.get('caches')).toMatchObject({
      bytes: cache1 + cache2 + cache3 + cache4,
      fileCount: 4,
      protected: false,
      cleanable: true,
    })
    expect(byId.get('staleUpdates')).toMatchObject({
      bytes: pendingInfo + pendingZip + staleDmg + stalePart,
      fileCount: 4,
      protected: false,
      cleanable: true,
    })
    expect(byId.get('searchIndex')).toMatchObject({
      bytes: searchActive + searchOld,
      fileCount: 2,
      obsoleteFileCount: 1,
      protected: false,
      cleanable: true,
      rebuilds: true,
    })
    expect(byId.get('threads')).toMatchObject({
      bytes: threadsMain + threadsWal,
      fileCount: 2,
      protected: true,
      cleanable: false,
    })
    expect(scan.protectedBytes).toBe(threadsMain + threadsWal)
    expect(scan.cleanableBytes).toBe(
      log1 +
        log2 +
        cache1 +
        cache2 +
        cache3 +
        cache4 +
        pendingInfo +
        pendingZip +
        staleDmg +
        stalePart +
        searchActive +
        searchOld,
    )
    expect(scan.totalBytes).toBe(scan.cleanableBytes + scan.protectedBytes)
  })

  it('cleans rotated logs, caches, stale updates, and rebuilds search.db online while keeping threads.db byte-identical', async () => {
    const root = makeTempDir()
    const userDataPath = path.join(root, 'userData')
    const logsDir = path.join(root, 'logs')
    const updaterCache = path.join(root, 'kettu-updater')
    const dmgFolder = path.join(userDataPath, 'updates')
    const threadsFile = path.join(userDataPath, 'state', 'threads.db')

    mkdirSync(path.dirname(threadsFile), { recursive: true })

    // Create a real ThreadStore with conversation history and large tool call output.
    const store = new ThreadStore({
      file: threadsFile,
      createWorker: (data) => inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 }),
      log: () => {},
    })
    stores.push(store)
    await store.ready

    const entries: { pos: number; entry: ThreadEntry }[] = [
      {
        pos: 0,
        entry: {
          kind: 'user',
          id: 'u-1',
          content: [{ type: 'text', text: 'needle-unique-storage-phrase' }],
        },
      },
      {
        pos: 1,
        entry: {
          kind: 'tool',
          id: 't-1',
          title: 'bash',
          toolKind: 'execute',
          status: 'completed',
          locations: [],
          content: [{ type: 'markdown', markdown: `tool-output-${'Z'.repeat(8_000)}` }],
          permission: null,
          permissionResult: null,
        },
      },
      {
        pos: 2,
        entry: {
          kind: 'agent',
          id: 'a-1',
          markdown: 'assistant-preserved-reply',
          attachments: [],
          streaming: false,
        },
      },
    ]
    await store.write('session-keep', {
      head: { agentId: 'fake-agent', acpSessionId: 'acp-keep' },
      entries,
    })
    await store.flush()

    // Add obsolete search-2.db beside the active search-3.db
    const obsoleteSearchPath = path.join(userDataPath, 'state', 'search-2.db')
    const obsoleteBytes = writeSized(obsoleteSearchPath, 'O'.repeat(64 * 1024))

    // Add rotated logs, caches, and stale updates
    writeSized(path.join(logsDir, 'main.log'), 'active-log')
    const rotatedPath = path.join(logsDir, 'main.1.log')
    writeSized(rotatedPath, 'R'.repeat(4096))
    const cacheFile = path.join(userDataPath, 'Cache', 'Cache_Data', 'blob')
    writeSized(cacheFile, 'C'.repeat(4096))
    const cookiesFile = path.join(userDataPath, 'Partitions', 'kettu-browser', 'Cookies')
    writeSized(cookiesFile, 'cookies-must-survive')
    const staleWinInstaller = path.join(updaterCache, 'installer.exe')
    writeSized(staleWinInstaller, 'I'.repeat(4096))
    const staleDmg = path.join(dmgFolder, 'Kettu-0.1.50-arm64.dmg')
    writeSized(staleDmg, 'D'.repeat(4096))
    const newerDmg = path.join(dmgFolder, 'Kettu-0.2.0-arm64.dmg')
    writeSized(newerDmg, 'N'.repeat(2048))

    // Snapshot threads.db bytes & hash before cleanup (close nothing -- runs live online)
    const threadsHashBefore = sha256File(threadsFile)
    const threadsSizeBefore = readFileSync(threadsFile).byteLength
    const runtimeClearSpy = vi.fn(async () => {})

    const service = createStorageCleanupService({
      userDataPath,
      logsDir: () => logsDir,
      platform: 'win32',
      currentVersion: '0.1.58',
      updaterCacheDir: updaterCache,
      dmgFolder,
      clearRuntimeCaches: runtimeClearSpy,
      rebuildSearchIndex: () => store.rebuildSearchIndex(),
    })

    const result = await service.clean(['rotatedLogs', 'caches', 'staleUpdates', 'searchIndex'])

    expect(runtimeClearSpy).toHaveBeenCalledTimes(1)
    expect(result.items.every((item) => item.ok)).toBe(true)
    expect(result.freedBytes).toBeGreaterThanOrEqual(obsoleteBytes + 4096 * 4)

    // Cleanable artifacts were removed
    expect(existsSync(rotatedPath)).toBe(false)
    expect(existsSync(cacheFile)).toBe(false)
    expect(existsSync(staleWinInstaller)).toBe(false)
    expect(existsSync(staleDmg)).toBe(false)
    expect(existsSync(obsoleteSearchPath)).toBe(false)

    // Active logs, cookies, and newer update installers remain intact
    expect(readFileSync(path.join(logsDir, 'main.log'), 'utf8')).toBe('active-log')
    expect(readFileSync(cookiesFile, 'utf8')).toBe('cookies-must-survive')
    expect(readFileSync(newerDmg, 'utf8')).toBe('N'.repeat(2048))

    // Active search-3.db was rebuilt online and still answers full-text search queries
    expect(existsSync(path.join(userDataPath, 'state', INDEX_FILE))).toBe(true)
    const searchAnswer = await store.search(['needle-unique-storage-phrase'])
    expect(searchAnswer.candidates.map((c) => c.sessionId)).toEqual(['session-keep'])

    // RED LINE: threads.db is 100% byte-for-byte unchanged and every entry/tool call is intact
    expect(readFileSync(threadsFile).byteLength).toBe(threadsSizeBefore)
    expect(sha256File(threadsFile)).toBe(threadsHashBefore)
    const loaded = await store.load('session-keep')
    expect(loaded?.entries).toHaveLength(3)
    expect(loaded?.entries[1]?.entry).toMatchObject({
      kind: 'tool',
      id: 't-1',
      content: [{ type: 'markdown', markdown: `tool-output-${'Z'.repeat(8_000)}` }],
    })
  })

  it('rejects protected threads category and invalid category lists', async () => {
    const root = makeTempDir()
    const userDataPath = path.join(root, 'userData')
    const threadsFile = path.join(userDataPath, 'state', 'threads.db')
    writeSized(threadsFile, 'protected-db-bytes')
    const hashBefore = sha256File(threadsFile)

    const service = createStorageCleanupService({
      userDataPath,
      logsDir: () => null,
      platform: 'darwin',
      currentVersion: '0.1.58',
      updaterCacheDir: null,
      dmgFolder: null,
    })

    await expect(service.clean([] as never)).rejects.toThrow(/Invalid storage cleanup categories/)
    await expect(service.clean(['threads'] as never)).rejects.toThrow(
      /Invalid storage cleanup categories/,
    )
    await expect(service.clean(['rotatedLogs', 'threads'] as never)).rejects.toThrow(
      /Invalid storage cleanup categories/,
    )
    expect(sha256File(threadsFile)).toBe(hashBefore)
  })

  it('never follows symlinks or deletes out-of-tree files across logs, caches, updates, or search state', async () => {
    const root = makeTempDir()
    const outsideDir = path.join(root, 'outside-secret')
    const outsideFile = path.join(outsideDir, 'secret.txt')
    const outsideNested = path.join(outsideDir, 'nested', 'vault.txt')
    writeSized(outsideFile, 'do-not-delete-secret')
    writeSized(outsideNested, 'do-not-delete-nested')

    const userDataPath = path.join(root, 'userData')
    const logsDir = path.join(root, 'logs')
    const updaterCache = path.join(root, 'kettu-updater')
    const dmgFolder = path.join(userDataPath, 'updates')
    const stateDir = path.join(userDataPath, 'state')

    mkdirSync(path.join(userDataPath, 'Cache'), { recursive: true })
    mkdirSync(path.join(userDataPath, 'Partitions', 'kettu-browser'), { recursive: true })
    mkdirSync(logsDir, { recursive: true })
    mkdirSync(path.join(updaterCache, 'pending'), { recursive: true })
    mkdirSync(dmgFolder, { recursive: true })
    mkdirSync(stateDir, { recursive: true })

    // Place symlinks pointing outside in every cleanable category
    symlinkSync(outsideFile, path.join(logsDir, 'escape.1.log'))
    symlinkSync(outsideDir, path.join(userDataPath, 'Cache', 'escape-dir'))
    symlinkSync(outsideDir, path.join(userDataPath, 'GPUCache'))
    symlinkSync(outsideDir, path.join(userDataPath, 'Partitions', 'kettu-browser', 'Code Cache'))
    symlinkSync(outsideFile, path.join(dmgFolder, 'Kettu-0.0.1-arm64.dmg'))
    symlinkSync(outsideDir, path.join(updaterCache, 'pending', 'escape-pending'))
    writeSized(
      path.join(updaterCache, 'pending', 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.0.1-arm64-mac.zip' }),
    )
    symlinkSync(outsideFile, path.join(stateDir, 'search-2.db'))

    // Also include one legitimate in-tree cleanable file to verify normal cleanup still works
    const legitLog = path.join(logsDir, 'legit.1.log')
    const legitSize = writeSized(legitLog, 'safe-to-remove')

    const service = createStorageCleanupService({
      userDataPath,
      logsDir: () => logsDir,
      platform: 'darwin',
      currentVersion: '0.1.58',
      updaterCacheDir: updaterCache,
      dmgFolder,
      allowOfflineSearchDelete: true,
    })

    const scan = await service.scan()
    const byId = new Map(scan.categories.map((item) => [item.id, item]))
    // Only the legitimate rotated log was counted; symlink targets were completely ignored.
    expect(byId.get('rotatedLogs')?.bytes).toBe(legitSize)
    expect(byId.get('caches')?.bytes).toBe(0)
    expect(byId.get('searchIndex')?.bytes).toBe(0)

    await service.clean(['rotatedLogs', 'caches', 'staleUpdates', 'searchIndex'])

    expect(existsSync(legitLog)).toBe(false)
    // Every out-of-tree target and file remains 100% untouched.
    expect(readFileSync(outsideFile, 'utf8')).toBe('do-not-delete-secret')
    expect(readFileSync(outsideNested, 'utf8')).toBe('do-not-delete-nested')
  })

  it('preserves pending newer updates and active downloads, and cleans only aged daemon staging dirs', async () => {
    const root = makeTempDir()
    const userDataPath = path.join(root, 'userData')
    const updaterCache = path.join(root, 'kettu-updater')
    const daemonTmp = path.join(root, 'tmp')
    const daemonVersions = path.join(root, 'versions')
    const fakeNow = 1_700_000_000_000

    mkdirSync(userDataPath, { recursive: true })

    // Pending update for a NEWER version (0.2.0 > 0.1.58) must be preserved
    const newerPendingFile = path.join(updaterCache, 'pending', 'Kettu-0.2.0-arm64-mac.zip')
    writeSized(
      path.join(updaterCache, 'pending', 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.2.0-arm64-mac.zip' }),
    )
    writeSized(newerPendingFile, 'ready-to-install')

    // Daemon staging dirs: one old (2h ago -> stale), one fresh (5m ago -> preserved)
    const oldStage = path.join(daemonTmp, 'kettu-daemon-stage-old')
    const freshStage = path.join(daemonTmp, 'kettu-daemon-stage-fresh')
    const oldInstall = path.join(daemonVersions, '.install.old')
    writeSized(path.join(oldStage, 'bundle.tgz'), 'old-stage-bytes')
    writeSized(path.join(freshStage, 'bundle.tgz'), 'fresh-stage-bytes')
    writeSized(path.join(oldInstall, 'daemon.js'), 'old-install-bytes')
    const twoHoursAgo = new Date(fakeNow - 2 * 60 * 60 * 1000)
    const fiveMinAgo = new Date(fakeNow - 5 * 60 * 1000)
    utimesSync(oldStage, twoHoursAgo, twoHoursAgo)
    utimesSync(oldInstall, twoHoursAgo, twoHoursAgo)
    utimesSync(freshStage, fiveMinAgo, fiveMinAgo)

    let busy = true
    const service = createStorageCleanupService({
      userDataPath,
      logsDir: () => null,
      platform: 'linux',
      currentVersion: '0.1.58',
      updaterCacheDir: updaterCache,
      daemonTmpDir: daemonTmp,
      daemonVersionsDir: daemonVersions,
      isUpdateBusy: () => busy,
      now: () => fakeNow,
    })

    // While update is busy, nothing in staleUpdates is counted or removed
    const busyScan = await service.scan()
    expect(busyScan.categories.find((c) => c.id === 'staleUpdates')?.bytes).toBe(0)

    // Once update is idle, aged daemon staging dirs are cleaned, while newer pending and fresh stage stay
    busy = false
    const idleScan = await service.scan()
    expect(idleScan.categories.find((c) => c.id === 'staleUpdates')?.fileCount).toBe(2)

    await service.clean(['staleUpdates'])
    expect(existsSync(oldStage)).toBe(false)
    expect(existsSync(oldInstall)).toBe(false)
    expect(existsSync(freshStage)).toBe(true)
    expect(readFileSync(newerPendingFile, 'utf8')).toBe('ready-to-install')
  })

  it('prunes expired archived bot_work via retention hook while keeping threads category protected and rejecting invalid retentionDays', async () => {
    const root = makeTempDir()
    const userDataPath = path.join(root, 'userData')
    const threadsFile = path.join(userDataPath, 'state', 'threads.db')
    const beforeSize = writeSized(threadsFile, 'T'.repeat(8192))

    const pruneSpy = vi.fn(async (opts?: { retentionDays?: number }) => {
      // Simulate SQLite incremental vacuum shrinking threads.db on disk.
      writeSized(threadsFile, 'T'.repeat(2048))
      return {
        retentionDays: opts?.retentionDays ?? 14,
        prunedSessionIds: ['bw-1', 'bw-2'],
        prunedThreadCount: 3,
        reclaimedPages: 12,
      }
    })

    const service = createStorageCleanupService({
      userDataPath,
      logsDir: () => null,
      platform: 'darwin',
      currentVersion: '0.1.85',
      updaterCacheDir: null,
      dmgFolder: null,
      pruneArchivedBotWork: pruneSpy,
      now: () => 1_750_000_000_000,
    })

    // threads category stays strictly protected and non-cleanable in scan() and clean().
    const initialScan = await service.scan()
    expect(initialScan.categories.find((c) => c.id === 'threads')).toMatchObject({
      bytes: beforeSize,
      protected: true,
      cleanable: false,
    })
    await expect(service.clean(['threads'] as never)).rejects.toThrow(
      /Invalid storage cleanup categories/,
    )

    // Invalid retentionDays overrides fail closed without invoking the host hook.
    await expect(service.pruneArchivedBotWork!({ retentionDays: 0 })).rejects.toThrow(
      /retentionDays/,
    )
    await expect(service.pruneArchivedBotWork!({ retentionDays: 400 })).rejects.toThrow(
      /retentionDays/,
    )
    expect(pruneSpy).not.toHaveBeenCalled()

    const result = await service.pruneArchivedBotWork!({ retentionDays: 30 })
    expect(pruneSpy).toHaveBeenCalledWith({ retentionDays: 30 })
    expect(result).toMatchObject({
      prunedAt: 1_750_000_000_000,
      retentionDays: 30,
      prunedSessionIds: ['bw-1', 'bw-2'],
      prunedThreadCount: 3,
      reclaimedPages: 12,
      beforeThreadsBytes: beforeSize,
      afterThreadsBytes: 2048,
      freedBytes: beforeSize - 2048,
    })
    expect(result.scan.protectedBytes).toBe(2048)
  })
})
