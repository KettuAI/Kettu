// Unit tests for daemon start-up rollback of control socket, lock, runtime pointer, and services.

import http from 'node:http'
import inspector from 'node:inspector'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { INSPECT_ENV } from '@shared/log/debug-inspector'
import { RELAY_LINK_ENV, RELAY_MODE_ENV } from '@shared/remote/own-relay'
import { newRelayToken } from '@shared/remote/relay'
import {
  flushLog,
  openProcessLog,
  resetProcessLogForTests,
  setLogRedactorForTests,
} from '@shared/log/process-log'
import { createRedactor } from '@shared/log/redact'
import { Account } from '../main/account'
import { AgentFolders } from '../main/agent-folders'
import { MarketKeys } from '../main/market-keys'
import { OwnRelayAccessKeysStore } from '../main/remote-identity'
import { RelayToken } from '../main/relay-token'
import { SettingsStore } from '../main/settings'
import { SharingStore } from '../main/sharing/store'
import { SshAuditLog } from '../main/ssh-audit'
import { ConfigSyncService } from '../main/sync/service'
import {
  callControl,
  NotRunning,
  serveControl,
  type ControlHandlers,
  type DaemonStatus,
} from './control'
import { claimControlSocket, controlLockPath, type ClaimedControlSocket } from './control-socket'
import {
  collectDaemonBusyWork,
  createDaemonStorageCleanup,
  DIRECT_PORT_ENV,
  startDaemon,
  WEB_REMOTE_ADMIN_ENV,
} from './daemon'
import { runningReport } from './report'
import { formatDaemonStartLine, formatDaemonStopLine } from './run-output'
import { StartupInterruptedError } from './run-signals'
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
  resetProcessLogForTests()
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
    expect(reload).toMatchObject({ code: 'unavailable' })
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

  it('starts without crashing when saved proxy.url has a path, warns without credentials, and rejects invalid live proxy.set', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    await mkdir(fixture.dataPath, { recursive: true, mode: 0o700 })
    await writeFile(
      path.join(fixture.dataPath, 'settings.json'),
      JSON.stringify({
        version: 1,
        proxy: {
          mode: 'custom',
          url: 'http://alice:s3cr3t@127.0.0.1:18080/some/path',
          noProxy: '',
        },
      }),
      'utf8',
    )

    const stderrLines: string[] = []
    openProcessLog({
      dir: logDir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    let liveSetError: unknown = null
    let socks4Error: unknown = null
    let afterSet: unknown = null
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      liveSetError = await callControl(
        fixture.controlSocket,
        'proxy.set',
        { proxy: { mode: 'custom', url: 'http://127.0.0.1:18080/bad', noProxy: '' } },
        5000,
      ).catch((error: unknown) => error)
      socks4Error = await callControl(
        fixture.controlSocket,
        'proxy.set',
        { proxy: { mode: 'custom', url: 'socks4://127.0.0.1:1080', noProxy: '' } },
        5000,
      ).catch((error: unknown) => error)
      afterSet = await callControl(fixture.controlSocket, 'proxy.get', undefined, 5000)
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')
    await flushLog()

    const combinedStderr = stderrLines.join('')
    expect(combinedStderr).toContain('proxy.url')
    expect(combinedStderr).toContain('kettu proxy clear')
    expect(combinedStderr).not.toContain('alice')
    expect(combinedStderr).not.toContain('s3cr3t')

    // settings.json must not have been quarantined as corrupt.
    const files = await readdir(fixture.dataPath)
    expect(files.filter((name) => name.includes('.corrupt-'))).toEqual([])

    // Live proxy.set rejects with the real reason instead of "The daemon could not answer".
    expect(liveSetError).toMatchObject({
      code: 'invalid_params',
      message: expect.stringMatching(/path, query, or fragment/i),
    })
    expect(socks4Error).toMatchObject({
      code: 'invalid_params',
      message: expect.stringMatching(/not supported/i),
    })
    // Rejected updates must not overwrite the previously stored proxy.
    expect(afterSet).toMatchObject({
      mode: 'custom',
      url: 'http://•••@127.0.0.1:18080/some/path',
    })
  })

  it('starts without crashing when environment proxy omits scheme and forwards redacted warnings to stderr', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    await mkdir(fixture.dataPath, { recursive: true, mode: 0o700 })
    await writeFile(path.join(fixture.dataPath, 'settings.json'), '{not valid json', 'utf8')

    const stderrLines: string[] = []
    setLogRedactorForTests(createRedactor({ home: fixture.dataPath }))
    openProcessLog({
      dir: logDir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    let reachedAdmin = false
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      reachedAdmin = true
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          HTTPS_PROXY: '127.0.0.1:7890',
          HTTP_PROXY: 'alice:s3cr3t@127.0.0.1:7890/bad',
          KETTU_DIRECT_PORT: 'abc',
        },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')
    await flushLog()

    expect(reachedAdmin).toBe(true)
    const combinedStderr = stderrLines.join('')
    expect(combinedStderr).toContain('KETTU_DIRECT_PORT')
    expect(combinedStderr).toContain('HTTP_PROXY')
    expect(combinedStderr).toContain('settings.json')
    expect(combinedStderr).not.toContain('alice')
    expect(combinedStderr).not.toContain('s3cr3t')
    expect(combinedStderr).not.toContain(fixture.dataPath)
  })

  it('starts directly and reports invalid environment proxy in status and proxy.get without leaking credentials (#11718)', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    await mkdir(fixture.dataPath, { recursive: true, mode: 0o700 })

    const stderrLines: string[] = []
    openProcessLog({
      dir: logDir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    let statusReport: Awaited<ReturnType<typeof callControl<'status'>>> | null = null
    let proxyStatus: Awaited<ReturnType<typeof callControl<'proxy.get'>>> | null = null
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      statusReport = await callControl(fixture.controlSocket, 'status', undefined, 5000)
      proxyStatus = await callControl(fixture.controlSocket, 'proxy.get', undefined, 5000)
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          HTTPS_PROXY: 'http://alice:s3cr3t@not a url',
          NO_PROXY: '.corp.local',
        },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')
    await flushLog()

    const combinedStderr = stderrLines.join('')
    expect(combinedStderr).toContain('HTTPS_PROXY')
    expect(combinedStderr).not.toContain('alice')
    expect(combinedStderr).not.toContain('s3cr3t')

    expect(statusReport).not.toBeNull()
    expect(statusReport!.proxyWarning).toMatch(/direct.*environment proxy is not active/i)
    expect(statusReport!.proxyWarning).toContain('HTTPS_PROXY')
    expect(statusReport!.proxyWarning).not.toContain('alice')
    expect(statusReport!.proxyWarning).not.toContain('s3cr3t')

    expect(proxyStatus).not.toBeNull()
    expect(proxyStatus!.effectiveUrl).toBeNull()
    expect(proxyStatus!.effectiveNoProxy).toBe('.corp.local')
    expect(proxyStatus!.inactiveDirect).toBe(true)
    expect(proxyStatus!.warning).toContain('HTTPS_PROXY')
    expect(proxyStatus!.warning).not.toContain('alice')
    expect(proxyStatus!.warning).not.toContain('s3cr3t')
  })

  it('keeps a saved direct listen list when KETTU_DIRECT_LISTEN is invalid without touching disk', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    await mkdir(fixture.dataPath, { recursive: true, mode: 0o700 })
    const initial = await SettingsStore.load(fixture.dataPath)
    initial.update({ remote: { direct: { listen: [{ interface: 'lo' }] } } })
    await initial.flush()

    const stderrLines: string[] = []
    openProcessLog({
      dir: logDir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    let report: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      report = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          KETTU_DIRECT_LISTEN: '0.0.0.0',
        },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')
    await flushLog()

    const combined = stderrLines.join('')
    expect(combined).toContain('KETTU_DIRECT_LISTEN')
    expect(combined).toMatch(/saved.*list/i)
    expect(report).toMatchObject({ listen: [{ interface: 'lo' }] })
    expect(report).not.toHaveProperty('listenEnvInvalid')
    const savedSettings = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'settings.json'), 'utf8'),
    )
    expect(savedSettings.remote.direct.listen).toEqual([{ interface: 'lo' }])
    const savedListenCopy = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'direct-listen.json'), 'utf8'),
    )
    expect(savedListenCopy.listen).toEqual([{ interface: 'lo' }])
  })

  it('blocks direct listening in memory only when KETTU_DIRECT_LISTEN is invalid and saved listen is null, and recovers on restart or runtime direct.listen', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    await mkdir(fixture.dataPath, { recursive: true, mode: 0o700 })
    const initial = await SettingsStore.load(fixture.dataPath)
    initial.update({ remote: { direct: { listen: null } } })
    await initial.flush()
    // Seed direct-listen.json with `null` (as after `kettu direct listen all`) to ensure it stays untouched.
    await writeFile(
      path.join(fixture.dataPath, 'direct-listen.json'),
      `${JSON.stringify({ version: 1, listen: null }, null, 2)}\n`,
      'utf8',
    )

    const stderrLines: string[] = []
    openProcessLog({
      dir: logDir,
      name: 'daemon',
      echo: false,
      stderrLevel: 'warn',
      writeStderr: (text) => stderrLines.push(text),
    })

    let reportBeforeOtherSave: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    let reportAfterOtherSave: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    let hostsDirectBefore: unknown = null
    const directChangedSpy = vi.spyOn(Hosts.prototype, 'directChanged')

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      reportBeforeOtherSave = await callControl(
        fixture.controlSocket,
        'direct.get',
        undefined,
        5000,
      )
      // Trigger another setting change and flush to disk: temporary empty listen must NEVER leak to disk.
      await callControl(fixture.controlSocket, 'proxy.set', { proxy: { mode: 'off' } }, 5000)
      reportAfterOtherSave = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      throw new Error('seen enough')
    })

    const hostsProto = Hosts.prototype as unknown as {
      direct(): { listen?: unknown }
    }
    const origDirect = hostsProto.direct
    vi.spyOn(hostsProto, 'direct').mockImplementation(function (this: Hosts) {
      const value = origDirect.call(this)
      hostsDirectBefore = value.listen
      return value
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          KETTU_DIRECT_LISTEN: '0.0.0.0',
        },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')
    await flushLog()

    const combined = stderrLines.join('')
    expect(combined).toContain('KETTU_DIRECT_LISTEN')
    expect(combined).toMatch(/not listen/i)
    expect(reportBeforeOtherSave).toMatchObject({ listen: [], listenEnvInvalid: true })
    expect(reportAfterOtherSave).toMatchObject({ listen: [], listenEnvInvalid: true })

    // Verify neither settings.json nor direct-listen.json recorded the temporary empty list.
    const savedAfterProxy = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'settings.json'), 'utf8'),
    )
    expect(savedAfterProxy.proxy).toEqual({ mode: 'off' })
    expect(savedAfterProxy.remote.direct.listen).toBeNull()
    const listenCopyAfterProxy = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'direct-listen.json'), 'utf8'),
    )
    expect(listenCopyAfterProxy.listen).toBeNull()

    // Restart without KETTU_DIRECT_LISTEN: restores original saved `null` (all addresses).
    let reportAfterRestart: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      reportAfterRestart = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      throw new Error('seen enough')
    })
    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')
    expect(reportAfterRestart).toMatchObject({ listen: null })
    expect(reportAfterRestart).not.toHaveProperty('listenEnvInvalid')

    // Runtime `kettu direct listen all` (null) clears the invalid-env block immediately.
    let reportAfterAll: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    let reportAfterPick: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    directChangedSpy.mockClear()
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      // Trigger directChanged once while blocked to capture Hosts's effective listen value.
      const before = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      expect(before).toMatchObject({ listen: [], listenEnvInvalid: true })
      reportAfterAll = await callControl(
        fixture.controlSocket,
        'direct.listen',
        { listen: null },
        5000,
      )
      expect(hostsDirectBefore).toBeNull()
      reportAfterPick = await callControl(
        fixture.controlSocket,
        'direct.listen',
        { listen: [{ interface: 'lo' }] },
        5000,
      )
      expect(hostsDirectBefore).toEqual([{ interface: 'lo' }])
      throw new Error('seen enough')
    })
    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          KETTU_DIRECT_LISTEN: '0.0.0.0',
        },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')

    expect(directChangedSpy).toHaveBeenCalledTimes(2)
    expect(reportAfterAll).toMatchObject({ listen: null })
    expect(reportAfterAll).not.toHaveProperty('listenEnvInvalid')
    expect(reportAfterPick).toMatchObject({ listen: [{ interface: 'lo' }] })
    expect(reportAfterPick).not.toHaveProperty('listenEnvInvalid')

    const finalSettings = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'settings.json'), 'utf8'),
    )
    expect(finalSettings.remote.direct.listen).toEqual([{ interface: 'lo' }])
    const finalListenCopy = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'direct-listen.json'), 'utf8'),
    )
    expect(finalListenCopy.listen).toEqual([{ interface: 'lo' }])
  })

  it('fails closed in memory on a fresh data folder with invalid KETTU_DIRECT_LISTEN without creating direct-listen.json', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')

    let reportWhileBlocked: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    let reportAfterPick: Awaited<ReturnType<typeof callControl<'direct.get'>>> | null = null
    const observedHostsListen: unknown[] = []

    const hostsProto = Hosts.prototype as unknown as {
      direct(): { listen?: unknown }
    }
    const origDirect = hostsProto.direct
    vi.spyOn(hostsProto, 'direct').mockImplementation(function (this: Hosts) {
      const value = origDirect.call(this)
      observedHostsListen.push(value.listen)
      return value
    })

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      reportWhileBlocked = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      // Retrying the same port calls Hosts.retryDirect() -> Hosts.direct(), proving remote-host gets [].
      await callControl(
        fixture.controlSocket,
        'direct.port',
        { port: reportWhileBlocked.port! },
        5000,
      )
      // Triggering an unrelated setting flush must never persist the temporary empty listen list.
      await callControl(fixture.controlSocket, 'proxy.set', { proxy: { mode: 'off' } }, 5000)
      const beforeOverrideSettings = JSON.parse(
        await readFile(path.join(fixture.dataPath, 'settings.json'), 'utf8'),
      )
      expect(beforeOverrideSettings.remote.direct.listen).toBeNull()
      expect(await exists(path.join(fixture.dataPath, 'direct-listen.json'))).toBe(false)

      // Now pick a listen list at runtime: must clear the block immediately and save to disk.
      reportAfterPick = await callControl(
        fixture.controlSocket,
        'direct.listen',
        { listen: [{ interface: 'lo' }] },
        5000,
      )
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          KETTU_DIRECT_LISTEN: '0.0.0.0',
        },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')

    expect(reportWhileBlocked).toMatchObject({ listen: [], listenEnvInvalid: true })
    expect(reportAfterPick).toMatchObject({ listen: [{ interface: 'lo' }] })
    expect(reportAfterPick).not.toHaveProperty('listenEnvInvalid')
    expect(observedHostsListen).toEqual([[], [{ interface: 'lo' }]])

    const savedSettings = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'settings.json'), 'utf8'),
    )
    expect(savedSettings.remote.direct.listen).toEqual([{ interface: 'lo' }])
    const savedListenCopy = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'direct-listen.json'), 'utf8'),
    )
    expect(savedListenCopy.listen).toEqual([{ interface: 'lo' }])
  })

  it('rejects live proxy.set when settings.json comes from a newer version and leaves the file untouched', async () => {
    const fixture = await createDaemonFixture()
    await mkdir(fixture.dataPath, { recursive: true, mode: 0o700 })
    const settingsPath = path.join(fixture.dataPath, 'settings.json')
    const newerContent = JSON.stringify({ version: 999, proxy: { mode: 'off' } })
    await writeFile(settingsPath, newerContent, 'utf8')

    let liveSetError: unknown = null
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      liveSetError = await callControl(
        fixture.controlSocket,
        'proxy.set',
        { proxy: { mode: 'environment' } },
        5000,
      ).catch((error: unknown) => error)
      throw new Error('seen enough')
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
    ).rejects.toThrow('seen enough')

    expect(liveSetError).toMatchObject({
      code: 'unavailable',
      message: expect.stringMatching(/newer version/i),
    })
    expect(await readFile(settingsPath, 'utf8')).toBe(newerContent)
  })

  it('reports unreadable settings.json in status, rejects every settings write RPC, and never touches the directory (#11701)', async () => {
    const fixture = await createDaemonFixture()
    const settingsPath = path.join(fixture.dataPath, 'settings.json')
    const markerPath = path.join(settingsPath, 'keep.txt')
    await mkdir(settingsPath, { recursive: true, mode: 0o700 })
    await writeFile(markerPath, 'preserve-user-entry', 'utf8')

    let liveStatus: DaemonStatus | undefined
    let webAdminAfter: unknown = null
    let proxyAfter: unknown = null
    const errors: Record<string, unknown> = {}

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      liveStatus = await callControl(fixture.controlSocket, 'status', undefined, 5000)
      const directBefore = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      const tryCall = async (label: string, run: () => Promise<unknown>): Promise<void> => {
        errors[label] = await run().then(
          (value) => ({ unexpectedOk: value }),
          (error: unknown) => error,
        )
      }

      await tryCall('web-admin.set', () =>
        callControl(fixture.controlSocket, 'web-admin.set', { enabled: true }, 5000),
      )
      await tryCall('proxy.set', () =>
        callControl(
          fixture.controlSocket,
          'proxy.set',
          { proxy: { mode: 'custom', url: 'http://127.0.0.1:3128', noProxy: '' } },
          5000,
        ),
      )
      await tryCall('direct.port.same', () =>
        callControl(
          fixture.controlSocket,
          'direct.port',
          { port: directBefore.port ?? 54321 },
          5000,
        ),
      )
      await tryCall('direct.port.new', () =>
        callControl(fixture.controlSocket, 'direct.port', { port: 54322 }, 5000),
      )
      await tryCall('direct.add', () =>
        callControl(fixture.controlSocket, 'direct.add', { host: '10.0.0.2', port: 54321 }, 5000),
      )
      await tryCall('direct.web', () =>
        callControl(fixture.controlSocket, 'direct.web', { enabled: true }, 5000),
      )
      await tryCall('direct.listen.same', () =>
        callControl(fixture.controlSocket, 'direct.listen', { listen: null }, 5000),
      )
      await tryCall('direct.listen.new', () =>
        callControl(
          fixture.controlSocket,
          'direct.listen',
          { listen: [{ interface: 'lo' }] },
          5000,
        ),
      )
      await tryCall('terminal.set', () =>
        callControl(fixture.controlSocket, 'terminal.set', { allowed: true }, 5000),
      )
      await tryCall('relay.use', () =>
        callControl(
          fixture.controlSocket,
          'relay.use',
          { link: 'kettu-relay://relay.example.com:4443?key=testkey' },
          5000,
        ),
      )
      await tryCall('relay.add', () =>
        callControl(
          fixture.controlSocket,
          'relay.add',
          { link: 'kettu-relay://relay.example.com:4443?key=testkey' },
          5000,
        ),
      )
      await tryCall('relay.remove', () =>
        callControl(fixture.controlSocket, 'relay.remove', { target: 'default' }, 5000),
      )
      await tryCall('relay.toggle.official', () =>
        callControl(
          fixture.controlSocket,
          'relay.toggle',
          { target: 'official', enabled: false },
          5000,
        ),
      )
      await tryCall('relay.toggle.own', () =>
        callControl(
          fixture.controlSocket,
          'relay.toggle',
          { target: 'default', enabled: false },
          5000,
        ),
      )
      await tryCall('relay.order', () =>
        callControl(fixture.controlSocket, 'relay.order', { targets: ['official'] }, 5000),
      )
      await tryCall('relay.mode', () =>
        callControl(fixture.controlSocket, 'relay.mode', { mode: 'auto' }, 5000),
      )
      await tryCall('relay.set', () =>
        callControl(fixture.controlSocket, 'relay.set', { choice: 'off' }, 5000),
      )
      await tryCall('verbose.set', () =>
        callControl(fixture.controlSocket, 'verbose.set', { on: true }, 5000),
      )
      await tryCall('mcp.external.set', () =>
        callControl(fixture.controlSocket, 'mcp.external.set', { enabled: true }, 5000),
      )
      await tryCall('agents.cli.set', () =>
        callControl(fixture.controlSocket, 'agents.cli.set', { enabled: true }, 5000),
      )

      webAdminAfter = await callControl(fixture.controlSocket, 'web-admin.get', undefined, 5000)
      proxyAfter = await callControl(fixture.controlSocket, 'proxy.get', undefined, 5000)
      throw new Error('seen enough')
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
    ).rejects.toThrow('seen enough')

    expect(liveStatus).toBeDefined()
    expect(liveStatus?.settingsWarning).toMatch(/unreadable|cannot be saved/i)
    const statusText = runningReport(liveStatus!, 'signed out')
    expect(statusText).toContain('Settings:')
    expect(statusText).toMatch(/unreadable|cannot be saved/i)

    for (const [label, caught] of Object.entries(errors)) {
      expect(caught, label).toMatchObject({
        code: 'unavailable',
        message: expect.stringMatching(/Could not read settings\.json|not saved/i),
      })
    }

    expect(webAdminAfter).toEqual({ enabled: false })
    expect(proxyAfter).toMatchObject({
      mode: 'environment',
      fallback: true,
      warning: expect.stringMatching(/Could not read settings\.json/i),
    })

    // The unreadable settings.json directory and its contents must stay completely untouched.
    expect((await lstat(settingsPath)).isDirectory()).toBe(true)
    expect(await readFile(markerPath, 'utf8')).toBe('preserve-user-entry')
  })

  it('fails settings write RPCs when settings.json becomes unwritable at runtime without touching the directory (#11701)', async () => {
    const fixture = await createDaemonFixture()
    const settingsPath = path.join(fixture.dataPath, 'settings.json')
    const markerPath = path.join(settingsPath, 'keep-runtime.txt')
    const errors: Record<string, unknown> = {}

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      // Replace settings.json with a directory after the daemon has loaded writable settings.
      await rm(settingsPath, { recursive: true, force: true })
      await mkdir(settingsPath, { recursive: true, mode: 0o700 })
      await writeFile(markerPath, 'preserve-runtime-dir', 'utf8')

      const tryCall = async (label: string, run: () => Promise<unknown>): Promise<void> => {
        errors[label] = await run().then(
          (value) => ({ unexpectedOk: value }),
          (error: unknown) => error,
        )
      }

      await tryCall('web-admin.set', () =>
        callControl(fixture.controlSocket, 'web-admin.set', { enabled: true }, 5000),
      )
      await tryCall('direct.web', () =>
        callControl(fixture.controlSocket, 'direct.web', { enabled: true }, 5000),
      )
      await tryCall('relay.set', () =>
        callControl(fixture.controlSocket, 'relay.set', { choice: 'off' }, 5000),
      )
      await tryCall('relay.mode', () =>
        callControl(fixture.controlSocket, 'relay.mode', { mode: 'auto' }, 5000),
      )
      await tryCall('verbose.set', () =>
        callControl(fixture.controlSocket, 'verbose.set', { on: true }, 5000),
      )
      await tryCall('proxy.set', () =>
        callControl(
          fixture.controlSocket,
          'proxy.set',
          { proxy: { mode: 'custom', url: 'http://127.0.0.1:3128', noProxy: '' } },
          5000,
        ),
      )
      throw new Error('seen enough')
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
    ).rejects.toThrow('seen enough')

    for (const [label, caught] of Object.entries(errors)) {
      expect(caught, label).toMatchObject({
        code: 'unavailable',
        message: expect.stringMatching(/Could not save settings\.json/i),
      })
    }

    expect((await lstat(settingsPath)).isDirectory()).toBe(true)
    expect(await readFile(markerPath, 'utf8')).toBe('preserve-runtime-dir')
  })
})

