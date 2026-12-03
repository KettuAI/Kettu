import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  installService,
  restartService,
  serviceFile,
  ServiceError,
  SYSTEMD_UNIT,
  systemdUserEnv,
  uninstallService,
  type CommandResult,
  type ServiceCommand,
  type ServiceDeps,
} from './service'

// Unix sockets and systemd user directories do not apply on Windows, where the daemon does not run.
const describeUnix = describe.skipIf(process.platform === 'win32')

interface RecordedCall {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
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
  const deps: ServiceDeps = {
    platform: 'linux',
    home: path.join(root, 'home'),
    env: { PATH: '/usr/bin:/bin' },
    uid: 1000,
    username: 'alice',
    dir,
    runtimeRoot,
    run: async (command, args, env) => {
      const call: RecordedCall = { command, args, env }
      calls.push(call)
      return handler ? handler(call) : OK
    },
    ...overrides,
  }
  return { deps, calls, dir, runtimeRoot }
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
})
