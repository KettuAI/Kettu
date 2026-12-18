// Unit tests for daemon start-up rollback of control socket, lock, runtime pointer, and services.

import { chmod, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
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
import { startDaemon } from './daemon'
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
