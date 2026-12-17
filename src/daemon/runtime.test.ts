import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DaemonStatus } from './control'
import { controlSocketPath, DATA_ENV } from './paths'
import { stoppedReport } from './report'
import {
  clearRuntimeDaemonRecord,
  readRuntimeDaemonRecord,
  resolveCliDaemonTarget,
  resolvePrivateRuntimeDir,
  resolveServiceInstallTarget,
  RUNTIME_RECORD_FILE,
  RUNTIME_SUBDIR,
  writeRuntimeDaemonRecord,
  type RuntimeDaemonRecord,
} from './runtime'
import type { ServiceDeps, SystemdServiceInspection } from './service'

const describeUnix = describe.skipIf(process.platform === 'win32')

let root = ''
const currentUid = typeof process.getuid === 'function' ? process.getuid() : 1000

function makeStatus(dataPath: string, overrides: Partial<DaemonStatus> = {}): DaemonStatus {
  const idle = { state: 'idle', pid: null, restarts: 0 } as const
  return {
    version: '0.1.83',
    pid: 4242,
    startedAt: 1_700_000_000_000,
    stopping: false,
    dataPath,
    service: true,
    key: { storage: 'file', path: path.join(dataPath, 'remote', 'identity.json'), private: true },
    hosts: { agent: idle, terminal: idle, remote: idle },
    connectedDevices: 0,
    direct: null,
    ...overrides,
  }
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-rt-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describeUnix('Linux runtime daemon pointer', () => {
  it('resolvePrivateRuntimeDir accepts 0700 owned XDG_RUNTIME_DIR and falls back to runtimeRoot/<uid>', async () => {
    const xdgRun = path.join(root, 'xdg-run')
    await mkdir(xdgRun, { mode: 0o700 })
    await chmod(xdgRun, 0o700)

    const resolved = await resolvePrivateRuntimeDir({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: xdgRun },
      uid: currentUid,
      runtimeRoot: path.join(root, 'run-user'),
    })
    expect(resolved).toBe(xdgRun)

    // Non-Linux always returns null.
    expect(
      await resolvePrivateRuntimeDir({
        platform: 'darwin',
        env: { XDG_RUNTIME_DIR: xdgRun },
        uid: currentUid,
      }),
    ).toBeNull()

    // Falls back to runtimeRoot/<uid> when XDG_RUNTIME_DIR is unset.
    const runRoot = path.join(root, 'run-user')
    const userRun = path.join(runRoot, String(currentUid))
    await mkdir(userRun, { recursive: true, mode: 0o700 })
    await chmod(userRun, 0o700)

    expect(
      await resolvePrivateRuntimeDir({
        platform: 'linux',
        env: {},
        uid: currentUid,
        runtimeRoot: runRoot,
      }),
    ).toBe(userRun)
  })

  it('resolvePrivateRuntimeDir rejects symlinks and overly permissive directories and falls back', async () => {
    const worldDir = path.join(root, 'world-run')
    await mkdir(worldDir, { mode: 0o755 })
    await chmod(worldDir, 0o755)

    const targetDir = path.join(root, 'real-run')
    await mkdir(targetDir, { mode: 0o700 })
    await chmod(targetDir, 0o700)
    const linkDir = path.join(root, 'link-run')
    await symlink(targetDir, linkDir)

    const runRoot = path.join(root, 'run-user')
    const userRun = path.join(runRoot, String(currentUid))
    await mkdir(userRun, { recursive: true, mode: 0o700 })
    await chmod(userRun, 0o700)

    // Rejects mode 0755 XDG_RUNTIME_DIR and falls back to 0700 /run/user/<uid>.
    expect(
      await resolvePrivateRuntimeDir({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: worldDir },
        uid: currentUid,
        runtimeRoot: runRoot,
      }),
    ).toBe(userRun)

    // Rejects symlinked XDG_RUNTIME_DIR and falls back to /run/user/<uid>.
    expect(
      await resolvePrivateRuntimeDir({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: linkDir },
        uid: currentUid,
        runtimeRoot: runRoot,
      }),
    ).toBe(userRun)

    // Rejects mismatched uid.
    expect(
      await resolvePrivateRuntimeDir({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: targetDir },
        uid: currentUid + 1,
        runtimeRoot: runRoot,
      }),
    ).toBeNull()
  })

  it('writes, validates, and clears daemon.json with strict permissions and ownership guards', async () => {
    const runtimeDir = path.join(root, 'run')
    await mkdir(runtimeDir, { mode: 0o700 })
    await chmod(runtimeDir, 0o700)
    const data = path.join(root, 'd')
    await mkdir(data, { mode: 0o700 })
    const socket = controlSocketPath(data)!
    const logDir = path.join(root, 'logs')

    const record: RuntimeDaemonRecord = {
      pid: 12345,
      dataPath: data,
      controlSocket: socket,
      logDir,
      service: true,
    }

    // Explicit KETTU_DAEMON_DATA overrides never write to the shared pointer.
    expect(
      await writeRuntimeDaemonRecord({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: runtimeDir, [DATA_ENV]: data },
        uid: currentUid,
        record,
      }),
    ).toBeNull()

    const written = await writeRuntimeDaemonRecord({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: runtimeDir },
      uid: currentUid,
      record,
    })
    expect(written).toBe(path.join(runtimeDir, RUNTIME_SUBDIR, RUNTIME_RECORD_FILE))

    const dirMode = (await stat(path.join(runtimeDir, RUNTIME_SUBDIR))).mode & 0o777
    const fileMode = (await stat(written!)).mode & 0o777
    expect(dirMode).toBe(0o700)
    expect(fileMode).toBe(0o600)

    const loaded = await readRuntimeDaemonRecord({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: runtimeDir },
      uid: currentUid,
    })
    expect(loaded).toEqual(record)

    // Another daemon on a different data folder does not overwrite a live daemon's pointer.
    const otherData = path.join(root, 'd2')
    await mkdir(otherData, { mode: 0o700 })
    const otherRecord: RuntimeDaemonRecord = {
      pid: 99999,
      dataPath: otherData,
      controlSocket: controlSocketPath(otherData)!,
      logDir: path.join(root, 'logs2'),
      service: false,
    }
    expect(
      await writeRuntimeDaemonRecord({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: runtimeDir },
        uid: currentUid,
        record: otherRecord,
        isAlive: async () => true,
      }),
    ).toBeNull()
    expect(
      await readRuntimeDaemonRecord({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: runtimeDir },
        uid: currentUid,
      }),
    ).toEqual(record)

    // clearRuntimeDaemonRecord refuses to delete when pid or socket does not match.
    await clearRuntimeDaemonRecord(written!, { pid: 99999, controlSocket: socket })
    expect(
      await readRuntimeDaemonRecord({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: runtimeDir },
        uid: currentUid,
      }),
    ).toEqual(record)

    // Matching pid and socket removes the pointer cleanly.
    await clearRuntimeDaemonRecord(written!, { pid: 12345, controlSocket: socket })
    await expect(readFile(written!, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects tampered runtime records whose controlSocket does not match dataPath', async () => {
    const runtimeDir = path.join(root, 'run')
    const subdir = path.join(runtimeDir, RUNTIME_SUBDIR)
    await mkdir(runtimeDir, { mode: 0o700 })
    await chmod(runtimeDir, 0o700)
    await mkdir(subdir, { mode: 0o700 })
    await chmod(subdir, 0o700)

    const data = path.join(root, 'd')
    await mkdir(data, { mode: 0o700 })
    const recordFile = path.join(subdir, RUNTIME_RECORD_FILE)
    await writeFile(
      recordFile,
      JSON.stringify({
        pid: 123,
        dataPath: data,
        controlSocket: path.join(root, 'evil.sock'),
        logDir: path.join(root, 'logs'),
        service: true,
      }),
      { mode: 0o600 },
    )

    expect(
      await readRuntimeDaemonRecord({
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: runtimeDir },
        uid: currentUid,
      }),
    ).toBeNull()
  })
})

