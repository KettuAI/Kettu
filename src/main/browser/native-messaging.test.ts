import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type NativeHostEnv,
  nativeMessagingTargets,
  REGISTER_AGAIN_MS,
  registerNativeMessagingHosts,
  stableNativeHostBinaryPath,
  stableNativeHostDir,
  syncNativeHostBinary,
} from './native-messaging'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

function errno(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

async function createWinFixture(): Promise<{
  root: string
  env: NativeHostEnv
  destDir: string
  destPath: string
  srcV1: string
  srcV2: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'kettu-nm-win-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const localAppData = join(root, 'LocalAppData')
  const env: NativeHostEnv = {
    platform: 'win32',
    home: root,
    localAppData,
    xdgDataHome: null,
    xdgConfigHome: null,
  }
  const destDir = stableNativeHostDir(env)
  const destPath = stableNativeHostBinaryPath(env)
  await mkdir(destDir, { recursive: true })
  const srcV1 = join(root, 'src-v1.exe')
  const srcV2 = join(root, 'src-v2.exe')
  await writeFile(srcV1, 'kettu-browser-host-v1', 'utf8')
  await writeFile(srcV2, 'kettu-browser-host-v2', 'utf8')
  return { root, env, destDir, destPath, srcV1, srcV2 }
}

const noSleep = async (): Promise<void> => {}

describe('syncNativeHostBinary and registerNativeMessagingHosts (#7550)', () => {
  it('moves aside a running Windows binary on EPERM, finishes registration, and cleans stale artifacts', async () => {
    const { env, destDir, destPath, srcV1, srcV2 } = await createWinFixture()
    await copyFile(srcV1, destPath)
    // Pre-existing leaked .tmp-* from older builds, legacy .old backup, and an unrelated file.
    await writeFile(`${destPath}.tmp-111-1700000000000`, 'stale-tmp', 'utf8')
    await writeFile(`${destPath}.old`, 'legacy-old', 'utf8')
    const descriptorPath = join(destDir, 'browser-host.txt')
    await writeFile(descriptorPath, 'kettu-browser-host 1\n', 'utf8')

    // Track the path currently mapped by the simulated running browser process.
    let lockedPath: string | null = destPath
    const regCalls: Array<{ file: string; args: readonly string[] }> = []

    const res = await registerNativeMessagingHosts({
      sourceBinaryPath: srcV2,
      env,
      deps: {
        sleep: noSleep,
        rename: async (from, to) => {
          if (lockedPath && to === lockedPath) {
            throw errno('EPERM', `operation not permitted, rename '${from}' -> '${to}'`)
          }
          await rename(from, to)
          if (lockedPath && from === lockedPath) {
            lockedPath = to
          }
        },
        rm: async (target, options) => {
          if (lockedPath && target === lockedPath) {
            throw errno('EPERM', `operation not permitted, unlink '${target}'`)
          }
          await rm(target, options)
        },
        execFile: async (file, args) => {
          regCalls.push({ file, args })
        },
      },
    })

    expect(res.error).toBeNull()
    expect(res.hostPath).toBe(destPath)
    expect(res.registeredBrowsers).toEqual(['Google Chrome', 'Microsoft Edge'])
    expect(regCalls).toHaveLength(2)
    expect(regCalls[0]?.file).toBe('reg')
    expect(regCalls[0]?.args).toContain(nativeMessagingTargets(env)[0]!.manifestPath)

    // New binary and manifest are in place, unrelated files stay untouched, and no .tmp-* leaks.
    expect(await readFile(destPath, 'utf8')).toBe('kettu-browser-host-v2')
    expect(await readFile(descriptorPath, 'utf8')).toBe('kettu-browser-host 1\n')
    const manifestPath = nativeMessagingTargets(env)[0]!.manifestPath
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { path: string }
    expect(manifest.path).toBe(destPath)

    const entriesAfterUpgrade = await readdir(destDir)
    expect(entriesAfterUpgrade.some((name) => name.includes('.tmp-'))).toBe(false)
    expect(entriesAfterUpgrade).not.toContain('kettu-browser-host.exe.old')
    const backups = entriesAfterUpgrade.filter((name) =>
      name.startsWith('kettu-browser-host.exe.old-'),
    )
    expect(backups).toHaveLength(1)
    expect(await readFile(join(destDir, backups[0]!), 'utf8')).toBe('kettu-browser-host-v1')

    // After the browser exits, the next sync cleans the remaining .old-* even when hashes match.
    lockedPath = null
    const nextPath = await syncNativeHostBinary(srcV2, env, { sleep: noSleep })
    expect(nextPath).toBe(destPath)
    const entriesAfterRestart = await readdir(destDir)
    expect(entriesAfterRestart.some((name) => name.includes('.old'))).toBe(false)
    expect(entriesAfterRestart.some((name) => name.includes('.tmp-'))).toBe(false)
  })

  it('uses unique backup names on Windows EBUSY when an older .old-* binary is still locked', async () => {
    const { env, destDir, destPath, srcV1, srcV2 } = await createWinFixture()
    await copyFile(srcV1, destPath)
    const previousLockedBackup = `${destPath}.old-99-1700000000000-deadbeef`
    await writeFile(previousLockedBackup, 'kettu-browser-host-v0', 'utf8')

    let lockedCurrent: string | null = destPath
    const hostPath = await syncNativeHostBinary(srcV2, env, {
      sleep: noSleep,
      rename: async (from, to) => {
        if (lockedCurrent && to === lockedCurrent) {
          throw errno('EBUSY', `resource busy or locked, rename '${from}' -> '${to}'`)
        }
        if (to === previousLockedBackup) {
          throw errno('EBUSY', 'previous backup still locked')
        }
        await rename(from, to)
        if (lockedCurrent && from === lockedCurrent) {
          lockedCurrent = to
        }
      },
      rm: async (target, options) => {
        if (target === previousLockedBackup || (lockedCurrent && target === lockedCurrent)) {
          throw errno('EBUSY', `resource busy or locked, unlink '${target}'`)
        }
        await rm(target, options)
      },
    })

    expect(hostPath).toBe(destPath)
    expect(await readFile(destPath, 'utf8')).toBe('kettu-browser-host-v2')
    const entries = await readdir(destDir)
    expect(entries.some((name) => name.includes('.tmp-'))).toBe(false)
    expect(entries.filter((name) => name.startsWith('kettu-browser-host.exe.old-'))).toHaveLength(2)
  })

  it.each(['EPERM', 'EBUSY'] as const)(
    'degrades gracefully on Windows %s when even rename-aside is blocked, cleaning .tmp-* and continuing registration',
    async (lockCode) => {
      const { env, destDir, destPath, srcV1, srcV2 } = await createWinFixture()
      await copyFile(srcV1, destPath)

      const regCalls: Array<readonly string[]> = []
      const res = await registerNativeMessagingHosts({
        sourceBinaryPath: srcV2,
        env,
        deps: {
          sleep: noSleep,
          rename: async () => {
            throw errno(lockCode, 'exclusive lock')
          },
          execFile: async (_file, args) => {
            regCalls.push(args)
          },
        },
      })

      expect(res.error).toBeNull()
      expect(res.hostPath).toBe(destPath)
      expect(res.registeredBrowsers).toEqual(['Google Chrome', 'Microsoft Edge'])
      expect(regCalls).toHaveLength(2)
      // Intact prior binary remains installed and staged .tmp-* is cleaned up.
      expect(await readFile(destPath, 'utf8')).toBe('kettu-browser-host-v1')
      const manifest = JSON.parse(
        await readFile(nativeMessagingTargets(env)[0]!.manifestPath, 'utf8'),
      ) as { path: string }
      expect(manifest.path).toBe(destPath)
      const entries = await readdir(destDir)
      expect(entries.some((name) => name.includes('.tmp-'))).toBe(false)
      expect(entries.some((name) => name.includes('.old'))).toBe(false)
    },
  )

  it('restores the previous Windows binary and degrades cleanly if moving staged tmp into place fails with EBUSY', async () => {
    const { env, destDir, destPath, srcV1, srcV2 } = await createWinFixture()
    await copyFile(srcV1, destPath)

    const hostPath = await syncNativeHostBinary(srcV2, env, {
      sleep: noSleep,
      rename: async (from, to) => {
        if (from.includes('.tmp-') && to === destPath) {
          throw errno('EBUSY', 'staged binary locked by scanner')
        }
        await rename(from, to)
      },
    })

    expect(hostPath).toBe(destPath)
    expect(await readFile(destPath, 'utf8')).toBe('kettu-browser-host-v1')
    const entries = await readdir(destDir)
    expect(entries.some((name) => name.includes('.tmp-'))).toBe(false)
    expect(entries.some((name) => name.includes('.old'))).toBe(false)
  })

  it('fails registration without leaking .tmp-* when rename-aside rollback also fails', async () => {
    const { env, destDir, destPath, srcV1, srcV2 } = await createWinFixture()
    await copyFile(srcV1, destPath)

    const res = await registerNativeMessagingHosts({
      sourceBinaryPath: srcV2,
      env,
      deps: {
        sleep: noSleep,
        rename: async (from, to) => {
          if (from === destPath && to.includes('.old-')) {
            await rename(from, to)
            return
          }
          throw errno('EBUSY', 'cannot install or restore')
        },
        execFile: async () => {
          throw new Error('reg must not run when binary sync failed')
        },
      },
    })

    expect(res.hostPath).toBeNull()
    expect(res.registeredBrowsers).toEqual([])
    expect(res.error).toContain('EBUSY')
    const entries = await readdir(destDir)
    expect(entries.some((name) => name.includes('.tmp-'))).toBe(false)
  })

  it('retries transient EBUSY on fresh Windows install and rejects persistent EPERM without leaking .tmp-*', async () => {
    const fixtureA = await createWinFixture()
    let attempts = 0
    const installed = await syncNativeHostBinary(fixtureA.srcV1, fixtureA.env, {
      sleep: noSleep,
      rename: async (from, to) => {
        attempts += 1
        if (attempts <= 2) throw errno('EBUSY', 'transient antivirus scan')
        await rename(from, to)
      },
    })
    expect(installed).toBe(fixtureA.destPath)
    expect(attempts).toBe(3)
    expect(await readFile(fixtureA.destPath, 'utf8')).toBe('kettu-browser-host-v1')
    expect((await readdir(fixtureA.destDir)).some((name) => name.includes('.tmp-'))).toBe(false)

    const fixtureB = await createWinFixture()
    await expect(
      syncNativeHostBinary(fixtureB.srcV1, fixtureB.env, {
        sleep: noSleep,
        rename: async () => {
          throw errno('EPERM', 'directory access denied')
        },
      }),
    ).rejects.toMatchObject({ code: 'EPERM' })
    expect(await readdir(fixtureB.destDir)).toEqual([])
  })

  it('cleans up staged .tmp-* on POSIX rename failure and removes stale .tmp-* on next sync', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kettu-nm-posix-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const env: NativeHostEnv = {
      platform: 'darwin',
      home: root,
      localAppData: null,
      xdgDataHome: null,
      xdgConfigHome: null,
    }
    const destDir = stableNativeHostDir(env)
    const destPath = stableNativeHostBinaryPath(env)
    const src = join(root, 'kettu-browser-host-src')
    await writeFile(src, '#!/bin/sh\nexit 0\n', 'utf8')

    await expect(
      syncNativeHostBinary(src, env, {
        rename: async () => {
          throw errno('EACCES', 'rename denied')
        },
      }),
    ).rejects.toMatchObject({ code: 'EACCES' })
    expect(await readdir(destDir)).toEqual([])

    await writeFile(`${destPath}.tmp-42-1700000000000`, 'leaked', 'utf8')
    const synced = await syncNativeHostBinary(src, env)
    expect(synced).toBe(destPath)
    expect(await readdir(destDir)).toEqual(['kettu-browser-host'])
  })

  it('serializes concurrent syncNativeHostBinary calls for the same destination without deleting in-flight .tmp-*', async () => {
    const { env, destDir, destPath, srcV2 } = await createWinFixture()

    let releaseFirstCopy!: () => void
    let firstCopyEntered!: () => void
    const firstCopyReady = new Promise<void>((resolve) => {
      firstCopyEntered = resolve
    })
    const allowFirstCopy = new Promise<void>((resolve) => {
      releaseFirstCopy = resolve
    })

    let copyCount = 0
    const first = syncNativeHostBinary(srcV2, env, {
      sleep: noSleep,
      copyFile: async (src, dst) => {
        copyCount += 1
        await copyFile(src, dst)
        firstCopyEntered()
        await allowFirstCopy
      },
    })

    await firstCopyReady
    const second = syncNativeHostBinary(srcV2, env, {
      sleep: noSleep,
      copyFile: async (src, dst) => {
        copyCount += 1
        await copyFile(src, dst)
      },
    })

    releaseFirstCopy()
    const [pathA, pathB] = await Promise.all([first, second])
    expect(pathA).toBe(destPath)
    expect(pathB).toBe(destPath)
    // Second call runs after first finishes, observes matching SHA-256, and skips redundant copy.
    expect(copyCount).toBe(1)
    expect(await readFile(destPath, 'utf8')).toBe('kettu-browser-host-v2')
    expect((await readdir(destDir)).some((name) => name.includes('.tmp-'))).toBe(false)
  })

  it('leaves the registry keys of an earlier start alone, and writes them again a while later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    cleanups.push(async () => void vi.useRealTimers())
    const { env, srcV1 } = await createWinFixture()
    const [chrome, edge, brave] = nativeMessagingTargets(env)
    const refused = new Set<string>()
    let written: string[] = []
    const again = vi.fn()
    const register = async (atStart: boolean): Promise<[browsers: string[], keys: string[]]> => {
      written = []
      const { registeredBrowsers } = await registerNativeMessagingHosts({
        sourceBinaryPath: srcV1,
        env,
        again: atStart ? again : undefined,
        deps: {
          execFile: async (_file, args) => {
            if (refused.has(args[1]!)) throw new Error('refused')
            written.push(args[1]!)
          },
        },
      })
      return [registeredBrowsers, written]
    }
    const both = ['Google Chrome', 'Microsoft Edge']

    // Nothing is known at the first start, nor of a key the system refused.
    refused.add(edge!.registryKey!)
    expect(await register(true)).toEqual([['Google Chrome'], [chrome!.registryKey]])
    refused.clear()
    expect(await register(true)).toEqual([both, [edge!.registryKey]])

    vi.clearAllTimers()
    expect(await register(true)).toEqual([both, []])
    vi.advanceTimersByTime(REGISTER_AGAIN_MS - 1)
    expect(again).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(again).toHaveBeenCalledTimes(1)
    expect(await register(false)).toEqual([both, [chrome!.registryKey, edge!.registryKey]])

    // A browser that is new is registered at once.
    await mkdir(brave!.probeDir, { recursive: true })
    expect(await register(true)).toEqual([[...both, 'Brave'], [brave!.registryKey]])

    // The record says nothing once the manifest is gone, or when it cannot be read.
    await rm(chrome!.manifestPath)
    expect((await register(true))[1]).toHaveLength(3)
    await writeFile(join(stableNativeHostDir(env), 'registry-keys.json'), '{"keys":', 'utf8')
    expect((await register(true))[1]).toHaveLength(3)
  })
})
