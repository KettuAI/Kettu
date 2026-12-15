import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPendingUpdateVersion } from './update-cache'
import {
  ACTIVE_INSTALL_GUARD_WINDOW_MS,
  clearUpdateHandoff,
  evaluatePriorVersionRelaunchGuard,
  isSafeWindowsExecutableName,
  parseTasklistCsvHasImage,
  parseUpdateHandoff,
  readUpdateHandoff,
  shouldSuppressStaleRunningMarker,
  UPDATE_HANDOFF_TTL_MS,
  writeUpdateHandoff,
  writeUpdateHandoffSync,
  type UpdateHandoffMarker,
} from './update-handoff'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-update-handoff-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('shouldSuppressStaleRunningMarker', () => {
  const now = 1_800_000_000_000

  const baseHandoff: UpdateHandoffMarker = {
    fromVersion: '0.1.75',
    toVersion: '0.1.76',
    startedAt: now - 35_000,
    installerPid: 4321,
    installerName: 'Kettu-0.1.76-x64-setup.exe',
    relaunchAfterInstall: false,
  }

  it('suppresses a prior-version running marker when launched with --updated', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '1234\n0.1.75',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe', '--updated'],
        now,
      }),
    ).toEqual({ suppress: true, reason: 'updated-arg' })
  })

  it('suppresses a prior-version marker without --updated when a matching handoff marker is active', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '9876\n0.1.75',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe'],
        handoff: baseHandoff,
        now,
      }),
    ).toEqual({ suppress: true, reason: 'handoff-marker' })
  })

  it('suppresses a prior-version marker without --updated or handoff when pending update cache matches currentVersion', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '9876\n0.1.75',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe'],
        handoff: null,
        pendingCacheVersion: '0.1.76',
        now,
      }),
    ).toEqual({ suppress: true, reason: 'pending-update-cache' })
  })

  it('suppresses a truncated/legacy marker when pending update cache matches the exact newly launched version', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe'],
        pendingCacheVersion: '0.1.76',
        now,
      }),
    ).toEqual({ suppress: true, reason: 'pending-update-cache' })
  })

  it('never suppresses a same-version crash even if --updated, handoff, or pending cache exist', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '4321\n0.1.76',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe', '--updated'],
        handoff: baseHandoff,
        pendingCacheVersion: '0.1.76',
        now,
      }),
    ).toEqual({ suppress: false, reason: null })
  })

  it('never suppresses when handoff is expired and no --updated or matching pending cache exists', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '4321\n0.1.75',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe'],
        handoff: { ...baseHandoff, startedAt: now - UPDATE_HANDOFF_TTL_MS - 1_000 },
        pendingCacheVersion: null,
        now,
      }),
    ).toEqual({ suppress: false, reason: null })
  })

  it('never suppresses when pending cache is an older version already equal to the crashed version', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '4321\n0.1.75',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe'],
        pendingCacheVersion: '0.1.75',
        now,
      }),
    ).toEqual({ suppress: false, reason: null })
  })

  it('reports a real crash when there is no --updated flag, handoff marker, or pending update cache', () => {
    expect(
      shouldSuppressStaleRunningMarker({
        markerContent: '4321\n0.1.75',
        currentVersion: '0.1.76',
        argv: ['Kettu.exe'],
        now,
      }),
    ).toEqual({ suppress: false, reason: null })
  })
})

