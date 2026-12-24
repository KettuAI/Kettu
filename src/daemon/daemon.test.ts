// Unit tests for daemon start-up rollback of control socket, lock, runtime pointer, and services.

import { chmod, lstat, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Account } from '../main/account'
import { AgentFolders } from '../main/agent-folders'
import { MarketKeys } from '../main/market-keys'
import { RelayToken } from '../main/relay-token'
import { SettingsStore } from '../main/settings'
import { SharingStore } from '../main/sharing/store'
import { SshAuditLog } from '../main/ssh-audit'
import { ConfigSyncService } from '../main/sync/service'
import { callControl, NotRunning, serveControl, type ControlHandlers } from './control'
import { claimControlSocket, controlLockPath, type ClaimedControlSocket } from './control-socket'
import { collectDaemonBusyWork, createDaemonStorageCleanup, startDaemon } from './daemon'
import { Hosts } from './hosts'
import { DaemonNativePlugins } from './native-plugins'
import { resetDaemonProcessProxyForTests } from './proxy'
import { DaemonUpdater } from './remote-updater'
import { RUNTIME_RECORD_FILE, RUNTIME_SUBDIR } from './runtime'

const describeUnix = describe.skipIf(process.platform === 'win32')

const tempDirs: string[] = []
const activeClaims: ClaimedControlSocket[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  resetDaemonProcessProxyForTests()
  while (activeClaims.length > 0) {
    await activeClaims
      .pop()!
      .release()
      .catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

async function createDaemonFixture(): Promise<{
  dataPath: string
  controlSocket: string
  xdgRun: string
  runtimeRecord: string
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-d-'))
  tempDirs.push(root)
  const dataPath = path.join(root, 'data')
  const xdgRun = path.join(root, 'run')
  await mkdir(xdgRun, { mode: 0o700 })
  await chmod(xdgRun, 0o700)
  return {
    dataPath,
    controlSocket: path.join(dataPath, 'control.sock'),
    xdgRun,
    runtimeRecord: path.join(xdgRun, RUNTIME_SUBDIR, RUNTIME_RECORD_FILE),
  }
}

function emptyHandlers(): ControlHandlers {
  const stub = async (): Promise<never> => {
    throw new Error('unexpected call')
  }
  return new Proxy({} as ControlHandlers, {
    get: () => stub,
  })
}

describeUnix('startDaemon startup failure rollback', () => {
  it('releases the control socket, lock, and runtime record when Account.load fails', async () => {
    const fixture = await createDaemonFixture()
    let socketExistedBeforeFailure = false
    let lockExistedBeforeFailure = false
    let recordExistedBeforeFailure = false

    vi.spyOn(Account, 'load').mockImplementationOnce(async () => {
      socketExistedBeforeFailure = await exists(fixture.controlSocket)
      lockExistedBeforeFailure = await exists(controlLockPath(fixture.controlSocket))
      recordExistedBeforeFailure = await exists(fixture.runtimeRecord)
      throw new Error('account load failed')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('account load failed')

    expect(socketExistedBeforeFailure).toBe(true)
    expect(lockExistedBeforeFailure).toBe(true)
    if (process.platform === 'linux') {
      expect(recordExistedBeforeFailure).toBe(true)
      expect(await exists(fixture.runtimeRecord)).toBe(false)
    }

    expect(await exists(fixture.controlSocket)).toBe(false)
    expect(await exists(controlLockPath(fixture.controlSocket))).toBe(false)
    await expect(
      callControl(fixture.controlSocket, 'status', undefined, 500),
    ).rejects.toBeInstanceOf(NotRunning)

    // A restart can immediately reclaim the control socket without getting AlreadyRunning.
    const reclaimed = await claimControlSocket(fixture.controlSocket, (bindPath) =>
      serveControl(bindPath, emptyHandlers(), () => undefined),
    )
    activeClaims.push(reclaimed)
  })

  it('stops started services, flushes stores, and releases control state when startDaemonAdmin fails', async () => {
    const fixture = await createDaemonFixture()
    let statusAnsweredBeforeFailure = false
    let recordExistedBeforeFailure = false

    const accountStop = vi.spyOn(Account.prototype, 'stop')
    const relayTokenStop = vi.spyOn(RelayToken.prototype, 'stop')
    const nativePluginsDispose = vi.spyOn(DaemonNativePlugins.prototype, 'dispose')
    const hostsStop = vi.spyOn(Hosts.prototype, 'stop')
    const configSyncStop = vi.spyOn(ConfigSyncService.prototype, 'stop')
    const updaterStop = vi.spyOn(DaemonUpdater.prototype, 'stop')
    const settingsFlush = vi.spyOn(SettingsStore.prototype, 'flush')
    const marketKeysFlush = vi.spyOn(MarketKeys.prototype, 'flush')
    const sshAuditFlush = vi.spyOn(SshAuditLog.prototype, 'flush')
    const sharingStoreFlush = vi.spyOn(SharingStore.prototype, 'flush')

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      const status = await callControl(fixture.controlSocket, 'status', undefined, 1000)
      statusAnsweredBeforeFailure = status.pid === process.pid
      recordExistedBeforeFailure = await exists(fixture.runtimeRecord)
      throw new Error('admin start failed')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('admin start failed')

    expect(statusAnsweredBeforeFailure).toBe(true)
    if (process.platform === 'linux') {
      expect(recordExistedBeforeFailure).toBe(true)
      expect(await exists(fixture.runtimeRecord)).toBe(false)
    }

    expect(accountStop).toHaveBeenCalledTimes(1)
    expect(relayTokenStop).toHaveBeenCalledTimes(1)
    expect(nativePluginsDispose).toHaveBeenCalledTimes(1)
    expect(hostsStop).toHaveBeenCalledTimes(1)
    expect(configSyncStop).toHaveBeenCalledTimes(1)
    expect(updaterStop).toHaveBeenCalledTimes(1)
    expect(settingsFlush).toHaveBeenCalledTimes(1)
    expect(marketKeysFlush).toHaveBeenCalledTimes(1)
    expect(sshAuditFlush).toHaveBeenCalledTimes(1)
    expect(sharingStoreFlush).toHaveBeenCalledTimes(1)

    expect(await exists(fixture.controlSocket)).toBe(false)
    expect(await exists(controlLockPath(fixture.controlSocket))).toBe(false)
    await expect(
      callControl(fixture.controlSocket, 'status', undefined, 500),
    ).rejects.toBeInstanceOf(NotRunning)

    const reclaimed = await claimControlSocket(fixture.controlSocket, (bindPath) =>
      serveControl(bindPath, emptyHandlers(), () => undefined),
    )
    activeClaims.push(reclaimed)
  })

  it('goes on without an account when KETTU_ACCOUNT_URL is not valid, and says why', async () => {
    const fixture = await createDaemonFixture()
    const reason = 'KETTU_ACCOUNT_URL must be an http or https URL without a query'
    const call = <M extends 'status' | 'sync.status' | 'account.reload'>(method: M) =>
      callControl(fixture.controlSocket, method, undefined, 5000)
    const answers: unknown[] = []

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      const status = await call('status')
      answers.push(status.relay)
      answers.push(await call('account.reload').catch((error: unknown) => error))
      answers.push(await call('sync.status').catch((error: unknown) => error))
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun, KETTU_ACCOUNT_URL: 'https://example.com/?x=1' },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')

    const [relay, reload, state] = answers
    expect(relay).toMatchObject({ state: 'signed_out', accountProblem: reason })
    expect(reload).toMatchObject({ code: 'account_unavailable' })
    expect(state).toMatchObject({ error: expect.stringContaining(reason) })
  })

  it('still releases the control socket and rethrows the original error if a rollback step fails', async () => {
    const fixture = await createDaemonFixture()

    vi.spyOn(Account.prototype, 'stop').mockImplementationOnce(() => {
      throw new Error('cleanup stop boom')
    })
    vi.spyOn(SettingsStore.prototype, 'flush').mockRejectedValueOnce(new Error('flush boom'))
    vi.spyOn(MarketKeys, 'load').mockRejectedValueOnce(new Error('market keys boom'))

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('market keys boom')

    expect(await exists(fixture.controlSocket)).toBe(false)
    expect(await exists(controlLockPath(fixture.controlSocket))).toBe(false)
    if (process.platform === 'linux') {
      expect(await exists(fixture.runtimeRecord)).toBe(false)
    }
  })
})

describe('createDaemonStorageCleanup (#7610)', () => {
  it('resolves the installed versions directory and scans/cleans aged .install.* leftovers', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-daemon-storage-'))
    tempDirs.push(root)
    const dataPath = path.join(root, 'data')
    const versionsDir = path.join(root, 'versions')
    const bundleDir = path.join(versionsDir, '0.1.85', 'daemon')
    const prevVersionFile = path.join(versionsDir, '0.1.84', 'daemon', 'index.js')
    const agedInstallDir = path.join(versionsDir, '.install.abc123')
    const freshInstallDir = path.join(versionsDir, '.install.fresh1')
    const agedPayload = 'stale-daemon-install-payload'
    const fakeNow = 1_700_000_000_000
    const twoHoursAgo = new Date(fakeNow - 2 * 60 * 60 * 1000)
    const fiveMinAgo = new Date(fakeNow - 5 * 60 * 1000)

    await mkdir(dataPath, { recursive: true })
    await mkdir(bundleDir, { recursive: true })
    await mkdir(path.dirname(prevVersionFile), { recursive: true })
    await mkdir(agedInstallDir, { recursive: true })
    await mkdir(freshInstallDir, { recursive: true })
    await writeFile(prevVersionFile, 'keep-previous-version', 'utf8')
    await writeFile(path.join(agedInstallDir, 'daemon.js'), agedPayload, 'utf8')
    await writeFile(path.join(freshInstallDir, 'daemon.js'), 'keep-fresh-install', 'utf8')
    await utimes(agedInstallDir, twoHoursAgo, twoHoursAgo)
    await utimes(freshInstallDir, fiveMinAgo, fiveMinAgo)

    let updateBusy = true
    const cleanup = createDaemonStorageCleanup({
      dataPath,
      version: '0.1.85',
      bundleDir,
      logsDir: () => null,
      daemonTmpDir: null,
      now: () => fakeNow,
      isUpdateBusy: () => updateBusy,
      rebuildSearchIndex: async () => undefined,
    })

    const busyScan = await cleanup.scan()
    expect(busyScan.categories.find((c) => c.id === 'staleUpdates')).toMatchObject({
      bytes: 0,
      fileCount: 0,
    })

    updateBusy = false
    const idleScan = await cleanup.scan()
    expect(idleScan.categories.find((c) => c.id === 'staleUpdates')).toMatchObject({
      bytes: Buffer.byteLength(agedPayload, 'utf8'),
      fileCount: 1,
    })

    const cleanResult = await cleanup.clean(['staleUpdates'])
    expect(cleanResult.freedBytes).toBe(Buffer.byteLength(agedPayload, 'utf8'))
    expect(cleanResult.removedFiles).toBe(1)
    expect(cleanResult.scan.categories.find((c) => c.id === 'staleUpdates')).toMatchObject({
      bytes: 0,
      fileCount: 0,
    })

    expect(await exists(agedInstallDir)).toBe(false)
    expect(await exists(freshInstallDir)).toBe(true)
    expect(await exists(bundleDir)).toBe(true)
    expect(await exists(prevVersionFile)).toBe(true)
  })

  it('resolves versions and cleans aged .install.* leftovers for stable macOS versions/current/daemon layouts', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-daemon-storage-current-'))
    tempDirs.push(root)
    const dataPath = path.join(root, 'data')
    const versionsDir = path.join(root, 'versions')
    const bundleDir = path.join(versionsDir, 'current', 'daemon')
    const prevVersionFile = path.join(versionsDir, '0.1.85', 'daemon', 'index.js')
    const agedInstallDir = path.join(versionsDir, '.install.macold')
    const agedPayload = 'stale-macos-install-payload'
    const fakeNow = 1_700_000_000_000
    const twoHoursAgo = new Date(fakeNow - 2 * 60 * 60 * 1000)

    await mkdir(dataPath, { recursive: true })
    await mkdir(bundleDir, { recursive: true })
    await mkdir(path.dirname(prevVersionFile), { recursive: true })
    await mkdir(agedInstallDir, { recursive: true })
    await writeFile(prevVersionFile, 'keep-previous-version', 'utf8')
    await writeFile(path.join(agedInstallDir, 'daemon.js'), agedPayload, 'utf8')
    await utimes(agedInstallDir, twoHoursAgo, twoHoursAgo)

    const cleanup = createDaemonStorageCleanup({
      dataPath,
      version: '0.1.86',
      bundleDir,
      logsDir: () => null,
      daemonTmpDir: null,
      now: () => fakeNow,
      isUpdateBusy: () => false,
      rebuildSearchIndex: async () => undefined,
    })

    const cleanResult = await cleanup.clean(['staleUpdates'])
    expect(cleanResult.freedBytes).toBe(Buffer.byteLength(agedPayload, 'utf8'))
    expect(cleanResult.removedFiles).toBe(1)
    expect(await exists(agedInstallDir)).toBe(false)
    expect(await exists(bundleDir)).toBe(true)
    expect(await exists(prevVersionFile)).toBe(true)
  })

  it('safely skips .install.* scanning and cleanup for non-installed daemon layouts', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-daemon-storage-noninstalled-'))
    tempDirs.push(root)
    const dataPath = path.join(root, 'data')
    await mkdir(dataPath, { recursive: true })

    const fakeNow = 1_700_000_000_000
    const twoHoursAgo = new Date(fakeNow - 2 * 60 * 60 * 1000)

    const cases = [
      {
        name: 'checkout build under out/daemon',
        bundleDir: path.join(root, 'repo', 'out', 'daemon'),
        staleDirs: [
          path.join(root, 'repo', 'out', '.install.dev1'),
          path.join(root, 'repo', '.install.dev2'),
        ],
      },
      {
        name: 'single-level versions/daemon without a version segment',
        bundleDir: path.join(root, 'single', 'versions', 'daemon'),
        staleDirs: [path.join(root, 'single', 'versions', '.install.single')],
      },
      {
        name: 'non-daemon leaf under versions/<version>/other',
        bundleDir: path.join(root, 'other-leaf', 'versions', '0.1.85', 'other'),
        staleDirs: [path.join(root, 'other-leaf', 'versions', '.install.other')],
      },
    ]

    for (const item of cases) {
      await mkdir(item.bundleDir, { recursive: true })
      for (const staleDir of item.staleDirs) {
        await mkdir(staleDir, { recursive: true })
        await writeFile(path.join(staleDir, 'artifact.bin'), 'must-not-delete', 'utf8')
        await utimes(staleDir, twoHoursAgo, twoHoursAgo)
      }

      const cleanup = createDaemonStorageCleanup({
        dataPath,
        version: '0.1.85',
        bundleDir: item.bundleDir,
        logsDir: () => null,
        daemonTmpDir: null,
        now: () => fakeNow,
        isUpdateBusy: () => false,
        rebuildSearchIndex: async () => undefined,
      })

      const scan = await cleanup.scan()
      expect(
        scan.categories.find((c) => c.id === 'staleUpdates'),
        item.name,
      ).toMatchObject({
        bytes: 0,
        fileCount: 0,
      })

      const cleaned = await cleanup.clean(['staleUpdates'])
      expect(cleaned.removedFiles, item.name).toBe(0)
      for (const staleDir of item.staleDirs) {
        expect(await exists(staleDir), `${item.name}: ${staleDir}`).toBe(true)
      }
    }
  })
})

