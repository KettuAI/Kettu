import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { logPath } from './paths'
import {
  inspectSystemdService,
  installService,
  isServiceInstalled,
  LAUNCH_AGENT_LABEL,
  LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS,
  LAUNCHD_EXIT_TIMEOUT_S,
  launchAgent,
  parseSystemdEnvironment,
  parseSystemdUnitDir,
  parseSystemdUnitEnvironment,
  resolveServiceFile,
  restartService,
  runTool,
  SERVICE_STOP_TIMEOUT_MS,
  serviceFile,
  ServiceError,
  SYSTEMD_STOP_TIMEOUT_S,
  SYSTEMD_UNIT,
  systemdUnit,
  systemdUserEnv,
  uninstallService,
  type CommandResult,
  type RunToolOptions,
  type ServiceCommand,
  type ServiceDeps,
} from './service'

// Unix sockets and systemd user directories do not apply on Windows, where the daemon does not run.
const describeUnix = describe.skipIf(process.platform === 'win32')

interface RecordedCall {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

const OK: CommandResult = { code: 0, stdout: '', stderr: '' }
const BUS_ERR: CommandResult = {
  code: 1,
  stdout: '',
  stderr: 'Failed to connect to bus: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined\n',
}

const COMMAND: ServiceCommand = {
  program: '/home/alice/.local/share/kettu/versions/0.1.47/bin/node',
  args: ['/home/alice/.local/share/kettu/versions/0.1.47/daemon/main.cjs', 'run'],
  env: { KETTU_DAEMON_SERVICE: '1' },
}

let root = ''
let servers: net.Server[] = []

async function listenSocket(socketPath: string): Promise<void> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolve()
    })
  })
  servers.push(server)
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-svc-'))
  servers = []
})

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
  await rm(root, { recursive: true, force: true })
})

function makeDeps(
  overrides: Partial<ServiceDeps> = {},
  handler?: (call: RecordedCall) => CommandResult | Promise<CommandResult>,
) {
  const calls: RecordedCall[] = []
  const dir = overrides.dir ?? path.join(root, 'systemd-user')
  const runtimeRoot = overrides.runtimeRoot ?? path.join(root, 'run-user')
  const lingerDir = overrides.lingerDir ?? path.join(root, 'linger')
  const deps: ServiceDeps = {
    platform: 'linux',
    home: path.join(root, 'home'),
    env: { PATH: '/usr/bin:/bin' },
    uid: 1000,
    username: 'alice',
    dir,
    runtimeRoot,
    lingerDir,
    run: async (command, args, options?: RunToolOptions) => {
      const call: RecordedCall = {
        command,
        args,
        env: options?.env,
        timeoutMs: options?.timeoutMs,
      }
      calls.push(call)
      return handler ? handler(call) : OK
    },
    ...overrides,
  }
  return { deps, calls, dir, runtimeRoot, lingerDir }
}