describe('daemon foreground/service startup and exit formatting (#10958)', () => {
  it('formats version, redacted data folder, listening address, and stop reason with log redaction', () => {
    const redact = createRedactor({ home: '/Users/alice', secrets: () => ['secret-token-1234'] })

    expect(
      formatDaemonStartLine(
        {
          version: '0.1.109',
          pid: 42,
          dataPath: '/Users/alice/kettu-data',
          controlSocket: '/Users/alice/kettu-data/control.sock',
          directPort: 4567,
          directEnabled: true,
          directListen: null,
        },
        redact,
      ),
    ).toBe(
      'Kettu daemon 0.1.109 listening on *:4567 (control: ~/kettu-data/control.sock), data in ~/kettu-data\n',
    )

    expect(
      formatDaemonStartLine(
        {
          version: '0.1.109',
          pid: 42,
          dataPath: '/Users/alice/kettu-data',
          controlSocket: '/Users/alice/kettu-data/control.sock',
          directPort: 4567,
          directEnabled: true,
          directListen: [{ interface: 'eth0' }, { address: '::1' }],
        },
        redact,
      ),
    ).toBe(
      'Kettu daemon 0.1.109 listening on eth0:4567, [::1]:4567 (control: ~/kettu-data/control.sock), data in ~/kettu-data\n',
    )

    expect(
      formatDaemonStartLine(
        {
          version: '0.1.109',
          pid: 42,
          dataPath: '/Users/alice/kettu-data',
          controlSocket: '/Users/alice/kettu-data/control.sock',
          directPort: 4567,
          directEnabled: true,
          directListen: [],
        },
        redact,
      ),
    ).toContain('direct off (no listen addresses)')

    expect(formatDaemonStopLine('received SIGTERM', redact)).toBe(
      'Kettu daemon stopped (received SIGTERM)\n',
    )
    expect(formatDaemonStopLine('failed with Bearer secret-token-1234', redact)).toBe(
      'Kettu daemon stopped (failed with Bearer <redacted>)\n',
    )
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
        busySessionsChecked: async () => ({ sessions: [], harnessInstalling: true, covered: true }),
        busyTerminalsChecked: async () => ({ terminals: [], covered: false }),
      },
    })
    expect(terminalTimedOut).toEqual({
      sessions: [],
      harnessInstalling: true,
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

  it('requests a bind retry when mcp.external.set re-applies the same fixed port', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    const calls: Array<{ rotateToken: boolean; retry: boolean }> = []

    vi.spyOn(Hosts.prototype, 'externalMcpStatus').mockImplementation(
      async (rotateToken = false, _timeoutMs?: number, retry = false) => {
        calls.push({ rotateToken, retry })
        return {
          enabled: true,
          httpEnabled: true,
          configuredPort: 4568,
          httpUrl: null,
          httpPort: null,
          httpToken: null,
          httpError: 'Port 4568 is already in use on 127.0.0.1',
          bridgeCommand: 'kettu',
          bridgeArgs: ['mcp', 'connect', 'kettu'],
          toolCount: 1,
          activeConnections: 0,
        }
      },
    )

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      // Enable external MCP + set port 4568 (settings change: no redundant retry flag needed).
      await callControl(
        fixture.controlSocket,
        'mcp.external.set',
        { enabled: true, httpEnabled: true, port: 4568 },
        5000,
      )
      // Re-setting the exact same port 4568 must request an explicit retry.
      await callControl(fixture.controlSocket, 'mcp.external.set', { port: 4568 }, 5000)
      // Disabling HTTP never requests a bind retry.
      await callControl(fixture.controlSocket, 'mcp.external.set', { httpEnabled: false }, 5000)
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')

    expect(calls).toEqual([
      { rotateToken: false, retry: false },
      { rotateToken: false, retry: true },
      { rotateToken: false, retry: false },
    ])
  })

  it('saves mcp.external.set and returns pending status when the agent host is not ready', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    vi.spyOn(Hosts.prototype, 'externalMcpStatus').mockResolvedValue(null)

    let setStatus: Awaited<ReturnType<typeof callControl<'mcp.external.set'>>> | undefined
    let rotateErr: unknown
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      setStatus = await callControl(
        fixture.controlSocket,
        'mcp.external.set',
        { port: 18998 },
        5000,
      )
      try {
        await callControl(fixture.controlSocket, 'mcp.external.rotateToken', undefined, 5000)
      } catch (err) {
        rotateErr = err
      }
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')

    expect(setStatus).toMatchObject({
      enabled: false,
      httpEnabled: true,
      configuredPort: 18998,
      pending: true,
    })
    const saved = JSON.parse(
      await readFile(path.join(fixture.dataPath, 'settings.json'), 'utf8'),
    ) as { mcp?: { kettu?: { external?: { port?: number } } } }
    expect(saved.mcp?.kettu?.external?.port).toBe(18998)
    expect(rotateErr).toMatchObject({
      code: 'unavailable',
      message: 'Agent host is not ready yet',
    })
  })

  it('rolls back in-memory external MCP settings when flushing settings.json fails', async () => {
    const fixture = await createDaemonFixture()
    const logDir = path.join(fixture.dataPath, 'logs')
    vi.spyOn(Hosts.prototype, 'externalMcpStatus').mockResolvedValue(null)
    const flushSpy = vi.spyOn(SettingsStore.prototype, 'flush')

    let failedErr: unknown
    let statusAfterFailure: Awaited<ReturnType<typeof callControl<'mcp.external.set'>>> | undefined
    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      flushSpy.mockRejectedValueOnce(new Error('ENOSPC: no space left on device'))
      try {
        await callControl(
          fixture.controlSocket,
          'mcp.external.set',
          { enabled: true, port: 18999 },
          5000,
        )
      } catch (err) {
        failedErr = err
      }
      // Empty patch reads current in-memory external MCP settings without mutating them.
      statusAfterFailure = await callControl(fixture.controlSocket, 'mcp.external.set', {}, 5000)
      throw new Error('seen enough')
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        logDir,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
      }),
    ).rejects.toThrow('seen enough')

    expect(failedErr).toMatchObject({
      code: 'unavailable',
      message: expect.stringMatching(/Could not save settings\.json.*ENOSPC/),
    })
    expect(statusAfterFailure).toMatchObject({
      enabled: false,
      httpEnabled: true,
      configuredPort: 0,
      pending: true,
    })
  })

  it('aborts startup cleanly via AbortSignal and rolls back control socket and services', async () => {
    const fixture = await createDaemonFixture()
    const abortController = new AbortController()
    const hostsStop = vi.spyOn(Hosts.prototype, 'stop')
    const hostsStart = vi.spyOn(Hosts.prototype, 'start')

    vi.spyOn(AgentFolders.prototype, 'moveCreatedAgents').mockImplementationOnce(async () => {
      abortController.abort(new StartupInterruptedError('SIGTERM'))
    })

    await expect(
      startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: { XDG_RUNTIME_DIR: fixture.xdgRun },
        debug: false,
        signal: abortController.signal,
      }),
    ).rejects.toBeInstanceOf(StartupInterruptedError)

    expect(hostsStart).not.toHaveBeenCalled()
    expect(hostsStop).toHaveBeenCalledTimes(1)
    expect(await exists(fixture.controlSocket)).toBe(false)
    expect(await exists(controlLockPath(fixture.controlSocket))).toBe(false)
  })

  it('bounds hanging shutdown steps in daemon.stop() and still releases the control socket', async () => {
    const fixture = await createDaemonFixture()
    vi.spyOn(Hosts.prototype, 'start').mockImplementation(() => {})
    vi.spyOn(Hosts.prototype, 'stop').mockImplementation(() => new Promise<void>(() => {}))
    vi.spyOn(SshAuditLog.prototype, 'flush').mockImplementation(() => new Promise<void>(() => {}))

    const daemon = await startDaemon({
      dataPath: fixture.dataPath,
      controlSocket: fixture.controlSocket,
      version: '0.1.0-test',
      bundleDir: fixture.dataPath,
      env: { XDG_RUNTIME_DIR: fixture.xdgRun },
      debug: false,
      shutdownTimeouts: {
        hostsStopMs: 80,
        storesFlushMs: 80,
        configSyncFlushMs: 80,
        accountFlushMs: 80,
        nativePluginsDisposeMs: 80,
        releaseControlMs: 1_000,
      },
    })

    await daemon.stop()
    expect(await exists(fixture.controlSocket)).toBe(false)
    expect(await exists(controlLockPath(fixture.controlSocket))).toBe(false)
  })

  it('cancels in-flight KETTU_RELAY_LINK check on daemon.stop() and never writes settings or keys after stopping', async () => {
    const fixture = await createDaemonFixture()
    vi.spyOn(Hosts.prototype, 'start').mockImplementation(() => {})
    vi.spyOn(Hosts.prototype, 'stop').mockResolvedValue()

    let infoArrived!: () => void
    const infoReceived = new Promise<void>((resolve) => {
      infoArrived = resolve
    })
    let releaseInfo!: () => void
    const infoGate = new Promise<void>((resolve) => {
      releaseInfo = resolve
    })
    let wsUpgrades = 0

    const server = http.createServer((req, res) => {
      if (req.url === '/v1') {
        infoArrived()
        void infoGate.then(() => {
          if (res.writableEnded) return
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              relay: 'kettu',
              protocol: 1,
              features: ['access-key'],
              version: '1.0.0',
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    const wss = new WebSocketServer({ server })
    wss.on('connection', (socket) => {
      wsUpgrades++
      socket.send(JSON.stringify({ type: 'challenge', nonce: newRelayToken() }))
      socket.on('message', () => {
        socket.send(JSON.stringify({ type: 'ready' }))
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const fakeKey = `krk_${'a'.repeat(43)}`
    const relayUrl = `http://127.0.0.1:${address.port}`

    try {
      const daemon = await startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          [RELAY_LINK_ENV]: `${relayUrl}#key=${fakeKey}`,
        },
        debug: false,
      })

      await infoReceived

      const stopStarted = Date.now()
      await daemon.stop()
      expect(Date.now() - stopStarted).toBeLessThan(3_000)
      expect(await exists(fixture.controlSocket)).toBe(false)

      // Release the slow relay response after stop() returned; the stopped daemon must not write.
      releaseInfo()
      await new Promise((resolve) => setTimeout(resolve, 250))

      expect(wsUpgrades).toBe(0)
      const settingsPath = path.join(fixture.dataPath, 'settings.json')
      if (await exists(settingsPath)) {
        const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
          remote?: { ownRelays?: unknown[]; ownRelay?: unknown }
        }
        expect(saved.remote?.ownRelays ?? []).toEqual([])
        expect(saved.remote?.ownRelay ?? null).toBeNull()
      }
      const keyFile = path.join(fixture.dataPath, 'remote', 'relay-keys.json')
      if (await exists(keyFile)) {
        expect(await readFile(keyFile, 'utf8')).not.toContain(fakeKey)
      }
      const legacyKeyFile = path.join(fixture.dataPath, 'remote', 'relay-key')
      expect(await exists(legacyKeyFile)).toBe(false)
    } finally {
      releaseInfo()
      wss.close()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('waits for an in-flight relay env write before releasing control socket and bounds hanging writes with relayEnvStopMs', async () => {
    const fixture = await createDaemonFixture()
    vi.spyOn(Hosts.prototype, 'start').mockImplementation(() => {})
    vi.spyOn(Hosts.prototype, 'stop').mockResolvedValue()

    const server = http.createServer((req, res) => {
      if (req.url === '/v1') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            relay: 'kettu',
            protocol: 1,
            features: ['access-key'],
            version: '1.0.0',
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    const wss = new WebSocketServer({ server })
    wss.on('connection', (socket) => {
      socket.send(JSON.stringify({ type: 'challenge', nonce: newRelayToken() }))
      socket.on('message', () => {
        socket.send(JSON.stringify({ type: 'ready' }))
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const fakeKey = `krk_${'b'.repeat(43)}`
    const relayUrl = `http://127.0.0.1:${address.port}`

    let saveStarted!: () => void
    const saveInFlight = new Promise<void>((resolve) => {
      saveStarted = resolve
    })
    let releaseSave!: () => void
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve
    })
    const origSet = OwnRelayAccessKeysStore.prototype.set
    vi.spyOn(OwnRelayAccessKeysStore.prototype, 'set').mockImplementation(async function (
      this: OwnRelayAccessKeysStore,
      id: string,
      key: string,
    ) {
      saveStarted()
      await saveGate
      return origSet.call(this, id, key)
    })

    try {
      const daemon = await startDaemon({
        dataPath: fixture.dataPath,
        controlSocket: fixture.controlSocket,
        version: '0.1.0-test',
        bundleDir: fixture.dataPath,
        env: {
          XDG_RUNTIME_DIR: fixture.xdgRun,
          [RELAY_LINK_ENV]: `${relayUrl}#key=${fakeKey}`,
        },
        debug: false,
        shutdownTimeouts: {
          relayEnvStopMs: 1_500,
        },
      })

      await saveInFlight
      let stopResolved = false
      const stopPromise = daemon.stop().then(() => {
        stopResolved = true
      })

      // Control socket must remain held while the in-flight relay env task has not settled.
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(stopResolved).toBe(false)
      expect(await exists(fixture.controlSocket)).toBe(true)

      releaseSave()
      await stopPromise
      expect(stopResolved).toBe(true)
      expect(await exists(fixture.controlSocket)).toBe(false)
    } finally {
      releaseSave()
      wss.close()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('cancels and awaits in-flight KETTU_RELAY_LINK during startup failure rollback', async () => {
    const fixture = await createDaemonFixture()
    let hostsStarted = false
    vi.spyOn(Hosts.prototype, 'start').mockImplementation(() => {
      hostsStarted = true
    })
    vi.spyOn(Hosts.prototype, 'stop').mockResolvedValue()

    let releaseInfo!: () => void
    const infoGate = new Promise<void>((resolve) => {
      releaseInfo = resolve
    })
    let wsUpgrades = 0

    const server = http.createServer((req, res) => {
      if (req.url === '/v1') {
        void infoGate.then(() => {
          if (res.writableEnded) return
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              relay: 'kettu',
              protocol: 1,
              features: ['access-key'],
              version: '1.0.0',
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    const wss = new WebSocketServer({ server })
    wss.on('connection', (socket) => {
      wsUpgrades++
      socket.send(JSON.stringify({ type: 'challenge', nonce: newRelayToken() }))
      socket.on('message', () => {
        socket.send(JSON.stringify({ type: 'ready' }))
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const fakeKey = `krk_${'c'.repeat(43)}`
    const relayUrl = `http://127.0.0.1:${address.port}`

    const abortController = new AbortController()
    const origGet = SettingsStore.prototype.get
    vi.spyOn(SettingsStore.prototype, 'get').mockImplementation(function (this: SettingsStore) {
      if (hostsStarted && !abortController.signal.aborted) {
        abortController.abort(new StartupInterruptedError('SIGTERM'))
      }
      return origGet.call(this)
    })

    try {
      await expect(
        startDaemon({
          dataPath: fixture.dataPath,
          controlSocket: fixture.controlSocket,
          version: '0.1.0-test',
          bundleDir: fixture.dataPath,
          env: {
            XDG_RUNTIME_DIR: fixture.xdgRun,
            [RELAY_LINK_ENV]: `${relayUrl}#key=${fakeKey}`,
          },
          debug: false,
          signal: abortController.signal,
        }),
      ).rejects.toBeInstanceOf(StartupInterruptedError)

      expect(await exists(fixture.controlSocket)).toBe(false)
      releaseInfo()
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(wsUpgrades).toBe(0)
      const settingsPath = path.join(fixture.dataPath, 'settings.json')
      if (await exists(settingsPath)) {
        const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
          remote?: { ownRelays?: unknown[]; ownRelay?: unknown }
        }
        expect(saved.remote?.ownRelays ?? []).toEqual([])
        expect(saved.remote?.ownRelay ?? null).toBeNull()
      }
    } finally {
      releaseInfo()
      wss.close()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describeUnix('startDaemon debug mode and SIGUSR1 hardening (#12385)', () => {
  it('blocks SIGUSR1 and strips inherited KETTU_INSPECT when debug is false, and opens inspector when debug is true', async () => {
    const hostEnvs: NodeJS.ProcessEnv[] = []
    vi.spyOn(Hosts.prototype, 'start').mockImplementation(function (this: Hosts) {
      hostEnvs.push((this as unknown as { options: { env: NodeJS.ProcessEnv } }).options.env)
    })
    vi.spyOn(Hosts.prototype, 'stop').mockResolvedValue()

    const noDebugFixture = await createDaemonFixture()
    const noDebugDaemon = await startDaemon({
      dataPath: noDebugFixture.dataPath,
      controlSocket: noDebugFixture.controlSocket,
      version: '0.1.0-test',
      bundleDir: noDebugFixture.dataPath,
      env: { XDG_RUNTIME_DIR: noDebugFixture.xdgRun, [INSPECT_ENV]: '1' },
      debug: false,
    })
    try {
      const status = (await callControl(
        noDebugFixture.controlSocket,
        'status',
        undefined,
        2_000,
      )) as DaemonStatus
      expect(status.debug).toBeNull()
      expect(inspector.url()).toBeUndefined()
      expect(process.listenerCount('SIGUSR1')).toBeGreaterThanOrEqual(1)
      expect(hostEnvs).toHaveLength(1)
      expect(hostEnvs[0]?.[INSPECT_ENV]).toBeUndefined()
    } finally {
      await noDebugDaemon.stop()
    }

    const debugFixture = await createDaemonFixture()
    const debugDaemon = await startDaemon({
      dataPath: debugFixture.dataPath,
      controlSocket: debugFixture.controlSocket,
      version: '0.1.0-test',
      bundleDir: debugFixture.dataPath,
      env: { XDG_RUNTIME_DIR: debugFixture.xdgRun },
      debug: true,
    })
    try {
      const status = (await callControl(
        debugFixture.controlSocket,
        'status',
        undefined,
        2_000,
      )) as DaemonStatus
      expect(status.debug?.inspectors).toEqual([
        { name: 'daemon', url: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\//) },
      ])
      expect(inspector.url()).toBe(status.debug?.inspectors[0]?.url)
      expect(process.listenerCount('SIGUSR1')).toBeGreaterThanOrEqual(1)
      expect(hostEnvs).toHaveLength(2)
      expect(hostEnvs[1]?.[INSPECT_ENV]).toBe('1')
    } finally {
      inspector.close()
      await debugDaemon.stop()
    }
  })
})

describeUnix('startDaemon unread settings.json recovery (#12383)', () => {
  it('recovers unread settings on demand via control RPCs, re-applies daemon env overrides, broadcasts updates, and allows saving', async () => {
    const fixture = await createDaemonFixture()
    const settingsPath = path.join(fixture.dataPath, 'settings.json')
    await mkdir(settingsPath, { recursive: true, mode: 0o700 })

    vi.spyOn(Hosts.prototype, 'start').mockImplementation(() => {})
    vi.spyOn(Hosts.prototype, 'stop').mockResolvedValue()
    const settingsChangedSpy = vi.spyOn(Hosts.prototype, 'settingsChanged')

    const daemon = await startDaemon({
      dataPath: fixture.dataPath,
      controlSocket: fixture.controlSocket,
      version: '0.1.0-test',
      bundleDir: fixture.dataPath,
      env: {
        XDG_RUNTIME_DIR: fixture.xdgRun,
        [DIRECT_PORT_ENV]: '43210',
        [WEB_REMOTE_ADMIN_ENV]: 'on',
        [RELAY_MODE_ENV]: 'auto',
      },
      debug: false,
      // Keep periodic timer long so this test strictly exercises on-demand recovery.
      unreadRetryIntervalMs: 60_000,
    })

    try {
      const beforeStatus = await callControl(fixture.controlSocket, 'status', undefined, 5000)
      expect(beforeStatus.settingsWarning).toMatch(/unreadable/i)

      await expect(
        callControl(fixture.controlSocket, 'web-admin.set', { enabled: false }, 5000),
      ).rejects.toMatchObject({ code: 'unavailable' })

      // Make settings.json readable again with saved proxy and conflicting direct/relay/webAdmin settings.
      await rm(settingsPath, { recursive: true, force: true })
      await writeFile(
        settingsPath,
        JSON.stringify({
          version: 1,
          proxy: { mode: 'custom', url: 'http://127.0.0.1:8123', noProxy: 'localhost' },
          remote: {
            enabled: false,
            relayMode: 'priority',
            webRemoteAdmin: false,
            direct: { enabled: true, port: 54321, listen: null },
          },
        }),
        'utf8',
      )

      // On-demand recovery through status clears the warning, re-applies env overrides, and broadcasts.
      const recoveredStatus = await callControl(fixture.controlSocket, 'status', undefined, 5000)
      expect(recoveredStatus.settingsWarning).toBeUndefined()
      expect(recoveredStatus.webRemoteAdmin).toBe(true)
      expect(recoveredStatus.relay?.mode).toBe('auto')
      expect(settingsChangedSpy).toHaveBeenCalledTimes(1)

      const proxy = await callControl(fixture.controlSocket, 'proxy.get', undefined, 5000)
      expect(proxy).toMatchObject({ mode: 'custom', url: 'http://127.0.0.1:8123' })

      const direct = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      expect(direct.port).toBe(43210)

      // Writes are now accepted and persisted to settings.json.
      const updatedWebAdmin = await callControl(
        fixture.controlSocket,
        'web-admin.set',
        { enabled: false },
        5000,
      )
      expect(updatedWebAdmin).toEqual({ enabled: false })
      const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
        proxy?: { url?: string }
        remote?: { webRemoteAdmin?: boolean; direct?: { port?: number }; relayMode?: string }
      }
      expect(saved.proxy?.url).toBe('http://127.0.0.1:8123')
      expect(saved.remote?.webRemoteAdmin).toBe(false)
      expect(saved.remote?.direct?.port).toBe(43210)
      expect(saved.remote?.relayMode).toBe('auto')
    } finally {
      await daemon.stop()
    }
  })

  it('recovers unread settings automatically on the periodic retry timer without any RPC trigger', async () => {
    const fixture = await createDaemonFixture()
    const settingsPath = path.join(fixture.dataPath, 'settings.json')
    await mkdir(settingsPath, { recursive: true, mode: 0o700 })

    vi.spyOn(Hosts.prototype, 'start').mockImplementation(() => {})
    vi.spyOn(Hosts.prototype, 'stop').mockResolvedValue()
    const settingsChangedSpy = vi.spyOn(Hosts.prototype, 'settingsChanged')

    const daemon = await startDaemon({
      dataPath: fixture.dataPath,
      controlSocket: fixture.controlSocket,
      version: '0.1.0-test',
      bundleDir: fixture.dataPath,
      env: { XDG_RUNTIME_DIR: fixture.xdgRun, [DIRECT_PORT_ENV]: '43211' },
      debug: false,
      unreadRetryIntervalMs: 40,
    })

    try {
      await rm(settingsPath, { recursive: true, force: true })
      await writeFile(
        settingsPath,
        JSON.stringify({
          version: 1,
          proxy: { mode: 'custom', url: 'http://127.0.0.1:9123', noProxy: '' },
          remote: { direct: { enabled: true, port: 59999 } },
        }),
        'utf8',
      )

      // Periodic recovery broadcasts updated settings without needing any control socket call.
      await vi.waitFor(() => expect(settingsChangedSpy).toHaveBeenCalledTimes(1), {
        timeout: 3_000,
      })

      const status = await callControl(fixture.controlSocket, 'status', undefined, 5000)
      expect(status.settingsWarning).toBeUndefined()
      const proxy = await callControl(fixture.controlSocket, 'proxy.get', undefined, 5000)
      expect(proxy).toMatchObject({ mode: 'custom', url: 'http://127.0.0.1:9123' })
      const direct = await callControl(fixture.controlSocket, 'direct.get', undefined, 5000)
      expect(direct.port).toBe(43211)
    } finally {
      await daemon.stop()
    }
  })
})