describe('collectDaemonBusyWork (#7472)', () => {
  it('preserves sessionsCovered and terminalsCovered on macOS when probes time out or succeed', async () => {
    const baseStatus = {
      agent: { state: 'ready' as const, pid: 1001, restarts: 0 },
      terminal: { state: 'ready' as const, pid: 1002, restarts: 0 },
      remote: { state: 'ready' as const, pid: 1003, restarts: 0 },
    }

    const terminalTimedOut = await collectDaemonBusyWork({
      platform: 'darwin',
      daemonPid: 1000,
      service: true,
      timeoutMs: 2_000,
      hosts: {
        status: () => baseStatus,
        busySessionsChecked: async () => ({ sessions: [], covered: true }),
        busyTerminalsChecked: async () => ({ terminals: [], covered: false }),
      },
    })
    expect(terminalTimedOut).toEqual({
      sessions: [],
      terminals: [],
      systemdCgroupKill: false,
      sessionsCovered: true,
      terminalsCovered: false,
    })

    const sessionTimedOut = await collectDaemonBusyWork({
      platform: 'darwin',
      daemonPid: 1000,
      service: true,
      timeoutMs: 2_000,
      hosts: {
        status: () => baseStatus,
        busySessionsChecked: async () => ({ sessions: [], covered: false }),
        busyTerminalsChecked: async () => ({ terminals: [], covered: true }),
      },
    })
    expect(sessionTimedOut).toEqual({
      sessions: [],
      terminals: [],
      systemdCgroupKill: false,
      sessionsCovered: false,
      terminalsCovered: true,
    })

    const hostsStarting = await collectDaemonBusyWork({
      platform: 'darwin',
      daemonPid: 1000,
      service: true,
      timeoutMs: 2_000,
      hosts: null,
    })
    expect(hostsStarting).toEqual({
      sessions: [],
      terminals: [],
      systemdCgroupKill: false,
      sessionsCovered: false,
      terminalsCovered: false,
    })

    const bothCoveredIdle = await collectDaemonBusyWork({
      platform: 'darwin',
      daemonPid: 1000,
      service: true,
      timeoutMs: 2_000,
      hosts: {
        status: () => baseStatus,
        busySessionsChecked: async () => ({ sessions: [], covered: true }),
        busyTerminalsChecked: async () => ({ terminals: [], covered: true }),
      },
    })
    expect(bothCoveredIdle).toEqual({
      sessions: [],
      terminals: [],
      systemdCgroupKill: false,
      sessionsCovered: true,
      terminalsCovered: true,
    })
  })
})