describeUnix('systemdUserEnv', () => {
  it('derives XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS when unset and paths exist', async () => {
    const { deps, runtimeRoot } = makeDeps({
      env: { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '  ' },
    })
    const userRuntime = path.join(runtimeRoot, '1000')
    await mkdir(userRuntime, { recursive: true })
    const bus = path.join(userRuntime, 'bus')
    await listenSocket(bus)

    const env = await systemdUserEnv(deps)
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.XDG_RUNTIME_DIR).toBe(userRuntime)
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${bus}`)
  })

  it('derives only XDG_RUNTIME_DIR when the runtime folder has no bus socket', async () => {
    const { deps, runtimeRoot } = makeDeps()
    const userRuntime = path.join(runtimeRoot, '1000')
    await mkdir(userRuntime, { recursive: true })
    // A regular file named bus is not a Unix domain socket.
    await writeFile(path.join(userRuntime, 'bus'), 'not-a-socket')

    const env = await systemdUserEnv(deps)
    expect(env.XDG_RUNTIME_DIR).toBe(userRuntime)
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()
  })

  it('derives DBUS_SESSION_BUS_ADDRESS from an existing XDG_RUNTIME_DIR', async () => {
    const customRuntime = path.join(root, 'custom-run')
    await mkdir(customRuntime, { recursive: true })
    const bus = path.join(customRuntime, 'bus')
    await listenSocket(bus)
    const { deps } = makeDeps({ env: { XDG_RUNTIME_DIR: customRuntime } })

    const env = await systemdUserEnv(deps)
    expect(env.XDG_RUNTIME_DIR).toBe(customRuntime)
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${bus}`)
  })

  it('preserves caller-provided XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS', async () => {
    const { deps, runtimeRoot } = makeDeps({
      env: {
        XDG_RUNTIME_DIR: '/custom/runtime',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/custom/bus',
      },
    })
    const userRuntime = path.join(runtimeRoot, '1000')
    await mkdir(userRuntime, { recursive: true })
    await listenSocket(path.join(userRuntime, 'bus'))

    const env = await systemdUserEnv(deps)
    expect(env.XDG_RUNTIME_DIR).toBe('/custom/runtime')
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/custom/bus')
  })

  it('leaves both variables unset when the runtime directory does not exist', async () => {
    const { deps } = makeDeps()
    const env = await systemdUserEnv(deps)
    expect(env.XDG_RUNTIME_DIR).toBeUndefined()
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()
  })

  it('supports uid 0 when /run/user/0 exists', async () => {
    const { deps, runtimeRoot } = makeDeps({ uid: 0 })
    const rootRuntime = path.join(runtimeRoot, '0')
    await mkdir(rootRuntime, { recursive: true })
    const bus = path.join(rootRuntime, 'bus')
    await listenSocket(bus)

    const env = await systemdUserEnv(deps)
    expect(env.XDG_RUNTIME_DIR).toBe(rootRuntime)
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${bus}`)
  })
})

describeUnix('Linux systemd service operations', () => {
  it('installService injects derived runtime and D-Bus env into every systemctl --user call', async () => {
    const { deps, calls, runtimeRoot } = makeDeps({ env: { PATH: '/usr/bin:/bin' } })
    const userRuntime = path.join(runtimeRoot, '1000')
    await mkdir(userRuntime, { recursive: true })
    const bus = path.join(userRuntime, 'bus')
    await listenSocket(bus)

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.file).toBe(serviceFile(deps))
    expect(installed.warning).toBeNull()

    const systemctlCalls = calls.filter((call) => call.command === 'systemctl')
    expect(systemctlCalls.map((call) => call.args)).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', SYSTEMD_UNIT],
      ['--user', 'restart', SYSTEMD_UNIT],
    ])
    for (const call of systemctlCalls) {
      expect(call.env?.XDG_RUNTIME_DIR).toBe(userRuntime)
      expect(call.env?.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${bus}`)
    }
  })

  it('installService falls back to --machine=<user>@.host when the local user bus fails', async () => {
    const { deps, calls } = makeDeps(
      { env: { USER: 'alice' }, username: undefined },
      ({ command, args }) => {
        if (command === 'systemctl' && !args[0]?.startsWith('--machine=')) {
          return {
            code: 1,
            stdout: '',
            stderr: 'Failed to connect to user scope bus via local transport: No medium found\n',
          }
        }
        return OK
      },
    )

    await installService(deps, COMMAND, path.join(root, 'data'))
    const systemctlArgs = calls
      .filter((call) => call.command === 'systemctl')
      .map((call) => call.args)
    expect(systemctlArgs).toEqual([
      ['--user', 'daemon-reload'],
      ['--machine=alice@.host', '--user', 'daemon-reload'],
      ['--machine=alice@.host', '--user', 'enable', SYSTEMD_UNIT],
      ['--machine=alice@.host', '--user', 'restart', SYSTEMD_UNIT],
    ])
  })

  it('installService restores the previous unit file and surfaces a clear error when systemctl fails', async () => {
    const { deps, calls } = makeDeps({}, ({ command, args }) => {
      if (command === 'systemctl' && args[0]?.startsWith('--machine=')) {
        return { code: 1, stdout: '', stderr: 'Failed to connect to bus: Host is down\n' }
      }
      if (command === 'systemctl') return BUS_ERR
      return OK
    })
    const unit = serviceFile(deps)
    const oldContent = '[Unit]\nDescription=Old Kettu daemon\n'
    await mkdir(path.dirname(unit), { recursive: true })
    await writeFile(unit, oldContent)

    const error = await installService(deps, COMMAND, path.join(root, 'data')).catch(
      (err: unknown) => err,
    )
    expect(error).toBeInstanceOf(ServiceError)
    expect((error as Error).message).toContain('systemctl --user daemon-reload failed with 1')
    expect((error as Error).message).toContain('--machine=alice@.host also failed')
    expect((error as Error).message).toContain('sudo loginctl enable-linger alice')
    expect(await readFile(unit, 'utf8')).toBe(oldContent)
    // daemon-reload never succeeded, so no extra rollback daemon-reload is run.
    expect(calls.filter((call) => call.command === 'systemctl')).toHaveLength(2)
  })

  it('installService restores and reloads the previous unit when restart fails after daemon-reload', async () => {
    const { deps, calls } = makeDeps({}, ({ command, args }) => {
      if (command === 'systemctl' && args.includes('restart')) {
        return { code: 1, stdout: '', stderr: 'Job for kettu.service failed.\n' }
      }
      return OK
    })
    const unit = serviceFile(deps)
    const oldContent = '[Unit]\nDescription=Previous Kettu daemon\n'
    await mkdir(path.dirname(unit), { recursive: true })
    await writeFile(unit, oldContent)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toThrow(
      /systemctl --user restart kettu\.service failed with 1: Job for kettu\.service failed/,
    )
    expect(await readFile(unit, 'utf8')).toBe(oldContent)
    // Non-bus failure must not try --machine, and rollback reloads the restored unit.
    expect(calls.map((call) => [call.command, ...call.args])).toEqual([
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', SYSTEMD_UNIT],
      ['systemctl', '--user', 'restart', SYSTEMD_UNIT],
      ['systemctl', '--user', 'daemon-reload'],
    ])
  })

  it('installService removes the newly written unit file when a fresh install fails systemctl', async () => {
    const { deps } = makeDeps({}, ({ command }) => (command === 'systemctl' ? BUS_ERR : OK))
    const unit = serviceFile(deps)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toBeInstanceOf(
      ServiceError,
    )
    await expect(readFile(unit, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('restartService propagates derived env, falls back to --machine, and fails loudly on error', async () => {
    const { deps, calls, runtimeRoot } = makeDeps()
    const userRuntime = path.join(runtimeRoot, '1000')
    await mkdir(userRuntime, { recursive: true })
    const bus = path.join(userRuntime, 'bus')
    await listenSocket(bus)
    const unit = serviceFile(deps)
    await mkdir(path.dirname(unit), { recursive: true })
    await writeFile(unit, '[Unit]\n')

    expect(await restartService(deps)).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toEqual(['--user', 'restart', SYSTEMD_UNIT])
    expect(calls[0]?.env?.XDG_RUNTIME_DIR).toBe(userRuntime)
    expect(calls[0]?.env?.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${bus}`)

    const failing = makeDeps({ dir: deps.dir }, ({ command }) =>
      command === 'systemctl' ? BUS_ERR : OK,
    )
    await expect(restartService(failing.deps)).rejects.toThrow(
      /systemctl --user restart kettu\.service failed with 1/,
    )
    expect(failing.calls.map((call) => call.args)).toEqual([
      ['--user', 'restart', SYSTEMD_UNIT],
      ['--machine=alice@.host', '--user', 'restart', SYSTEMD_UNIT],
    ])
  })

  it('uninstallService propagates derived env, supports --machine fallback, and keeps unit on failure', async () => {
    const { deps, calls, runtimeRoot } = makeDeps({}, ({ command, args }) => {
      if (command === 'systemctl' && !args[0]?.startsWith('--machine=')) return BUS_ERR
      return OK
    })
    const userRuntime = path.join(runtimeRoot, '1000')
    await mkdir(userRuntime, { recursive: true })
    const bus = path.join(userRuntime, 'bus')
    await listenSocket(bus)
    const unit = serviceFile(deps)
    await mkdir(path.dirname(unit), { recursive: true })
    await writeFile(unit, '[Unit]\n')

    expect(await uninstallService(deps)).toBe(true)
    expect(calls.map((call) => call.args)).toEqual([
      ['--user', 'disable', '--now', SYSTEMD_UNIT],
      ['--machine=alice@.host', '--user', 'disable', '--now', SYSTEMD_UNIT],
      ['--machine=alice@.host', '--user', 'daemon-reload'],
    ])
    for (const call of calls) {
      expect(call.env?.XDG_RUNTIME_DIR).toBe(userRuntime)
      expect(call.env?.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${bus}`)
    }
    await expect(readFile(unit, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    // When disable fails, the unit file must remain on disk and an error must be thrown.
    await writeFile(unit, '[Unit]\n')
    const failDisable = makeDeps({ dir: deps.dir }, ({ command }) =>
      command === 'systemctl' ? BUS_ERR : OK,
    )
    await expect(uninstallService(failDisable.deps)).rejects.toBeInstanceOf(ServiceError)
    expect(await readFile(unit, 'utf8')).toBe('[Unit]\n')
  })

  it('systemdUnit configures OOMPolicy=continue and an explicit TimeoutStopSec inside [Service]', () => {
    const unit = systemdUnit(COMMAND)
    const serviceSectionMatch = /\[Service\]\n([\s\S]*?)\n\[Install\]/.exec(unit)
    expect(serviceSectionMatch).not.toBeNull()
    const serviceLines = serviceSectionMatch![1]!.split('\n')

    expect(serviceLines).toContain('Restart=always')
    expect(serviceLines).toContain('KillMode=mixed')
    expect(serviceLines).toContain('OOMPolicy=continue')
    expect(serviceLines).toContain(`TimeoutStopSec=${SYSTEMD_STOP_TIMEOUT_S}s`)
    expect(SERVICE_STOP_TIMEOUT_MS).toBeGreaterThan(SYSTEMD_STOP_TIMEOUT_S * 1000)
    // Also exceeds systemd's 90s default in case an older unit or drop-in overrides TimeoutStopSec.
    expect(SERVICE_STOP_TIMEOUT_MS).toBeGreaterThan(90_000)
  })

  it('installService rewrites legacy kettu.service units with OOMPolicy=continue before daemon-reload and restart', async () => {
    const legacyCommand: ServiceCommand = {
      program: '/home/alice/.local/share/kettu/versions/0.1.84/bin/node',
      args: ['/home/alice/.local/share/kettu/versions/0.1.84/daemon/main.cjs', 'run'],
      env: { KETTU_DAEMON_SERVICE: '1', KETTU_DAEMON_DATA: '/srv/kettu data' },
    }
    const upgradedCommand: ServiceCommand = {
      program: '/home/alice/.local/share/kettu/versions/0.1.86/bin/node',
      args: ['/home/alice/.local/share/kettu/versions/0.1.86/daemon/main.cjs', 'run'],
      env: { KETTU_DAEMON_SERVICE: '1', KETTU_DAEMON_DATA: '/srv/kettu data' },
    }
    const legacyUnit = `[Unit]
Description=Kettu daemon
Documentation=https://github.com/KettuAI/Kettu

[Service]
Type=simple
ExecStart="${legacyCommand.program}" "${legacyCommand.args[0]}" "run"
Environment="KETTU_DAEMON_SERVICE=1" "KETTU_DAEMON_DATA=/srv/kettu data"
Restart=always
RestartSec=2
KillMode=mixed
TimeoutStopSec=${SYSTEMD_STOP_TIMEOUT_S}s

[Install]
WantedBy=default.target
`

    let unitAtDaemonReload = ''
    let unitFile = ''
    const { deps, calls } = makeDeps({}, async ({ command, args }) => {
      if (command === 'systemctl' && args.includes('daemon-reload')) {
        unitAtDaemonReload = await readFile(unitFile, 'utf8')
      }
      return OK
    })
    unitFile = serviceFile(deps)
    await mkdir(path.dirname(unitFile), { recursive: true })
    await writeFile(unitFile, legacyUnit)

    const installed = await installService(deps, upgradedCommand, path.join(root, 'data'))
    expect(installed.file).toBe(unitFile)
    expect(installed.warning).toBeNull()

    const expectedUnit = systemdUnit(upgradedCommand)
    expect(unitAtDaemonReload).toBe(expectedUnit)
    expect(await readFile(unitFile, 'utf8')).toBe(expectedUnit)
    expect(expectedUnit).toContain('OOMPolicy=continue')
    expect(expectedUnit).toContain(upgradedCommand.program)
    expect(expectedUnit).toContain('KETTU_DAEMON_DATA=/srv/kettu data')
    expect(calls.filter((call) => call.command === 'systemctl').map((call) => call.args)).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', SYSTEMD_UNIT],
      ['--user', 'restart', SYSTEMD_UNIT],
    ])

    // Re-running installService with the same binary over a legacy unit also rewrites and reloads it.
    calls.length = 0
    unitAtDaemonReload = ''
    await writeFile(unitFile, legacyUnit)
    await installService(deps, legacyCommand, path.join(root, 'data'))
    const expectedSameVersionUnit = systemdUnit(legacyCommand)
    expect(unitAtDaemonReload).toBe(expectedSameVersionUnit)
    expect(await readFile(unitFile, 'utf8')).toBe(expectedSameVersionUnit)
    expect(expectedSameVersionUnit).toContain('OOMPolicy=continue')
    expect(calls.filter((call) => call.command === 'systemctl').map((call) => call.args)).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', SYSTEMD_UNIT],
      ['--user', 'restart', SYSTEMD_UNIT],
    ])
  })

  it('passes SERVICE_STOP_TIMEOUT_MS to systemctl restart and disable --now calls', async () => {
    const { deps, calls } = makeDeps()
    await installService(deps, COMMAND, path.join(root, 'data'))
    const installRestart = calls.find(
      (call) => call.command === 'systemctl' && call.args.includes('restart'),
    )
    const installReload = calls.find(
      (call) => call.command === 'systemctl' && call.args.includes('daemon-reload'),
    )
    expect(installRestart?.timeoutMs).toBe(SERVICE_STOP_TIMEOUT_MS)
    expect(installReload?.timeoutMs).toBeUndefined()

    calls.length = 0
    await restartService(deps)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toEqual(['--user', 'restart', SYSTEMD_UNIT])
    expect(calls[0]?.timeoutMs).toBe(SERVICE_STOP_TIMEOUT_MS)

    calls.length = 0
    await uninstallService(deps)
    const disableCall = calls.find(
      (call) => call.command === 'systemctl' && call.args.includes('disable'),
    )
    expect(disableCall?.args).toEqual(['--user', 'disable', '--now', SYSTEMD_UNIT])
    expect(disableCall?.timeoutMs).toBe(SERVICE_STOP_TIMEOUT_MS)
  })

  it('surfaces timeout and signal failures clearly without misreporting exit code 127 or retrying --machine', async () => {
    const timedOut = makeDeps({}, ({ command, args }) => {
      if (command === 'systemctl' && args.includes('restart')) {
        return {
          code: null,
          stdout: '',
          stderr: '',
          signal: 'SIGTERM',
          timedOut: true,
          timeoutMs: SERVICE_STOP_TIMEOUT_MS,
        }
      }
      return OK
    })
    const unit = serviceFile(timedOut.deps)
    await mkdir(path.dirname(unit), { recursive: true })
    await writeFile(unit, '[Unit]\nDescription=Existing\n')

    const timeoutErr = await installService(timedOut.deps, COMMAND, path.join(root, 'data')).catch(
      (err: unknown) => err,
    )
    expect(timeoutErr).toBeInstanceOf(ServiceError)
    expect((timeoutErr as Error).message).toBe(
      `systemctl --user restart ${SYSTEMD_UNIT} timed out after ${SERVICE_STOP_TIMEOUT_MS / 1000}s`,
    )
    expect((timeoutErr as Error).message).not.toContain('127')
    expect(
      timedOut.calls.some((call) => call.args.some((arg) => arg.startsWith('--machine='))),
    ).toBe(false)

    const signaled = makeDeps({ dir: timedOut.deps.dir }, ({ command, args }) => {
      if (command === 'systemctl' && args.includes('restart')) {
        return {
          code: null,
          stdout: '',
          stderr: '',
          signal: 'SIGKILL',
        }
      }
      return OK
    })
    const signalErr = await restartService(signaled.deps).catch((err: unknown) => err)
    expect(signalErr).toBeInstanceOf(ServiceError)
    expect((signalErr as Error).message).toBe(
      `systemctl --user restart ${SYSTEMD_UNIT} terminated by signal SIGKILL`,
    )
    expect((signalErr as Error).message).not.toContain('127')
    expect(signaled.calls).toHaveLength(1)
  })

  it('installService skips loginctl enable-linger when loginctl show-user reports linger is enabled', async () => {
    const { deps, calls } = makeDeps({}, ({ command, args }) => {
      if (
        command === 'loginctl' &&
        args[0] === 'show-user' &&
        args[1] === 'alice' &&
        args[2] === '-p' &&
        args[3] === 'Linger' &&
        args[4] === '--value'
      ) {
        return { code: 0, stdout: 'yes\n', stderr: '' }
      }
      if (command === 'loginctl' && args[0] === 'enable-linger') {
        return { code: 1, stdout: '', stderr: 'Should not have been called\n' }
      }
      return OK
    })

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.warning).toBeNull()
    expect(calls.filter((call) => call.command === 'loginctl').map((call) => call.args)).toEqual([
      ['show-user', 'alice', '-p', 'Linger', '--value'],
    ])
  })

  it('installService skips loginctl enable-linger when the linger marker file exists and show-user fails', async () => {
    const { deps, calls, lingerDir } = makeDeps({}, ({ command, args }) => {
      if (command === 'loginctl' && args[0] === 'show-user') {
        return { code: 1, stdout: '', stderr: 'User alice not logged in or lingering\n' }
      }
      if (command === 'loginctl' && args[0] === 'enable-linger') {
        return {
          code: 1,
          stdout: '',
          stderr: 'Could not enable linger: No such device or address\n',
        }
      }
      return OK
    })
    await mkdir(lingerDir, { recursive: true })
    await writeFile(path.join(lingerDir, 'alice'), '')

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.warning).toBeNull()
    expect(calls.filter((call) => call.command === 'loginctl').map((call) => call.args)).toEqual([
      ['show-user', 'alice', '-p', 'Linger', '--value'],
    ])
  })

  it('installService passes the resolved username to loginctl enable-linger in non-systemd cgroups', async () => {
    const { deps, calls } = makeDeps({}, ({ command, args }) => {
      if (command === 'loginctl' && args[0] === 'show-user') {
        return { code: 1, stdout: '', stderr: 'User alice not logged in or lingering\n' }
      }
      // Simulate WSL2 / non-systemd cgroup: argumentless enable-linger fails while explicit user succeeds.
      if (command === 'loginctl' && args.length === 1 && args[0] === 'enable-linger') {
        return {
          code: 1,
          stdout: '',
          stderr: 'Could not enable linger: No such device or address\n',
        }
      }
      return OK
    })

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.warning).toBeNull()
    expect(calls.filter((call) => call.command === 'loginctl').map((call) => call.args)).toEqual([
      ['show-user', 'alice', '-p', 'Linger', '--value'],
      ['enable-linger', 'alice'],
    ])

    // Also resolve username from env.LOGNAME when username and env.USER are unset or blank.
    const fromEnv = makeDeps(
      { username: undefined, env: { USER: '  ', LOGNAME: ' bob ' } },
      ({ command, args }) => {
        if (command === 'loginctl' && args[0] === 'show-user') {
          return { code: 0, stdout: 'no\n', stderr: '' }
        }
        return OK
      },
    )
    const installedFromEnv = await installService(fromEnv.deps, COMMAND, path.join(root, 'data'))
    expect(installedFromEnv.warning).toBeNull()
    expect(
      fromEnv.calls.filter((call) => call.command === 'loginctl').map((call) => call.args),
    ).toEqual([
      ['show-user', 'bob', '-p', 'Linger', '--value'],
      ['enable-linger', 'bob'],
    ])
  })

  it('installService falls back to argumentless loginctl enable-linger when no username is known', async () => {
    const okCase = makeDeps({ username: undefined, env: { USER: '  ', LOGNAME: '' } })
    const installedOk = await installService(okCase.deps, COMMAND, path.join(root, 'data'))
    expect(installedOk.warning).toBeNull()
    expect(
      okCase.calls.filter((call) => call.command === 'loginctl').map((call) => call.args),
    ).toEqual([['enable-linger']])

    const failCase = makeDeps({ username: undefined, env: {} }, ({ command, args }) => {
      if (command === 'loginctl' && args[0] === 'enable-linger') {
        return {
          code: 1,
          stdout: '',
          stderr: 'Could not enable linger: No such device or address\n',
        }
      }
      return OK
    })
    const installedFail = await installService(failCase.deps, COMMAND, path.join(root, 'data'))
    expect(installedFail.warning).toContain(
      'loginctl enable-linger failed with 1: Could not enable linger: No such device or address',
    )
    expect(installedFail.warning).toContain('sudo loginctl enable-linger $USER')
    expect(
      failCase.calls.filter((call) => call.command === 'loginctl').map((call) => call.args),
    ).toEqual([['enable-linger']])
  })

  it('installService returns a clear warning when loginctl enable-linger <user> fails', async () => {
    const { deps, calls } = makeDeps({}, ({ command, args }) => {
      if (command === 'loginctl' && args[0] === 'show-user') {
        return { code: 0, stdout: 'no\n', stderr: '' }
      }
      if (command === 'loginctl' && args[0] === 'enable-linger') {
        return { code: 1, stdout: '', stderr: 'Could not enable linger: Access denied\n' }
      }
      return OK
    })

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.warning).toBe(
      'loginctl enable-linger alice failed with 1: Could not enable linger: Access denied\n' +
        'The service stops when you log out until linger is on: sudo loginctl enable-linger alice',
    )
    expect(calls.filter((call) => call.command === 'loginctl').map((call) => call.args)).toEqual([
      ['show-user', 'alice', '-p', 'Linger', '--value'],
      ['enable-linger', 'alice'],
    ])
  })

  it('installService writes the unit file to the systemd user manager UnitPath when shell XDG_CONFIG_HOME differs', async () => {
    const home = path.join(root, 'home')
    const dotfilesCfg = path.join(root, 'dotfiles', 'etc')
    const expectedUnitDir = path.join(home, '.config', 'systemd', 'user')
    const expectedUnitFile = path.join(expectedUnitDir, SYSTEMD_UNIT)

    const { deps } = makeDeps(
      {
        dir: undefined,
        home,
        env: { PATH: '/usr/bin:/bin', XDG_CONFIG_HOME: dotfilesCfg },
      },
      ({ command, args }) => {
        if (command === 'systemctl' && args.includes('UnitPath')) {
          return {
            code: 0,
            stdout:
              `${expectedUnitDir}.control /run/user/1000/systemd/user.control ` +
              `/run/user/1000/systemd/transient ${expectedUnitDir} /etc/xdg/systemd/user ` +
              `/etc/systemd/user /run/user/1000/systemd/user ${home}/.local/share/systemd/user\n`,
            stderr: '',
          }
        }
        return OK
      },
    )

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.file).toBe(expectedUnitFile)
    expect(await readFile(expectedUnitFile, 'utf8')).toContain('Description=Kettu daemon')
    await expect(
      readFile(path.join(dotfilesCfg, 'systemd', 'user', SYSTEMD_UNIT), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('falls back to show-environment for unit directory and resolves custom manager XDG_CONFIG_HOME', async () => {
    const home = path.join(root, 'home')
    const mgrCfg = path.join(root, 'mgr-cfg')
    const dotfilesCfg = path.join(root, 'dotfiles', 'etc')
    const expectedUnitFile = path.join(mgrCfg, 'systemd', 'user', SYSTEMD_UNIT)

    const { deps } = makeDeps(
      {
        dir: undefined,
        home,
        env: { PATH: '/usr/bin:/bin', XDG_CONFIG_HOME: dotfilesCfg },
      },
      ({ command, args }) => {
        if (command === 'systemctl' && args.includes('UnitPath')) {
          return { code: 1, stdout: '', stderr: 'Unknown property\n' }
        }
        if (command === 'systemctl' && args.includes('show-environment')) {
          return { code: 0, stdout: `HOME=${home}\nXDG_CONFIG_HOME=${mgrCfg}\n`, stderr: '' }
        }
        return OK
      },
    )

    expect(await resolveServiceFile(deps)).toBe(expectedUnitFile)
    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.file).toBe(expectedUnitFile)
    expect(await isServiceInstalled(deps)).toBe(true)
    expect(await restartService(deps)).toBe(true)
    expect(await uninstallService(deps)).toBe(true)
    expect(await isServiceInstalled(deps)).toBe(false)
  })

  it('includes the unit file path in the error when systemctl enable fails', async () => {
    const { deps } = makeDeps({}, ({ command, args }) => {
      if (command === 'systemctl' && args.includes('enable')) {
        return {
          code: 1,
          stdout: '',
          stderr: 'Failed to enable unit: Unit kettu.service does not exist\n',
        }
      }
      return OK
    })
    const unit = serviceFile(deps)
    const error = await installService(deps, COMMAND, path.join(root, 'data')).catch(
      (err: unknown) => err,
    )
    expect(error).toBeInstanceOf(ServiceError)
    expect((error as Error).message).toContain('Unit kettu.service does not exist')
    expect((error as Error).message).toContain(`(unit file: ${unit})`)
  })

  it('finds an installed service via FragmentPath when uninstalling or restarting across XDG_CONFIG_HOME changes', async () => {
    const home = path.join(root, 'home')
    const dotfilesCfg = path.join(root, 'dotfiles', 'etc')
    const loadedUnit = path.join(root, 'alt-cfg', 'systemd', 'user', SYSTEMD_UNIT)
    await mkdir(path.dirname(loadedUnit), { recursive: true })
    await writeFile(loadedUnit, '[Unit]\nDescription=Kettu daemon\n')

    const { deps } = makeDeps(
      {
        dir: undefined,
        home,
        env: { PATH: '/usr/bin:/bin', XDG_CONFIG_HOME: dotfilesCfg },
      },
      ({ command, args }) => {
        if (command === 'systemctl' && args.includes('UnitPath')) {
          return { code: 0, stdout: `${home}/.config/systemd/user /etc/systemd/user\n`, stderr: '' }
        }
        if (command === 'systemctl' && args.includes('FragmentPath')) {
          return { code: 0, stdout: `${loadedUnit}\n`, stderr: '' }
        }
        return OK
      },
    )

    expect(await isServiceInstalled(deps)).toBe(true)
    expect(await restartService(deps)).toBe(true)
    expect(await uninstallService(deps)).toBe(true)
    await expect(readFile(loadedUnit, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('inspectSystemdService parses manager environment, unit state, and unit Environment', async () => {
    const home = path.join(root, 'home')
    const unitFile = path.join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT)
    await mkdir(path.dirname(unitFile), { recursive: true })
    await writeFile(unitFile, '[Unit]\n')

    const { deps } = makeDeps(
      { dir: undefined, home, env: { XDG_CONFIG_HOME: path.join(root, 'dotfiles') } },
      ({ command, args }) => {
        if (command === 'systemctl' && args.includes('show-environment')) {
          return {
            code: 0,
            stdout: `HOME=${home}\nXDG_DATA_HOME="${path.join(root, 'my data')}"\n`,
            stderr: '',
          }
        }
        if (command === 'systemctl' && args.includes('ActiveState')) {
          return {
            code: 0,
            stdout: [
              'MainPID=2468',
              'ActiveState=active',
              'SubState=running',
              `FragmentPath=${unitFile}`,
              'Environment=KETTU_DAEMON_SERVICE=1 "KETTU_DAEMON_DATA=/srv/kettu data"',
              '',
            ].join('\n'),
            stderr: '',
          }
        }
        return OK
      },
    )

    const inspection = await inspectSystemdService(deps)
    expect(inspection).toEqual({
      managerEnv: { HOME: home, XDG_DATA_HOME: path.join(root, 'my data') },
      installed: true,
      activeState: 'active',
      subState: 'running',
      mainPid: 2468,
      fragmentPath: unitFile,
      unitEnv: { KETTU_DAEMON_SERVICE: '1', KETTU_DAEMON_DATA: '/srv/kettu data' },
    })
  })
})

describeUnix('macOS LaunchAgent service operations', () => {
  const NOT_LOADED: CommandResult = {
    code: 113,
    stdout: '',
    stderr: `Could not find service "${LAUNCH_AGENT_LABEL}" in domain for user gui: 501\n`,
  }
  const BOOTSTRAP_IO_ERR: CommandResult = {
    code: 5,
    stdout: '',
    stderr: 'Bootstrap failed: 5: Input/output error\n',
  }
  const OLD_PLIST = launchAgent(
    {
      program: '/Users/alice/.local/share/kettu/versions/0.1.82/bin/node',
      args: ['/Users/alice/.local/share/kettu/versions/0.1.82/daemon/main.cjs', 'run'],
      env: { KETTU_DAEMON_SERVICE: '1' },
    },
    '/Users/alice/Library/Logs/Kettu/daemon.log',
  )

  function makeDarwinDeps(
    overrides: Partial<ServiceDeps> = {},
    handler?: (call: RecordedCall) => CommandResult | Promise<CommandResult>,
  ) {
    const sleeps: number[] = []
    const dir = overrides.dir ?? path.join(root, 'launch-agents')
    const built = makeDeps(
      {
        platform: 'darwin',
        uid: 501,
        dir,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        ...overrides,
      },
      handler,
    )
    return {
      ...built,
      sleeps,
      domain: `gui/${built.deps.uid}`,
      target: `gui/${built.deps.uid}/${LAUNCH_AGENT_LABEL}`,
    }
  }

  it('installs a fresh LaunchAgent without calling bootout and leaves no staged temp files', async () => {
    const { deps, calls, dir, domain, target } = makeDarwinDeps({}, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'print' && args[1] === target) return NOT_LOADED
      return OK
    })

    const dataPath = path.join(root, 'data')
    const installed = await installService(deps, COMMAND, dataPath)
    expect(installed.file).toBe(path.join(dir, `${LAUNCH_AGENT_LABEL}.plist`))
    expect(installed.warning).toBeNull()
    expect(installed.log).toBe(logPath(dataPath))
    expect(await readFile(installed.file, 'utf8')).toContain(COMMAND.program)
    expect(await readdir(dir)).toEqual([`${LAUNCH_AGENT_LABEL}.plist`])

    expect(calls.map((c) => [c.command, c.args[0], c.args[1]])).toEqual([
      ['launchctl', 'print', domain],
      ['launchctl', 'print', target],
      ['plutil', '-lint', expect.stringContaining(`.${LAUNCH_AGENT_LABEL}.plist.`)],
      ['launchctl', 'enable', target],
      ['launchctl', 'bootstrap', domain],
    ])
  })

  it('rejects before mutating an existing plist when no macOS GUI launchd domain is active', async () => {
    const { deps, calls, dir } = makeDarwinDeps({}, () => ({
      code: 113,
      stdout: '',
      stderr: 'Could not find domain for\n',
    }))
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toThrow(
      /logged in to this Mac at its desktop/,
    )
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(calls).toHaveLength(1)
  })

  it('aborts before overwriting the existing plist or booting out when plutil validation fails', async () => {
    const { deps, calls, dir, target } = makeDarwinDeps({}, ({ command }) => {
      if (command === 'plutil') {
        return { code: 1, stdout: '', stderr: 'Encountered unexpected character on line 1\n' }
      }
      return OK
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toThrow(
      /plutil -lint .* failed with 1/,
    )
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(await readdir(dir)).toEqual([`${LAUNCH_AGENT_LABEL}.plist`])
    expect(
      calls.some(
        (c) => c.args[0] === 'enable' || c.args[0] === 'bootout' || c.args[0] === 'bootstrap',
      ),
    ).toBe(false)
    expect(
      calls.some((c) => c.command === 'launchctl' && c.args[0] === 'print' && c.args[1] === target),
    ).toBe(true)
  })

  it('aborts before overwriting the existing plist or booting out when launchctl enable fails', async () => {
    const { deps, calls, dir, target } = makeDarwinDeps({}, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'enable') {
        return { code: 1, stdout: '', stderr: 'Permission denied\n' }
      }
      return OK
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toThrow(
      new RegExp(`launchctl enable ${target} failed with 1: Permission denied`),
    )
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(await readdir(dir)).toEqual([`${LAUNCH_AGENT_LABEL}.plist`])
    expect(calls.some((c) => c.args[0] === 'bootout' || c.args[0] === 'bootstrap')).toBe(false)
  })

  it('waits past ExitTimeOut across slow daemon shutdowns when reinstalling a loaded service', async () => {
    const totalRetryMs = LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0)
    expect(totalRetryMs).toBeGreaterThan(LAUNCHD_EXIT_TIMEOUT_S * 1000)

    let bootstrapAttempts = 0
    const { deps, calls, sleeps, dir, target } = makeDarwinDeps({}, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'bootout') {
        // EINPROGRESS (36): launchd accepted bootout while the old daemon is still draining.
        return { code: 36, stdout: '', stderr: 'Operation now in progress\n' }
      }
      if (command === 'launchctl' && args[0] === 'bootstrap') {
        bootstrapAttempts++
        return bootstrapAttempts <= 7 ? BOOTSTRAP_IO_ERR : OK
      }
      return OK
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.file).toBe(plist)
    expect(await readFile(plist, 'utf8')).toContain(COMMAND.program)
    expect(bootstrapAttempts).toBe(8)
    expect(sleeps).toEqual(LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS.slice(0, 7))
    const bootoutCall = calls.find((c) => c.command === 'launchctl' && c.args[0] === 'bootout')
    expect(bootoutCall?.args).toEqual(['bootout', target])
    expect(bootoutCall?.timeoutMs).toBe(SERVICE_STOP_TIMEOUT_MS)
  })

  it('restores the previous plist and reloads the previous job when replacement bootstrap fails', async () => {
    const bootstrappedContents: string[] = []
    const { deps, dir, sleeps, domain, target } = makeDarwinDeps({}, async ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'bootstrap') {
        const content = await readFile(args[2]!, 'utf8')
        bootstrappedContents.push(content)
        // Fail every bootstrap attempt for the replacement plist; succeed once the old plist is back.
        return content === OLD_PLIST ? OK : BOOTSTRAP_IO_ERR
      }
      return OK
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toThrow(
      `launchctl bootstrap ${domain} ${plist} failed with 5: Bootstrap failed: 5: Input/output error`,
    )
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(await readdir(dir)).toEqual([`${LAUNCH_AGENT_LABEL}.plist`])
    // 1 initial + all retries for the replacement, then 1 rollback bootstrap with the restored plist.
    expect(bootstrappedContents).toHaveLength(LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS.length + 2)
    expect(bootstrappedContents.slice(0, -1).every((c) => c.includes(COMMAND.program))).toBe(true)
    expect(bootstrappedContents.at(-1)).toBe(OLD_PLIST)
    expect(sleeps).toEqual([...LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS])
    expect(target).toBe(`gui/501/${LAUNCH_AGENT_LABEL}`)
  })

  it('retries rollback bootstrap if launchd is still finishing teardown when restoring the old service', async () => {
    let rollbackAttempts = 0
    const { deps, dir } = makeDarwinDeps({}, async ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'bootstrap') {
        const content = await readFile(args[2]!, 'utf8')
        if (content === OLD_PLIST) {
          rollbackAttempts++
          return rollbackAttempts < 3 ? BOOTSTRAP_IO_ERR : OK
        }
        return BOOTSTRAP_IO_ERR
      }
      return OK
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toBeInstanceOf(
      ServiceError,
    )
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(rollbackAttempts).toBe(3)
  })

  it('restores the previous plist without bootstrapping when the previous service was not loaded', async () => {
    const { deps, calls, dir, target } = makeDarwinDeps({}, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'print' && args[1] === target) return NOT_LOADED
      if (command === 'launchctl' && args[0] === 'bootstrap') return BOOTSTRAP_IO_ERR
      return OK
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toBeInstanceOf(
      ServiceError,
    )
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(calls.some((c) => c.args[0] === 'bootout')).toBe(false)
    // Short retry schedule (1 initial + 4 retries) and no rollback bootstrap.
    expect(
      calls.filter((c) => c.command === 'launchctl' && c.args[0] === 'bootstrap'),
    ).toHaveLength(5)
  })

  it('removes the newly written plist when a fresh macOS install fails bootstrap', async () => {
    const { deps, calls, dir, target } = makeDarwinDeps({}, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'print' && args[1] === target) return NOT_LOADED
      if (command === 'launchctl' && args[0] === 'bootstrap') return BOOTSTRAP_IO_ERR
      return OK
    })
    const plist = serviceFile(deps)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toBeInstanceOf(
      ServiceError,
    )
    await expect(readFile(plist, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(dir)).toEqual([])
    expect(calls.some((c) => c.args[0] === 'bootout')).toBe(false)
  })

  it('stops retrying immediately on non-retryable bootstrap timeouts and still rolls back', async () => {
    const bootstrappedContents: string[] = []
    const { deps, dir, sleeps } = makeDarwinDeps({}, async ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'bootstrap') {
        const content = await readFile(args[2]!, 'utf8')
        bootstrappedContents.push(content)
        if (content === OLD_PLIST) return OK
        return {
          code: null,
          stdout: '',
          stderr: '',
          signal: 'SIGTERM',
          timedOut: true,
          timeoutMs: 30_000,
        }
      }
      return OK
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(installService(deps, COMMAND, path.join(root, 'data'))).rejects.toThrow(
      /timed out after 30s/,
    )
    expect(sleeps).toEqual([])
    expect(bootstrappedContents).toHaveLength(2)
    expect(bootstrappedContents[1]).toBe(OLD_PLIST)
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
  })

  it('handles bootout failures without clobbering the plist and re-bootstraps only if unloaded', async () => {
    // Case 1: bootout fails immediately while the previous service remains loaded.
    const stillLoaded = makeDarwinDeps({}, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'bootout') {
        return { code: 1, stdout: '', stderr: 'Operation not permitted\n' }
      }
      return OK
    })
    const plist = serviceFile(stillLoaded.deps)
    await mkdir(stillLoaded.dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await expect(
      installService(stillLoaded.deps, COMMAND, path.join(root, 'data')),
    ).rejects.toThrow(/launchctl bootout .* failed with 1: Operation not permitted/)
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(await readdir(stillLoaded.dir)).toEqual([`${LAUNCH_AGENT_LABEL}.plist`])
    expect(stillLoaded.calls.some((c) => c.args[0] === 'bootstrap')).toBe(false)

    // Case 2: bootout times out after unloading the previous service; rollback re-bootstraps it.
    let printTargetCount = 0
    const unloadedOnTimeout = makeDarwinDeps({ dir: stillLoaded.dir }, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'print' && args[1] === stillLoaded.target) {
        printTargetCount++
        return printTargetCount === 1 ? OK : NOT_LOADED
      }
      if (command === 'launchctl' && args[0] === 'bootout') {
        return {
          code: null,
          stdout: '',
          stderr: '',
          signal: 'SIGTERM',
          timedOut: true,
          timeoutMs: SERVICE_STOP_TIMEOUT_MS,
        }
      }
      return OK
    })

    await expect(
      installService(unloadedOnTimeout.deps, COMMAND, path.join(root, 'data')),
    ).rejects.toThrow(/launchctl bootout .* timed out after 120s/)
    expect(await readFile(plist, 'utf8')).toBe(OLD_PLIST)
    expect(
      unloadedOnTimeout.calls.filter((c) => c.command === 'launchctl' && c.args[0] === 'bootstrap'),
    ).toHaveLength(1)
  })

  it('migrates a legacy versioned plist to the stable versions/current path and preserves plist inode on subsequent upgrades (#7469)', async () => {
    const stableCommand: ServiceCommand = {
      program: '/Users/alice/.local/share/kettu/versions/current/node/bin/node',
      args: ['/Users/alice/.local/share/kettu/versions/current/daemon/main.cjs', 'run'],
      env: { KETTU_DAEMON_SERVICE: '1' },
    }
    const dataPath = path.join(root, 'data')

    // Step 1: migrate legacy versioned OLD_PLIST -> stable versions/current plist.
    const migration = makeDarwinDeps()
    const plist = serviceFile(migration.deps)
    await mkdir(migration.dir, { recursive: true })
    await writeFile(plist, OLD_PLIST)

    await installService(migration.deps, stableCommand, dataPath)
    const migratedContent = await readFile(plist, 'utf8')
    expect(migratedContent).toContain(stableCommand.program)
    expect(migratedContent).toContain(stableCommand.args[0])
    expect(migratedContent).not.toContain('0.1.82')
    const statAfterMigration = await stat(plist)

    // Step 2: subsequent upgrade runs with the identical stable versions/current command.
    const upgrade = makeDarwinDeps({ dir: migration.dir })
    await installService(upgrade.deps, stableCommand, dataPath)
    const statAfterUpgrade = await stat(plist)
    // Unchanged plist is linted and reloaded in-place without rewriting or rotating its inode.
    expect(statAfterUpgrade.ino).toBe(statAfterMigration.ino)
    expect(await readdir(upgrade.dir)).toEqual([`${LAUNCH_AGENT_LABEL}.plist`])
    expect(upgrade.calls.map((c) => [c.command, c.args[0], c.args[1]])).toEqual([
      ['launchctl', 'print', upgrade.domain],
      ['launchctl', 'print', upgrade.target],
      ['plutil', '-lint', plist],
      ['launchctl', 'enable', upgrade.target],
      ['launchctl', 'bootout', upgrade.target],
      ['launchctl', 'bootstrap', upgrade.domain],
    ])
  })

  it('handles unchanged-plist bootstrap failure without redundant rollback retries, while still rolling back on bootout timeout (#7469)', async () => {
    const stableCommand: ServiceCommand = {
      program: '/Users/alice/.local/share/kettu/versions/current/node/bin/node',
      args: ['/Users/alice/.local/share/kettu/versions/current/daemon/main.cjs', 'run'],
      env: { KETTU_DAEMON_SERVICE: '1' },
    }
    const dataPath = path.join(root, 'data')
    const stablePlist = launchAgent(stableCommand, logPath(dataPath))

    // Case 1: bootstrap fails on unchanged plist -> no extra rollback bootstrap after retry schedule.
    const failBootstrap = makeDarwinDeps({}, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'bootstrap') return BOOTSTRAP_IO_ERR
      return OK
    })
    const plist = serviceFile(failBootstrap.deps)
    await mkdir(failBootstrap.dir, { recursive: true })
    await writeFile(plist, stablePlist)

    await expect(
      installService(failBootstrap.deps, stableCommand, dataPath),
    ).rejects.toBeInstanceOf(ServiceError)
    expect(
      failBootstrap.calls.filter((c) => c.command === 'launchctl' && c.args[0] === 'bootstrap'),
    ).toHaveLength(LAUNCHD_BOOTSTRAP_RETRY_DELAYS_MS.length + 1)
    expect(await readFile(plist, 'utf8')).toBe(stablePlist)

    // Case 2: bootout times out after unloading on unchanged plist -> rollback re-bootstraps once.
    let printTargetCount = 0
    const timeoutBootout = makeDarwinDeps({ dir: failBootstrap.dir }, ({ command, args }) => {
      if (command === 'launchctl' && args[0] === 'print' && args[1] === failBootstrap.target) {
        printTargetCount++
        return printTargetCount === 1 ? OK : NOT_LOADED
      }
      if (command === 'launchctl' && args[0] === 'bootout') {
        return {
          code: null,
          stdout: '',
          stderr: '',
          signal: 'SIGTERM',
          timedOut: true,
          timeoutMs: SERVICE_STOP_TIMEOUT_MS,
        }
      }
      return OK
    })

    await expect(installService(timeoutBootout.deps, stableCommand, dataPath)).rejects.toThrow(
      /launchctl bootout .* timed out after 120s/,
    )
    expect(
      timeoutBootout.calls.filter((c) => c.command === 'launchctl' && c.args[0] === 'bootstrap'),
    ).toHaveLength(1)
  })
})