describe('evaluatePriorVersionRelaunchGuard', () => {
  const now = 1_800_000_000_000

  const directHandoff: UpdateHandoffMarker = {
    fromVersion: '0.1.75',
    toVersion: '0.1.76',
    startedAt: now - 5_000,
    installerPid: 5512,
    installerName: 'Kettu-0.1.76-x64-setup.exe',
    relaunchAfterInstall: true,
  }

  it('defers prior-version relaunch on Windows when the direct NSIS installer PID is alive', async () => {
    const decision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.75',
      handoff: directHandoff,
      now,
      isPidAlive: (pid) => pid === 5512,
    })
    expect(decision).toEqual({
      action: 'defer-exit',
      toVersion: '0.1.76',
      reason: 'installer-pid-alive',
    })
  })

  it('clears stale handoff and allows startup when the direct NSIS installer PID already exited', async () => {
    const decision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.75',
      handoff: directHandoff,
      now,
      isPidAlive: () => false,
    })
    expect(decision).toEqual({ action: 'continue', clearHandoff: true })
  })

  it('defers prior-version relaunch when installerPid is null and tasklist confirms installer is running', async () => {
    const isImageRunning = vi.fn(async () => true)
    const decision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.75',
      handoff: { ...directHandoff, installerPid: null, relaunchAfterInstall: false },
      now,
      isImageRunning,
    })
    expect(isImageRunning).toHaveBeenCalledWith('Kettu-0.1.76-x64-setup.exe')
    expect(decision).toEqual({
      action: 'defer-exit',
      toVersion: '0.1.76',
      reason: 'installer-image-running',
    })
  })

  it('clears handoff and allows startup when tasklist confirms installer is no longer running', async () => {
    const decision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.75',
      handoff: { ...directHandoff, installerPid: null, relaunchAfterInstall: false },
      now,
      isImageRunning: async () => false,
    })
    expect(decision).toEqual({ action: 'continue', clearHandoff: true })
  })

  it('allows startup without clearing handoff when tasklist probe is unavailable so upgraded launch still suppresses stale markers', async () => {
    const decision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.75',
      handoff: { ...directHandoff, installerPid: null },
      now,
      isImageRunning: async () => null,
    })
    expect(decision).toEqual({ action: 'continue', clearHandoff: false })
  })

  it('leaves handoff intact for markRunning() when currentVersion has already reached toVersion', async () => {
    const decision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.76',
      handoff: directHandoff,
      now,
      isPidAlive: () => true,
    })
    expect(decision).toEqual({ action: 'continue', clearHandoff: false })
  })

  it('stops deferring once past the active install guard window and clears once TTL expires', async () => {
    const midDecision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.75',
      handoff: { ...directHandoff, startedAt: now - ACTIVE_INSTALL_GUARD_WINDOW_MS - 1_000 },
      now,
      isPidAlive: () => true,
    })
    expect(midDecision).toEqual({ action: 'continue', clearHandoff: false })

    const expiredDecision = await evaluatePriorVersionRelaunchGuard({
      platform: 'win32',
      currentVersion: '0.1.75',
      handoff: { ...directHandoff, startedAt: now - UPDATE_HANDOFF_TTL_MS - 1_000 },
      now,
      isPidAlive: () => true,
    })
    expect(expiredDecision).toEqual({ action: 'continue', clearHandoff: true })
  })

  it('is a no-op on non-Windows platforms', async () => {
    const decision = await evaluatePriorVersionRelaunchGuard({
      platform: 'darwin',
      currentVersion: '0.1.75',
      handoff: directHandoff,
      now,
      isPidAlive: () => true,
    })
    expect(decision).toEqual({ action: 'continue', clearHandoff: false })
  })
})

describe('Windows executable validation, tasklist parsing, and persistence', () => {
  it('validates safe Windows installer executable names', () => {
    expect(isSafeWindowsExecutableName('Kettu-0.1.76-x64-setup.exe')).toBe(true)
    expect(isSafeWindowsExecutableName('Kettu-0.1.76-beta.1-arm64-setup.exe')).toBe(true)
    expect(isSafeWindowsExecutableName('..\\Kettu.exe')).toBe(false)
    expect(isSafeWindowsExecutableName('Kettu.exe & calc.exe')).toBe(false)
    expect(isSafeWindowsExecutableName('Kettu.bat')).toBe(false)
  })

  it('matches installer image names case-insensitively in tasklist CSV output', () => {
    const stdout = [
      '"Kettu-0.1.76-x64-setup.exe","8124","Console","1","45,120 K"',
      '"explorer.exe","1024","Console","1","80,000 K"',
    ].join('\r\n')
    expect(parseTasklistCsvHasImage(stdout, 'kettu-0.1.76-x64-setup.exe')).toBe(true)
    expect(parseTasklistCsvHasImage(stdout, 'Kettu-0.1.77-x64-setup.exe')).toBe(false)
    expect(
      parseTasklistCsvHasImage(
        'INFO: No tasks are running which match the specified criteria.\r\n',
        'Kettu-0.1.76-x64-setup.exe',
      ),
    ).toBe(false)
  })

  it('round-trips update-handoff.json asynchronously and synchronously and reads pending update cache', async () => {
    const dir = await makeTempDir()
    const marker: UpdateHandoffMarker = {
      fromVersion: '0.1.75',
      toVersion: '0.1.76',
      startedAt: 1_800_000_000_000,
      installerPid: 2222,
      installerName: 'Kettu-0.1.76-x64-setup.exe',
      relaunchAfterInstall: true,
    }

    await writeUpdateHandoff(dir, marker)
    expect(await readUpdateHandoff(dir)).toEqual(marker)

    await clearUpdateHandoff(dir)
    expect(await readUpdateHandoff(dir)).toBeNull()

    writeUpdateHandoffSync(dir, { ...marker, installerPid: null, relaunchAfterInstall: false })
    expect(await readUpdateHandoff(dir)).toEqual({
      ...marker,
      installerPid: null,
      relaunchAfterInstall: false,
    })

    expect(parseUpdateHandoff('not json')).toBeNull()
    expect(parseUpdateHandoff(JSON.stringify({ fromVersion: '0.1.75' }))).toBeNull()

    const cacheDir = join(dir, 'kettu-updater')
    await mkdir(join(cacheDir, 'pending'), { recursive: true })
    await writeFile(
      join(cacheDir, 'pending', 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.1.76-x64-setup.exe' }),
      'utf8',
    )
    expect(await readPendingUpdateVersion(cacheDir)).toBe('0.1.76')

    await writeFile(
      join(cacheDir, 'pending', 'update-info.json'),
      JSON.stringify({ fileName: 'Kettu-0.1.76-beta.2-x64-setup.exe' }),
      'utf8',
    )
    expect(await readPendingUpdateVersion(cacheDir)).toBe('0.1.76-beta.2')

    expect(await readPendingUpdateVersion(join(dir, 'missing'))).toBeNull()
  })
})