describeUnix('resolveCliDaemonTarget', () => {
  it('discovers a running daemon via XDG_RUNTIME_DIR/kettu/daemon.json when shell XDG_DATA_HOME differs', async () => {
    const home = path.join(root, 'h')
    const dotfilesData = path.join(root, 'dot-data')
    const serviceData = path.join(home, '.local', 'share', 'kettu')
    const serviceLogs = path.join(home, '.local', 'state', 'kettu', 'logs')
    const runRoot = path.join(root, 'ru')
    const userRun = path.join(runRoot, String(currentUid))
    await mkdir(serviceData, { recursive: true, mode: 0o700 })
    await mkdir(userRun, { recursive: true, mode: 0o700 })
    await chmod(userRun, 0o700)

    const serviceSocket = controlSocketPath(serviceData)!
    await writeRuntimeDaemonRecord({
      platform: 'linux',
      env: {},
      uid: currentUid,
      runtimeRoot: runRoot,
      record: {
        pid: 5001,
        dataPath: serviceData,
        controlSocket: serviceSocket,
        logDir: serviceLogs,
        service: true,
      },
    })

    const status = makeStatus(serviceData, { pid: 5001 })
    const probed: string[] = []
    let inspected = false
    const target = await resolveCliDaemonTarget({
      platform: 'linux',
      home,
      // Non-interactive SSH shell: XDG_DATA_HOME points to dotfiles, XDG_RUNTIME_DIR omitted.
      env: { XDG_DATA_HOME: dotfilesData, XDG_STATE_HOME: path.join(root, 'dot-state') },
      cwd: home,
      uid: currentUid,
      runtimeRoot: runRoot,
      probeControl: async (sock) => {
        probed.push(sock)
        return sock === serviceSocket ? status : null
      },
      inspectService: async () => {
        inspected = true
        return null
      },
    })

    expect(target.dataPath).toBe(serviceData)
    expect(target.controlSocket).toBe(serviceSocket)
    expect(target.logDir).toBe(serviceLogs)
    expect(target.running).toEqual(status)
    expect(target.redirected).toBe(true)
    expect(target.activeSystemdService).toBeNull()
    expect(inspected).toBe(false)
    expect(probed).toEqual([controlSocketPath(path.join(dotfilesData, 'kettu'))!, serviceSocket])
  })

  it('uses logDir from daemon.json when shell XDG_DATA_HOME matches but XDG_STATE_HOME differs', async () => {
    const home = path.join(root, 'h')
    const serviceData = path.join(home, '.local', 'share', 'kettu')
    const serviceLogs = path.join(home, '.local', 'state', 'kettu', 'logs')
    const runtimeDir = path.join(root, 'run')
    await mkdir(serviceData, { recursive: true, mode: 0o700 })
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 })
    await chmod(runtimeDir, 0o700)

    const serviceSocket = controlSocketPath(serviceData)!
    await writeRuntimeDaemonRecord({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: runtimeDir },
      uid: currentUid,
      record: {
        pid: 6001,
        dataPath: serviceData,
        controlSocket: serviceSocket,
        logDir: serviceLogs,
        service: true,
      },
    })

    const status = makeStatus(serviceData, { pid: 6001 })
    const target = await resolveCliDaemonTarget({
      platform: 'linux',
      home,
      env: { XDG_RUNTIME_DIR: runtimeDir, XDG_STATE_HOME: path.join(root, 'dot-state') },
      cwd: home,
      uid: currentUid,
      probeControl: async (sock) => (sock === serviceSocket ? status : null),
    })

    expect(target.dataPath).toBe(serviceData)
    expect(target.logDir).toBe(serviceLogs)
    expect(target.running).toEqual(status)
  })

  it('falls back to ~/.local/share/kettu for older running daemons without daemon.json', async () => {
    const home = path.join(root, 'h')
    const dotfilesData = path.join(root, 'dot-data')
    const defaultData = path.join(home, '.local', 'share', 'kettu')
    const defaultSocket = controlSocketPath(defaultData)!
    const status = makeStatus(defaultData, { version: '0.1.82', pid: 7001 })

    const target = await resolveCliDaemonTarget({
      platform: 'linux',
      home,
      env: { XDG_DATA_HOME: dotfilesData },
      cwd: home,
      uid: currentUid,
      runtimeRoot: path.join(root, 'missing-run'),
      probeControl: async (sock) => (sock === defaultSocket ? status : null),
    })

    expect(target.dataPath).toBe(defaultData)
    expect(target.controlSocket).toBe(defaultSocket)
    expect(target.logDir).toBe(path.join(home, '.local', 'state', 'kettu', 'logs'))
    expect(target.running).toEqual(status)
    expect(target.redirected).toBe(true)
  })

  it('falls back to systemd manager and unit Environment when daemon runs in a custom manager XDG_DATA_HOME', async () => {
    const home = path.join(root, 'h')
    const mgrXdgData = path.join(root, 'mgr-d')
    const mgrData = path.join(mgrXdgData, 'kettu')
    const mgrSocket = controlSocketPath(mgrData)!
    const status = makeStatus(mgrData, { pid: 8001 })

    const inspection: SystemdServiceInspection = {
      managerEnv: { HOME: home, XDG_DATA_HOME: mgrXdgData },
      installed: true,
      activeState: 'active',
      subState: 'running',
      mainPid: 8001,
      fragmentPath: path.join(home, '.config', 'systemd', 'user', 'kettu.service'),
      unitEnv: { KETTU_DAEMON_SERVICE: '1' },
    }

    const target = await resolveCliDaemonTarget({
      platform: 'linux',
      home,
      env: {},
      cwd: home,
      uid: currentUid,
      runtimeRoot: path.join(root, 'missing-run'),
      probeControl: async (sock) => (sock === mgrSocket ? status : null),
      inspectService: async () => inspection,
    })

    expect(target.dataPath).toBe(mgrData)
    expect(target.controlSocket).toBe(mgrSocket)
    expect(target.running).toEqual(status)
    expect(target.redirected).toBe(true)
    expect(target.activeSystemdService).toBeNull()
  })

  it('reports activeSystemdService and targets the installed service folder when kettu.service is active but unreachable', async () => {
    const home = path.join(root, 'h')
    const dotfilesData = path.join(root, 'dot-data')
    const inspection: SystemdServiceInspection = {
      managerEnv: { HOME: home },
      installed: true,
      activeState: 'active',
      subState: 'running',
      mainPid: 9123,
      fragmentPath: path.join(home, '.config', 'systemd', 'user', 'kettu.service'),
      unitEnv: { KETTU_DAEMON_SERVICE: '1' },
    }

    const target = await resolveCliDaemonTarget({
      platform: 'linux',
      home,
      env: { XDG_DATA_HOME: dotfilesData },
      cwd: home,
      uid: currentUid,
      runtimeRoot: path.join(root, 'missing-run'),
      probeControl: async () => null,
      inspectService: async () => inspection,
    })

    expect(target.dataPath).toBe(path.join(home, '.local', 'share', 'kettu'))
    expect(target.logDir).toBe(path.join(home, '.local', 'state', 'kettu', 'logs'))
    expect(target.running).toBeNull()
    expect(target.redirected).toBe(true)
    expect(target.activeSystemdService).toEqual({
      activeState: 'active',
      subState: 'running',
      mainPid: 9123,
    })

    const text = stoppedReport(
      '0.1.83',
      target.dataPath,
      'not signed in',
      target.activeSystemdService,
    )
    expect(text).toContain('Systemd service: kettu.service is active (running), pid 9123')
    expect(text).toContain('rather than reinstalling the service')
  })

  it('never redirects when KETTU_DAEMON_DATA is explicitly set or on macOS', async () => {
    const home = path.join(root, 'h')
    const custom = path.join(root, 'isolated')
    let probed = false
    const linuxExplicit = await resolveCliDaemonTarget({
      platform: 'linux',
      home,
      env: { [DATA_ENV]: custom },
      cwd: home,
      uid: currentUid,
      probeControl: async () => {
        probed = true
        return makeStatus(path.join(home, '.local', 'share', 'kettu'))
      },
    })
    expect(probed).toBe(false)
    expect(linuxExplicit.dataPath).toBe(custom)
    expect(linuxExplicit.running).toBeUndefined()
    expect(linuxExplicit.redirected).toBe(false)

    const macTarget = await resolveCliDaemonTarget({
      platform: 'darwin',
      home,
      env: { XDG_DATA_HOME: path.join(root, 'ignored') },
      cwd: home,
      uid: currentUid,
      probeControl: async () => {
        probed = true
        return null
      },
    })
    expect(probed).toBe(false)
    expect(macTarget.dataPath).toBe(
      path.join(home, 'Library', 'Application Support', 'Kettu Daemon'),
    )
    expect(macTarget.running).toBeUndefined()
  })

  it('discovers the running daemon even when the shell XDG_DATA_HOME path is too long for a Unix socket', async () => {
    const home = path.join(root, 'h')
    const longXdg = path.join(root, 'a'.repeat(95))
    const defaultData = path.join(home, '.local', 'share', 'kettu')
    const defaultSocket = controlSocketPath(defaultData)!
    const status = makeStatus(defaultData, { pid: 9555 })

    expect(controlSocketPath(path.join(longXdg, 'kettu'))).toBeNull()

    const target = await resolveCliDaemonTarget({
      platform: 'linux',
      home,
      env: { XDG_DATA_HOME: longXdg },
      cwd: home,
      uid: currentUid,
      runtimeRoot: path.join(root, 'missing-run'),
      probeControl: async (sock) => (sock === defaultSocket ? status : null),
    })

    expect(target.dataPath).toBe(defaultData)
    expect(target.controlSocket).toBe(defaultSocket)
    expect(target.running).toEqual(status)
  })
})