describe('systemd output parsers', () => {
  it('parseSystemdUnitDir extracts the persistent user config directory and handles spaces and Silverblue paths', () => {
    expect(
      parseSystemdUnitDir(
        '/home/alice/.config/systemd/user.control /run/user/1000/systemd/user.control ' +
          '/home/alice/.config/systemd/user /etc/xdg/systemd/user /etc/systemd/user ' +
          '/run/user/1000/systemd/user /home/alice/.local/share/systemd/user',
        '/run/user/1000',
      ),
    ).toBe('/home/alice/.config/systemd/user')

    expect(
      parseSystemdUnitDir(
        '/home/alice/my config/systemd/user.control /home/alice/my config/systemd/user /etc/systemd/user',
        '/run/user/1000',
      ),
    ).toBe('/home/alice/my config/systemd/user')

    expect(
      parseSystemdUnitDir(
        '/var/home/alice/.config/systemd/user.control /var/home/alice/.config/systemd/user /etc/systemd/user',
        '/run/user/1000',
      ),
    ).toBe('/var/home/alice/.config/systemd/user')

    // Never returns system dirs or user data dirs listed after /etc/systemd/user.
    expect(
      parseSystemdUnitDir(
        '/etc/xdg/systemd/user /etc/systemd/user /run/user/1000/systemd/user /home/alice/.local/share/systemd/user',
        '/run/user/1000',
      ),
    ).toBeNull()
  })

  it('parseSystemdEnvironment and parseSystemdUnitEnvironment handle plain and quoted values', () => {
    expect(
      parseSystemdEnvironment(
        [
          'HOME=/home/alice',
          'XDG_CONFIG_HOME="/home/alice/my \\"cfg\\""',
          "SINGLE='/tmp/a b'",
          "ANSI=$'/tmp/line\\t1'",
          'INVALID-KEY=ignored',
          'NO_EQUALS',
        ].join('\n'),
      ),
    ).toEqual({
      HOME: '/home/alice',
      XDG_CONFIG_HOME: '/home/alice/my "cfg"',
      SINGLE: '/tmp/a b',
      ANSI: '/tmp/line\t1',
    })

    expect(
      parseSystemdUnitEnvironment(
        'KETTU_DAEMON_SERVICE=1 "KETTU_DAEMON_DATA=/srv/with space/kettu" XDG_DATA_HOME=\'/opt/data\'',
      ),
    ).toEqual({
      KETTU_DAEMON_SERVICE: '1',
      KETTU_DAEMON_DATA: '/srv/with space/kettu',
      XDG_DATA_HOME: '/opt/data',
    })
  })
})

describeUnix('runTool', () => {
  it('captures zero and non-zero exit codes accurately', async () => {
    const ok = await runTool(process.execPath, ['-e', 'process.stdout.write("hello")'])
    expect(ok).toEqual({ code: 0, stdout: 'hello', stderr: '' })

    const failed = await runTool(process.execPath, [
      '-e',
      'process.stderr.write("bad"); process.exit(42)',
    ])
    expect(failed).toEqual({ code: 42, stdout: '', stderr: 'bad' })
  })

  it('reports timed-out commands with timedOut=true and code=null rather than 127', async () => {
    const result = await runTool(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
      timeoutMs: 100,
    })
    expect(result.code).toBeNull()
    expect(result.timedOut).toBe(true)
    expect(result.timeoutMs).toBe(100)
    expect(result.signal).toBe('SIGTERM')
  })

  it('reports signal-terminated commands with signal and code=null rather than 127', async () => {
    const result = await runTool(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL")'])
    expect(result.code).toBeNull()
    expect(result.timedOut).toBeUndefined()
    expect(result.signal).toBe('SIGKILL')
  })

  it('reports ENOENT as exit code 127 with the spawn error', async () => {
    const result = await runTool(path.join(root, 'does-not-exist-tool'), [])
    expect(result.code).toBe(127)
    expect(result.timedOut).toBeUndefined()
    expect(result.signal).toBeUndefined()
    expect(result.stderr).toContain('ENOENT')
  })
})