describeUnix('resolveServiceInstallTarget', () => {
  const dummyService = (home: string, env: NodeJS.ProcessEnv): ServiceDeps => ({
    platform: 'linux',
    home,
    env,
    uid: currentUid,
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  })

  it('resolves the systemd user manager data folder on Linux when KETTU_DAEMON_DATA is unset', async () => {
    const home = path.join(root, 'h')
    const dotfilesData = path.join(root, 'dot-data')

    // Manager has no XDG_DATA_HOME -> resolves ~/.local/share/kettu despite shell XDG_DATA_HOME.
    const defaultTarget = await resolveServiceInstallTarget({
      platform: 'linux',
      home,
      env: { XDG_DATA_HOME: dotfilesData },
      cwd: home,
      service: dummyService(home, { XDG_DATA_HOME: dotfilesData }),
      getManagerEnv: async () => ({ HOME: home, PATH: '/usr/bin' }),
    })
    expect(defaultTarget.dataPath).toBe(path.join(home, '.local', 'share', 'kettu'))

    // Manager has its own XDG_DATA_HOME -> uses that path.
    const mgrDataHome = path.join(root, 'mgr-share')
    const customMgrTarget = await resolveServiceInstallTarget({
      platform: 'linux',
      home,
      env: { XDG_DATA_HOME: dotfilesData },
      cwd: home,
      service: dummyService(home, { XDG_DATA_HOME: dotfilesData }),
      getManagerEnv: async () => ({ HOME: home, XDG_DATA_HOME: mgrDataHome }),
    })
    expect(customMgrTarget.dataPath).toBe(path.join(mgrDataHome, 'kettu'))

    // Explicit KETTU_DAEMON_DATA always wins.
    const explicitData = path.join(root, 'explicit')
    const explicitTarget = await resolveServiceInstallTarget({
      platform: 'linux',
      home,
      env: { [DATA_ENV]: explicitData, XDG_DATA_HOME: dotfilesData },
      cwd: home,
      service: dummyService(home, { [DATA_ENV]: explicitData }),
      getManagerEnv: async () => ({ HOME: home }),
    })
    expect(explicitTarget.dataPath).toBe(explicitData)
  })

  it('stoppedReport keeps its original output when no active systemd service hint is passed', () => {
    const report = stoppedReport('0.1.83', '/home/alice/.local/share/kettu', 'not signed in')
    expect(report).toBe(
      'Kettu daemon is not running\n' +
        'Version:     0.1.83\n' +
        'Data folder: /home/alice/.local/share/kettu\n' +
        'Account:     not signed in\n',
    )
  })
})