describeUnix('service install environment preservation and notices (#11842)', () => {
  it('preserves user Environment= entries on Linux reinstall, updates managed keys, and round-trips special characters', async () => {
    const { deps } = makeDeps()
    const unit = serviceFile(deps)
    await mkdir(path.dirname(unit), { recursive: true })
    await writeFile(
      unit,
      `[Unit]
Description=Kettu daemon

[Service]
Type=simple
ExecStart="/old/node" "/old/main.cjs" "run"
Environment="KETTU_DAEMON_SERVICE=0" "KETTU_DAEMON_DATA=/old/data"
Environment="KETTU_ACCOUNT_URL=https://acct.example/api" "TZ=Asia/Tokyo"
Environment="CUSTOM_SPECIAL=a \\"b\\" c\\\\d 100%% $10 x=y"
Restart=always

[Install]
WantedBy=default.target
`,
    )
    await chmod(unit, 0o600)

    const installed = await installService(deps, COMMAND, path.join(root, 'data'))
    expect(installed.warning).toBeNull()
    expect(installed.backupFile ?? null).toBeNull()
    expect((await stat(unit)).mode & 0o777).toBe(0o600)

    const firstRewrite = await readFile(unit, 'utf8')
    expect(firstRewrite).toContain('KETTU_DAEMON_SERVICE=1')
    expect(firstRewrite).not.toContain('KETTU_DAEMON_DATA')
    expect(firstRewrite).toContain('KETTU_ACCOUNT_URL=https://acct.example/api')
    expect(firstRewrite).toContain('TZ=Asia/Tokyo')
    expect(firstRewrite).toContain('CUSTOM_SPECIAL=a \\"b\\" c\\\\d 100%% $10 x=y')

    // Reinstalling a second time produces the exact same unit with no double-escaping.
    await installService(deps, COMMAND, path.join(root, 'data'))
    const secondRewrite = await readFile(unit, 'utf8')
    expect(secondRewrite).toBe(firstRewrite)
  })

  it('backs up unparseable Linux unit files (mode 0600), notifies, and cleans up backup on rollback', async () => {
    const cases = [
      {
        name: 'unterminated quote',
        content: '[Service]\nEnvironment="BROKEN=unterminated\n',
      },
      {
        name: 'systemd specifier',
        content: '[Service]\nEnvironment="KETTU_CUSTOM=%h/dir"\n',
      },
      {
        name: 'EnvironmentFile directive',
        content: '[Service]\nEnvironmentFile=/home/alice/.config/kettu.env\n',
      },
      {
        name: 'binary garbage',
        content: Buffer.from([0x00, 0x01, 0xff, 0xfe]),
      },
    ]

    for (const [index, testCase] of cases.entries()) {
      const dir = path.join(root, `unparseable-linux-${index}`)
      const { deps } = makeDeps({ dir })
      const unit = serviceFile(deps)
      await mkdir(dir, { recursive: true })
      await writeFile(unit, testCase.content)

      const installed = await installService(deps, COMMAND, path.join(root, 'data'))
      expect(installed.warning).toBeNull()
      expect(installed.backupFile).toBeTruthy()
      expect(installed.notices?.some((n) => n.includes(installed.backupFile!))).toBe(true)
      const backupBytes = await readFile(installed.backupFile!)
      expect(backupBytes.equals(Buffer.from(testCase.content))).toBe(true)
      const backupStat = await stat(installed.backupFile!)
      expect(backupStat.mode & 0o777).toBe(0o600)
      expect(await readFile(unit, 'utf8')).toBe(systemdUnit(COMMAND))
    }

    // When systemctl fails and rolls back, the original file is restored and no backup remains.
    const rollbackDir = path.join(root, 'unparseable-linux-rollback')
    const { deps: failDeps } = makeDeps({ dir: rollbackDir }, ({ command }) =>
      command === 'systemctl' ? BUS_ERR : OK,
    )
    const unit = serviceFile(failDeps)
    const badContent = '[Service]\nEnvironment="BROKEN=1\n'
    await mkdir(rollbackDir, { recursive: true })
    await writeFile(unit, badContent)

    await expect(installService(failDeps, COMMAND, path.join(root, 'data'))).rejects.toBeInstanceOf(
      ServiceError,
    )
    expect(await readFile(unit, 'utf8')).toBe(badContent)
    expect(await readdir(rollbackDir)).toEqual([SYSTEMD_UNIT])
  })

  it('lists only names of unforwarded KETTU_* and proxy shell vars without writing them or leaking values', async () => {
    const secretProxy = 'http://alice:super-secret-pass@proxy.internal:3128'
    const customCommand: ServiceCommand = {
      ...COMMAND,
      env: { KETTU_DAEMON_SERVICE: '1', KETTU_DAEMON_DATA: '/srv/kettu' },
    }
    const { deps } = makeDeps({
      env: {
        PATH: '/usr/bin:/bin',
        KETTU_DAEMON_SERVICE: '1',
        KETTU_DAEMON_DATA: '/srv/kettu',
        KETTU_ACCOUNT_URL: 'https://acct.internal',
        KETTU_DIRECT_LISTEN: 'tailscale0',
        HTTPS_PROXY: secretProxy,
        no_proxy: '.corp.local',
      },
    })
    const unit = serviceFile(deps)
    await mkdir(path.dirname(unit), { recursive: true })
    await writeFile(
      unit,
      `[Service]\nEnvironment="KETTU_DAEMON_SERVICE=1" "KETTU_ACCOUNT_URL=https://acct.internal"\n`,
    )

    const installed = await installService(deps, customCommand, path.join(root, 'data'))
    expect(installed.warning).toBeNull()
    // KETTU_ACCOUNT_URL was preserved from the unit, and KETTU_DAEMON_DATA/SERVICE are managed.
    expect(installed.unforwardedEnv).toEqual(['HTTPS_PROXY', 'KETTU_DIRECT_LISTEN', 'no_proxy'])
    const combinedNotices = (installed.notices ?? []).join('\n')
    expect(combinedNotices).toContain('HTTPS_PROXY')
    expect(combinedNotices).toContain('KETTU_DIRECT_LISTEN')
    expect(combinedNotices).toContain('no_proxy')
    expect(combinedNotices).not.toContain('KETTU_ACCOUNT_URL')
    expect(combinedNotices).not.toContain('KETTU_DAEMON_DATA')
    expect(combinedNotices).not.toContain('super-secret-pass')
    expect(combinedNotices).not.toContain('tailscale0')

    const written = await readFile(unit, 'utf8')
    expect(written).not.toContain('HTTPS_PROXY')
    expect(written).not.toContain('super-secret-pass')
    expect(written).not.toContain('KETTU_DIRECT_LISTEN')
    expect(written).toContain('KETTU_ACCOUNT_URL=https://acct.internal')
  })

  it('preserves user EnvironmentVariables on macOS plist reinstall, backs up unparseable plists, and reports unforwarded env names only', async () => {
    const dir = path.join(root, 'darwin-env-preserve')
    const dataPath = path.join(root, 'data')
    const secretProxy = 'http://bob:mac-secret@proxy.internal:8080'
    const { deps } = makeDeps({
      platform: 'darwin',
      uid: 501,
      dir,
      sleep: async () => {},
      env: {
        PATH: '/usr/bin:/bin',
        KETTU_RELAY_URL: 'https://relay.example',
        KETTU_PUSH_URL: 'https://push.example',
        HTTPS_PROXY: secretProxy,
      },
    })
    const plist = serviceFile(deps)
    await mkdir(dir, { recursive: true })
    await writeFile(
      plist,
      launchAgent(
        {
          program: '/old/node',
          args: ['/old/main.cjs', 'run'],
          env: {
            KETTU_DAEMON_SERVICE: '0',
            KETTU_DAEMON_DATA: '/old/data',
            KETTU_RELAY_URL: 'https://relay.example',
            TZ: 'UTC',
            XML_CHARS: `a & b < c > "d" 'e'`,
          },
        },
        logPath(dataPath),
      ),
    )
    await chmod(plist, 0o600)

    const installed = await installService(deps, COMMAND, dataPath)
    expect(installed.warning).toBeNull()
    expect(installed.backupFile ?? null).toBeNull()
    expect((await stat(plist)).mode & 0o777).toBe(0o600)
    expect(installed.unforwardedEnv).toEqual(['HTTPS_PROXY', 'KETTU_PUSH_URL'])
    const noticeText = (installed.notices ?? []).join('\n')
    expect(noticeText).toContain('HTTPS_PROXY')
    expect(noticeText).toContain('KETTU_PUSH_URL')
    expect(noticeText).not.toContain('KETTU_RELAY_URL')
    expect(noticeText).not.toContain('mac-secret')

    const rewritten = await readFile(plist, 'utf8')
    expect(rewritten).toContain('<key>KETTU_DAEMON_SERVICE</key>\n\t\t<string>1</string>')
    expect(rewritten).not.toContain('KETTU_DAEMON_DATA')
    expect(rewritten).toContain(
      '<key>KETTU_RELAY_URL</key>\n\t\t<string>https://relay.example</string>',
    )
    expect(rewritten).toContain('<key>TZ</key>\n\t\t<string>UTC</string>')
    expect(rewritten).toContain(
      `<key>XML_CHARS</key>\n\t\t<string>a &amp; b &lt; c &gt; &quot;d&quot; 'e'</string>`,
    )
    expect(rewritten).not.toContain('HTTPS_PROXY')
    expect(rewritten).not.toContain('mac-secret')

    // Reinstall again -> exact same plist, preserving inode.
    const beforeStat = await stat(plist)
    await installService(deps, COMMAND, dataPath)
    const afterStat = await stat(plist)
    expect(afterStat.ino).toBe(beforeStat.ino)

    // Binary or malformed plist -> backed up (mode 0600) and overwritten cleanly.
    const binDir = path.join(root, 'darwin-binary-plist')
    const { deps: binDeps } = makeDeps({
      platform: 'darwin',
      uid: 501,
      dir: binDir,
      sleep: async () => {},
    })
    const binPlist = serviceFile(binDeps)
    const binaryBytes = Buffer.from('bplist00\x00\x01\x02binary-data', 'latin1')
    await mkdir(binDir, { recursive: true })
    await writeFile(binPlist, binaryBytes)

    const binInstalled = await installService(binDeps, COMMAND, dataPath)
    expect(binInstalled.warning).toBeNull()
    expect(binInstalled.backupFile).toBeTruthy()
    expect((await readFile(binInstalled.backupFile!)).equals(binaryBytes)).toBe(true)
    expect((await stat(binInstalled.backupFile!)).mode & 0o777).toBe(0o600)
    expect(binInstalled.notices?.some((n) => n.includes(binInstalled.backupFile!))).toBe(true)
    expect(await readFile(binPlist, 'utf8')).toBe(launchAgent(COMMAND, logPath(dataPath)))

    // Malformed XML plist whose bootstrap fails restores original bytes and leaves no backup file.
    const failDir = path.join(root, 'darwin-malformed-rollback')
    const { deps: failDeps } = makeDeps(
      { platform: 'darwin', uid: 501, dir: failDir, sleep: async () => {} },
      ({ command, args }) => {
        if (command === 'launchctl' && args[0] === 'bootstrap') {
          return { code: 5, stdout: '', stderr: 'Bootstrap failed\n' }
        }
        return OK
      },
    )
    const failPlist = serviceFile(failDeps)
    const badXml =
      '<plist version="1.0"><dict><key>EnvironmentVariables</key><integer>1</integer></dict></plist>'
    await mkdir(failDir, { recursive: true })
    await writeFile(failPlist, badXml)
    await chmod(failPlist, 0o600)
    await expect(installService(failDeps, COMMAND, dataPath)).rejects.toBeInstanceOf(ServiceError)
    expect(await readFile(failPlist, 'utf8')).toBe(badXml)
    expect((await stat(failPlist)).mode & 0o777).toBe(0o600)
    expect(await readdir(failDir)).toEqual([`${LAUNCH_AGENT_LABEL}.plist`])
  })

  it('rejects newlines and control characters in paths and preserved env vars without touching service files', async () => {
    const badChars = [
      { label: 'LF', value: 'bad\nsecond-line' },
      { label: 'CR', value: 'bad\rvalue' },
      { label: 'U+0001', value: 'bad\x01value' },
      { label: 'DEL', value: 'bad\x7fvalue' },
    ]

    for (const { label, value } of badChars) {
      expect(
        () =>
          systemdUnit({
            ...COMMAND,
            env: { ...COMMAND.env, KETTU_DAEMON_DATA: `/srv/${value}` },
          }),
        `systemdUnit ${label}`,
      ).toThrow(ServiceError)
      expect(
        () => launchAgent(COMMAND, `/srv/${value}/logs/service-output.log`),
        `launchAgent log ${label}`,
      ).toThrow(ServiceError)
      expect(
        () =>
          systemdUnit({
            ...COMMAND,
            program: `/usr/bin/${value}`,
          }),
        `systemdUnit program ${label}`,
      ).toThrow(ServiceError)
      expect(
        () =>
          launchAgent(
            {
              ...COMMAND,
              args: [`/opt/${value}/main.cjs`, 'run'],
            },
            '/srv/kettu/logs/service-output.log',
          ),
        `launchAgent script ${label}`,
      ).toThrow(ServiceError)
    }

    // Linux installService rejects bad data path without writing or modifying existing unit.
    const linuxDir = path.join(root, 'reject-linux')
    const { deps: linuxDeps, calls: linuxCalls } = makeDeps({ dir: linuxDir })
    const linuxUnit = serviceFile(linuxDeps)
    const originalUnit = '[Unit]\nDescription=Keep me intact\n'
    await mkdir(linuxDir, { recursive: true })
    await writeFile(linuxUnit, originalUnit)

    await expect(
      installService(
        linuxDeps,
        {
          ...COMMAND,
          env: { ...COMMAND.env, KETTU_DAEMON_DATA: '/srv/kettu\nsecond-line' },
        },
        '/srv/kettu\nsecond-line',
      ),
    ).rejects.toThrow(ServiceError)
    expect(await readFile(linuxUnit, 'utf8')).toBe(originalUnit)
    expect(linuxCalls).toEqual([])

    // Linux installService rejects preserved user env var containing a newline or control char.
    const linuxPreservedDir = path.join(root, 'reject-linux-preserved')
    const { deps: linuxPreservedDeps, calls: linuxPreservedCalls } = makeDeps({
      dir: linuxPreservedDir,
    })
    const linuxPreservedUnit = serviceFile(linuxPreservedDeps)
    const existingWithBadEnv =
      '[Unit]\nDescription=Existing\n\n[Service]\nEnvironment="USER_BAD=line1\\nline2"\n'
    await mkdir(linuxPreservedDir, { recursive: true })
    await writeFile(linuxPreservedUnit, existingWithBadEnv)

    await expect(
      installService(linuxPreservedDeps, COMMAND, path.join(root, 'valid-data')),
    ).rejects.toThrow(ServiceError)
    expect(await readFile(linuxPreservedUnit, 'utf8')).toBe(existingWithBadEnv)
    expect(linuxPreservedCalls).toEqual([])

    // macOS installService rejects bad data/log path and bad preserved plist env without mutating.
    const macDir = path.join(root, 'reject-mac')
    const { deps: macDeps, calls: macCalls } = makeDeps({
      platform: 'darwin',
      uid: 501,
      dir: macDir,
      sleep: async () => {},
    })
    const macPlist = serviceFile(macDeps)
    const originalPlist = '<plist version="1.0"><dict><key>Keep</key><true/></dict></plist>\n'
    await mkdir(macDir, { recursive: true })
    await writeFile(macPlist, originalPlist)

    await expect(installService(macDeps, COMMAND, path.join(root, 'bad\x01data'))).rejects.toThrow(
      ServiceError,
    )
    expect(await readFile(macPlist, 'utf8')).toBe(originalPlist)
    expect(macCalls).toEqual([])

    const macPreservedDir = path.join(root, 'reject-mac-preserved')
    const { deps: macPreservedDeps, calls: macPreservedCalls } = makeDeps({
      platform: 'darwin',
      uid: 501,
      dir: macPreservedDir,
      sleep: async () => {},
    })
    const macPreservedPlist = serviceFile(macPreservedDeps)
    const plistWithNewlineEnv = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>USER_NOTE</key>
\t\t<string>a&#10;b</string>
\t</dict>
</dict>
</plist>
`
    await mkdir(macPreservedDir, { recursive: true })
    await writeFile(macPreservedPlist, plistWithNewlineEnv)

    await expect(
      installService(macPreservedDeps, COMMAND, path.join(root, 'mac-valid-data')),
    ).rejects.toThrow(ServiceError)
    expect(await readFile(macPreservedPlist, 'utf8')).toBe(plistWithNewlineEnv)
    expect(macPreservedCalls.some((c) => c.command === 'launchctl' && c.args[0] !== 'print')).toBe(
      false,
    )

    // Spaces, %, $, quotes, and Chinese characters stay valid on both Linux and macOS.
    const specialData = path.join(root, `数据 dir 100% $HOME "quoted" 'single'`)
    const specialCmd: ServiceCommand = {
      program: `/opt/kettu 100% $node/bin/node`,
      args: [`/opt/kettu "中文"/main.cjs`, 'run'],
      env: { KETTU_DAEMON_SERVICE: '1', KETTU_DAEMON_DATA: specialData },
    }
    const okLinuxDir = path.join(root, 'ok-special-linux')
    const { deps: okLinuxDeps } = makeDeps({ dir: okLinuxDir })
    await installService(okLinuxDeps, specialCmd, specialData)
    expect(await readFile(serviceFile(okLinuxDeps), 'utf8')).toContain('100%%')

    const okMacDir = path.join(root, 'ok-special-mac')
    const { deps: okMacDeps } = makeDeps({
      platform: 'darwin',
      uid: 501,
      dir: okMacDir,
      sleep: async () => {},
    })
    await installService(okMacDeps, specialCmd, specialData)
    expect(await readFile(serviceFile(okMacDeps), 'utf8')).toContain('数据 dir 100% $HOME')
  })
})
