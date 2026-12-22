import type { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrivateRun, PRIVATE_DIR_TOKEN } from './private-run'
import {
  buildWindowsInspectScript,
  endGateway,
  gatewayDeps,
  HERMES_HOME_FOLDER,
  homeFromEnvironmentText,
  inspectWindowsProcess,
  isGatewayCommand,
  killWindowsProcessTree,
  ownedGatewayPid,
  parseWindowsProcessInfo,
  readGatewayRecord,
  runGatewayStopCommand,
  stopHermesGateway,
  stopLeftoverGateways,
  type GatewayDeps,
  type ProcessInfo,
} from './hermes-gateway'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-hermes-gateway-')))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const DAEMON_COMMAND =
  '/opt/hermes/venv/bin/python -m hermes_cli.main --profile default gateway run --quiet --idle-exit'
const WINDOWS_DAEMON_COMMAND =
  'C:\\Windows\\system32\\cmd.exe /d /s /c ""C:\\Users\\me\\.local\\bin\\hermes.cmd" gateway run"'
const FILETIME_EPOCH_MS = 11_644_473_600_000

function toWindowsFileTime(epochMs: number): string {
  return String((BigInt(Math.trunc(epochMs)) + BigInt(FILETIME_EPOCH_MS)) * 10_000n)
}

/** A fake system of processes: which run, what they are, and the signals they were sent. */
function fakeSystem(
  processes: Record<number, ProcessInfo | null>,
  options: { platform?: GatewayDeps['platform'] } = {},
) {
  const platform = options.platform ?? 'linux'
  const alive = new Set(
    Object.entries(processes)
      .filter(([, info]) => info !== null)
      .map(([pid]) => Number(pid)),
  )
  const signals: Array<[number, string]> = []
  const killedTrees: number[] = []
  const ran: Array<{
    command: string
    args: readonly string[]
    env: Record<string, string | undefined>
  }> = []
  const stubborn = new Set<number>()
  const deps: GatewayDeps = {
    platform,
    inspect: (pid) => Promise.resolve(alive.has(pid) ? (processes[pid] ?? null) : null),
    alive: (pid) => alive.has(pid),
    signal: (pid, signal) => {
      signals.push([pid, signal])
      // A process leaves on SIGTERM unless it is told to stay.
      if (signal === 'SIGKILL' || !stubborn.has(pid)) alive.delete(pid)
    },
    ...(platform === 'win32'
      ? {
          killTree: async (pid) => {
            killedTrees.push(pid)
            if (!stubborn.has(pid)) alive.delete(pid)
          },
        }
      : {}),
    sleep: () => Promise.resolve(),
    run: (command, args, env) => {
      ran.push({ command, args, env })
      return Promise.resolve()
    },
    ownPid: 1234,
  }
  return { deps, signals, killedTrees, ran, alive, stubborn }
}

async function writeRecord(
  home: string,
  record: Record<string, unknown>,
  writtenAt = Date.now(),
): Promise<void> {
  await mkdir(home, { recursive: true })
  const file = path.join(home, 'gateway.pid')
  await writeFile(file, JSON.stringify(record))
  const time = new Date(writtenAt)
  await utimes(file, time, time)
}

function record(home: string, pid: number, extra: Record<string, unknown> = {}) {
  return {
    pid,
    kind: 'hermes-gateway',
    argv: DAEMON_COMMAND.split(' '),
    hermes_home: home,
    ...extra,
  }
}

const NOW = Date.now()
const DAEMON: ProcessInfo = { command: DAEMON_COMMAND, startedAt: NOW - 5_000, home: null }

describe('the command line of a gateway', () => {
  it.each([
    [DAEMON_COMMAND, true],
    [WINDOWS_DAEMON_COMMAND, true],
    ['"C:\\Users\\me\\hermes\\venv\\Scripts\\python.exe" -m hermes_cli.main gateway run', true],
    ['C:\\Users\\me\\AppData\\Roaming\\npm\\hermes.cmd "gateway" "run"', true],
    ['C:\\Windows\\system32\\cmd.exe /d /s /c ""C:\\bin\\hermes.bat" "gateway" "run""', true],
    ['python -m hermes_cli.main gateway run', true],
    ['/Users/me/.local/bin/hermes gateway run', true],
    ['/Users/me/.local/bin/hermes gateway stop', false],
    ['C:\\Windows\\system32\\cmd.exe /d /s /c ""C:\\bin\\hermes.cmd" gateway stop --yes"', false],
    ['/Users/me/.local/bin/hermes gateway status', false],
    ['/Users/me/.local/bin/hermes gateway runner', false],
    ['python -m hermes_cli.main acp', false],
    ['/usr/bin/python3 other.py gateway run', false],
    ['sleep 100', false],
  ])('%s -> %s', (command, expected) => {
    expect(isGatewayCommand(command)).toBe(expected)
  })
})

describe('the home in the environment ps prints', () => {
  const home = '/Users/me/Library/Application Support/Kettu/provider-runs/run-abc/home'

  it('is the expected home even where its path holds spaces', () => {
    const text = `python main.py gateway run LANG=C HERMES_HOME=${home} PATH=/usr/bin`

    expect(homeFromEnvironmentText(text, home)).toBe(home)
    expect(homeFromEnvironmentText(`x HERMES_HOME=${home}`, home)).toBe(home)
  })

  it('is another home when the environment names one, whose path is cut at its first space', () => {
    expect(
      homeFromEnvironmentText('python gateway run HERMES_HOME=/Users/me/.hermes PATH=/bin', home),
    ).toBe('/Users/me/.hermes')
    // A home that only starts like the expected one is another.
    expect(
      homeFromEnvironmentText('x HERMES_HOME=/runs/run-abc/home-2 PATH=/bin', '/runs/run-abc/home'),
    ).toBe('/runs/run-abc/home-2')
  })

  it('is unknown when the environment names none or is not shown', () => {
    expect(homeFromEnvironmentText('python gateway run', home)).toBeNull()
    expect(homeFromEnvironmentText('python NOT_HERMES_HOME=/x gateway run', home)).toBeNull()
  })
})

describe('the record of a gateway', () => {
  it('is read from a file of the home that says it is a gateway of that home', async () => {
    const home = path.join(await tempDir(), 'home')
    await writeRecord(home, record(home, 4242))

    expect(await readGatewayRecord(home)).toMatchObject({ pid: 4242, home })
  })

  it.each([
    ['another kind', (home: string) => record(home, 4242, { kind: 'dashboard' })],
    ['another home', () => record('/Users/me/.hermes', 4242)],
    ['no home', (home: string) => ({ ...record(home, 4242), hermes_home: undefined })],
    ['a pid of 1', (home: string) => record(home, 1)],
    ['a pid that is not a number', (home: string) => record(home, 4242, { pid: '4242' })],
    ['a bare pid', () => 4242],
  ])('is none for a record with %s', async (_name, make) => {
    const home = path.join(await tempDir(), 'home')
    await writeRecord(home, make(home) as Record<string, unknown>)

    expect(await readGatewayRecord(home)).toBeNull()
  })

  it('is none for a record that is a link, which leads to the home of someone else', async () => {
    const root = await tempDir()
    const user = path.join(root, 'user')
    const home = path.join(root, 'run', 'home')
    await writeRecord(user, record(user, 4242))
    await mkdir(home, { recursive: true })
    await symlink(path.join(user, 'gateway.pid'), path.join(home, 'gateway.pid'))

    expect(await readGatewayRecord(home)).toBeNull()
    expect(await readGatewayRecord(user)).not.toBeNull()
  })

  it('matches case-insensitive and extended-length Windows paths in hermes_home', async () => {
    const home = path.join(await tempDir(), 'RunHome')
    await writeRecord(home, record(home.toUpperCase(), 4242))
    expect(await readGatewayRecord(home, 'win32')).toMatchObject({ pid: 4242 })

    await writeRecord(home, record(`\\\\?\\${home}`, 4242))
    expect(await readGatewayRecord(home, 'win32')).toMatchObject({ pid: 4242 })
  })
})

describe('which process may be stopped', () => {
  async function homeWith(pid: number, written = NOW): Promise<string> {
    const home = path.join(await tempDir(), 'home')
    await writeRecord(home, record(home, pid), written)
    return home
  }

  it('is the one the home records, while it still runs as a gateway', async () => {
    const home = await homeWith(4242)
    const { deps } = fakeSystem({ 4242: DAEMON })

    expect(await ownedGatewayPid(home, deps)).toBe(4242)
  })

  it('is none when the process is gone, or is no gateway any more', async () => {
    const home = await homeWith(4242)

    expect(await ownedGatewayPid(home, fakeSystem({ 4242: null }).deps)).toBeNull()
    expect(
      await ownedGatewayPid(
        home,
        fakeSystem({ 4242: { command: 'node server.js', startedAt: NOW - 5_000, home: null } })
          .deps,
      ),
    ).toBeNull()
    expect(
      await ownedGatewayPid(
        home,
        fakeSystem({
          4242: {
            command: '/usr/local/bin/hermes gateway stop',
            startedAt: NOW - 5_000,
            home: null,
          },
        }).deps,
      ),
    ).toBeNull()
  })

  it('is none for a process that started after the record was written, whose number was reused', async () => {
    const home = await homeWith(4242, NOW - 60_000)
    const { deps } = fakeSystem({ 4242: { ...DAEMON, startedAt: NOW - 1_000 } })

    expect(await ownedGatewayPid(home, deps)).toBeNull()
  })

  it('is none when the start of the process cannot be read and nothing else proves it', async () => {
    const home = await homeWith(4242)
    const { deps } = fakeSystem({ 4242: { ...DAEMON, startedAt: null } })

    expect(await ownedGatewayPid(home, deps)).toBeNull()
  })

  it('is none for a gateway whose environment names another home, such as the one of the user', async () => {
    const home = await homeWith(4242)
    const { deps } = fakeSystem({
      4242: { ...DAEMON, startedAt: NOW - 1_000_000, home: '/Users/me/.hermes' },
    })

    expect(await ownedGatewayPid(home, deps)).toBeNull()
  })

  it('is the process whose environment names the home, however long ago it started', async () => {
    const home = await homeWith(4242)
    const { deps } = fakeSystem({ 4242: { ...DAEMON, startedAt: null, home } })

    expect(await ownedGatewayPid(home, deps)).toBe(4242)
  })

  it('is never the process of the host itself', async () => {
    const home = await homeWith(1234)
    const { deps } = fakeSystem({ 1234: DAEMON })

    expect(await ownedGatewayPid(home, deps)).toBeNull()
  })

  it('proves a Windows gateway via CIM command line and creation time, and fails closed otherwise', async () => {
    const home = await homeWith(4242, NOW)
    const startedAt = NOW - 5_000
    const cimOutput = `4242\t${toWindowsFileTime(startedAt)}\t${WINDOWS_DAEMON_COMMAND}\r\n`

    const winDeps = gatewayDeps({
      platform: 'win32',
      alive: (pid) => pid === 4242,
      inspect: (pid) =>
        inspectWindowsProcess(pid, {
          systemRoot: 'C:\\Windows',
          runToolFn: async () => cimOutput,
        }),
    })
    expect(await ownedGatewayPid(home, winDeps)).toBe(4242)

    // Fails closed when CIM inspection errors out or returns nothing.
    const failedInspectDeps = gatewayDeps({
      platform: 'win32',
      alive: (pid) => pid === 4242,
      inspect: (pid) =>
        inspectWindowsProcess(pid, {
          systemRoot: 'C:\\Windows',
          runToolFn: async () => {
            throw new Error('powershell failed')
          },
        }),
    })
    expect(await ownedGatewayPid(home, failedInspectDeps)).toBeNull()

    // Fails closed when the PID was reused after the record was written.
    const reusedDeps = gatewayDeps({
      platform: 'win32',
      alive: (pid) => pid === 4242,
      inspect: (pid) =>
        inspectWindowsProcess(pid, {
          systemRoot: 'C:\\Windows',
          runToolFn: async () =>
            `4242\t${toWindowsFileTime(NOW + 10_000)}\t${WINDOWS_DAEMON_COMMAND}\r\n`,
        }),
    })
    expect(await ownedGatewayPid(home, reusedDeps)).toBeNull()

    // Skips inspect completely when the recorded PID is already dead.
    let inspected = 0
    const deadDeps = gatewayDeps({
      platform: 'win32',
      alive: () => false,
      inspect: async () => {
        inspected += 1
        return DAEMON
      },
    })
    expect(await ownedGatewayPid(home, deadDeps)).toBeNull()
    expect(inspected).toBe(0)
  })
})

describe('Windows CIM inspection, taskkill, and .cmd stop command', () => {
  it('parses Windows CIM output with exact FileTime conversion and skips banners', () => {
    const startedAt = 1_767_225_600_123
    const raw = [
      'WARNING: startup noise',
      `\uFEFF4242\t${toWindowsFileTime(startedAt)}\t${WINDOWS_DAEMON_COMMAND}`,
    ].join('\r\n')

    expect(parseWindowsProcessInfo(raw, 4242)).toEqual({
      command: WINDOWS_DAEMON_COMMAND,
      startedAt,
      home: null,
    })
    expect(parseWindowsProcessInfo(raw, 9999)).toBeNull()
    expect(
      parseWindowsProcessInfo(`4242\t${toWindowsFileTime(startedAt)}\t   \r\n`, 4242),
    ).toBeNull()
    expect(parseWindowsProcessInfo(`4242\t0\t${WINDOWS_DAEMON_COMMAND}\r\n`, 4242)).toEqual({
      command: WINDOWS_DAEMON_COMMAND,
      startedAt: null,
      home: null,
    })
  })

  it('invokes PowerShell CIM query for a single pid with SystemRoot and PATH fallback', async () => {
    const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = []
    const startedAt = NOW - 3_000
    const info = await inspectWindowsProcess(4242, {
      systemRoot: 'C:\\Windows',
      timeoutMs: 8_000,
      runToolFn: async (file, args, timeoutMs) => {
        calls.push({ file, args, timeoutMs })
        return `4242\t${toWindowsFileTime(startedAt)}\t${WINDOWS_DAEMON_COMMAND}\r\n`
      },
    })

    expect(info).toEqual({ command: WINDOWS_DAEMON_COMMAND, startedAt, home: null })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(calls[0]!.timeoutMs).toBe(8_000)
    expect(calls[0]!.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    const decoded = Buffer.from(calls[0]!.args[3]!, 'base64').toString('utf16le')
    expect(decoded).toBe(buildWindowsInspectScript(4242))
    expect(decoded).toContain('ProcessId = 4242')

    const fallbackCalls: string[] = []
    await inspectWindowsProcess(4242, {
      systemRoot: '',
      runToolFn: async (file) => {
        fallbackCalls.push(file)
        return ''
      },
    })
    expect(fallbackCalls).toEqual(['powershell.exe'])
  })

  it('runs taskkill.exe /T /F /PID on Windows, ignores already-gone exit, and propagates timeouts', async () => {
    const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = []
    await killWindowsProcessTree(4242, {
      systemRoot: 'C:\\Windows',
      timeoutMs: 9_000,
      runToolFn: async (file, args, timeoutMs) => {
        calls.push({ file, args, timeoutMs })
        return ''
      },
    })
    expect(calls).toEqual([
      {
        file: 'C:\\Windows\\System32\\taskkill.exe',
        args: ['/T', '/F', '/PID', '4242'],
        timeoutMs: 9_000,
      },
    ])

    // Already-exited process error (non-zero exit code without ETIMEDOUT/ENOENT) resolves cleanly.
    await expect(
      killWindowsProcessTree(4242, {
        systemRoot: '',
        runToolFn: async (file) => {
          expect(file).toBe('taskkill')
          throw Object.assign(new Error('not found'), { code: 128 })
        },
      }),
    ).resolves.toBeUndefined()

    // Timeout propagates so callers know termination did not finish.
    await expect(
      killWindowsProcessTree(4242, {
        systemRoot: 'C:\\Windows',
        runToolFn: async () => {
          throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
        },
      }),
    ).rejects.toMatchObject({ code: 'ETIMEDOUT' })
  })

  it('spawns Windows .cmd and .bat wrappers through cmd.exe with quoted arguments and kills hung trees on timeout', async () => {
    const spawned: Array<{
      file: string
      args: readonly string[]
      options: Record<string, unknown>
    }> = []
    const fakeSpawn = ((
      file: string,
      args: readonly string[],
      options: Record<string, unknown>,
    ) => {
      spawned.push({ file, args, options })
      const child = Object.assign(new EventEmitter(), {
        pid: 7777,
        kill: () => true,
      })
      queueMicrotask(() => child.emit('close', 0, null))
      return child as unknown as ChildProcess
    }) as unknown as typeof spawn

    await runGatewayStopCommand(
      'C:\\Program Files\\Hermes\\hermes.cmd',
      ['--profile', 'my work', 'gateway', 'stop', '--yes'],
      { HERMES_HOME: 'C:\\runs\\run-1\\home', UNUSED: undefined },
      'C:\\runs\\run-1',
      5_000,
      { platform: 'win32', spawnProcess: fakeSpawn },
    )

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.file).toBe(process.env.comspec ?? 'cmd.exe')
    expect(spawned[0]!.args).toEqual([
      '/e:on',
      '/v:off',
      '/d',
      '/s',
      '/c',
      '""C:\\Program Files\\Hermes\\hermes.cmd" --profile "my work" gateway stop --yes"',
    ])
    expect(spawned[0]!.options).toMatchObject({
      cwd: 'C:\\runs\\run-1',
      stdio: 'ignore',
      detached: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: { HERMES_HOME: 'C:\\runs\\run-1\\home' },
    })

    // `.exe` on Windows does not go through cmd.exe.
    await runGatewayStopCommand(
      'C:\\Program Files\\Hermes\\hermes.exe',
      ['gateway', 'stop', '--yes'],
      {},
      'C:\\runs\\run-1',
      5_000,
      { platform: 'win32', spawnProcess: fakeSpawn },
    )
    expect(spawned[1]!.file).toBe('C:\\Program Files\\Hermes\\hermes.exe')
    expect(spawned[1]!.args).toEqual(['gateway', 'stop', '--yes'])
    expect(spawned[1]!.options.windowsVerbatimArguments).toBe(false)

    // A hung `.bat` stop command gets its process tree killed on timeout and waits for exit.
    const killedPids: number[] = []
    let releaseKill!: () => void
    const killFinished = new Promise<void>((resolve) => {
      releaseKill = resolve
    })
    let hungChild!: EventEmitter & { pid: number; kill: () => boolean }
    const hangingSpawn = (() => {
      hungChild = Object.assign(new EventEmitter(), {
        pid: 8888,
        kill: () => true,
      })
      return hungChild as unknown as ChildProcess
    }) as unknown as typeof spawn

    let settled = false
    const runPromise = runGatewayStopCommand(
      'C:\\bin\\hermes.bat',
      ['gateway', 'stop', '--yes'],
      {},
      'C:\\runs\\run-1',
      20,
      {
        platform: 'win32',
        spawnProcess: hangingSpawn,
        killGraceMs: 200,
        killTree: async (pid) => {
          killedPids.push(pid)
          hungChild.emit('exit', 1, null)
          await killFinished
        },
      },
    ).then(() => {
      settled = true
    })

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(killedPids).toEqual([8888])
    // Must not resolve while `taskkill /T /F` is still terminating child processes.
    expect(settled).toBe(false)
    releaseKill()
    await runPromise
    expect(settled).toBe(true)

    // Synchronous spawn failures and async spawn errors without a pid resolve cleanly.
    await expect(
      runGatewayStopCommand(
        'C:\\bin\\hermes.cmd',
        ['gateway', 'stop', '--yes'],
        {},
        'C:\\runs\\run-1',
        5_000,
        {
          platform: 'win32',
          spawnProcess: (() => {
            throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
          }) as unknown as typeof spawn,
        },
      ),
    ).resolves.toBeUndefined()

    await expect(
      runGatewayStopCommand(
        'C:\\bin\\hermes.cmd',
        ['gateway', 'stop', '--yes'],
        {},
        'C:\\runs\\run-1',
        5_000,
        {
          platform: 'win32',
          spawnProcess: (() => {
            const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true })
            queueMicrotask(() =>
              child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
            )
            return child as unknown as ChildProcess
          }) as unknown as typeof spawn,
        },
      ),
    ).resolves.toBeUndefined()
  })
})

describe('ending a gateway', () => {
  async function homeWith(pid: number): Promise<string> {
    const home = path.join(await tempDir(), 'home')
    await writeRecord(home, record(home, pid))
    return home
  }

  it('signals the gateway of the home with SIGTERM, and with nothing else when it leaves', async () => {
    const home = await homeWith(4242)
    const { deps, signals } = fakeSystem({ 4242: DAEMON })

    expect(await endGateway(home, deps)).toBe('stopped')
    expect(signals).toEqual([[4242, 'SIGTERM']])
  })

  it('kills a gateway that stays, once it still proves to be the one', async () => {
    const home = await homeWith(4242)
    const { deps, signals, stubborn } = fakeSystem({ 4242: DAEMON })
    stubborn.add(4242)

    expect(await endGateway(home, deps)).toBe('killed')
    expect(signals).toEqual([
      [4242, 'SIGTERM'],
      [4242, 'SIGKILL'],
    ])
  })

  it('does not kill a process that took the number of a gateway that left in the meantime', async () => {
    const home = await homeWith(4242)
    const system = fakeSystem({ 4242: DAEMON })
    system.stubborn.add(4242)
    const inspect = system.deps.inspect
    let inspected = 0
    system.deps.inspect = (pid, expected) => {
      inspected += 1
      return inspected === 1
        ? inspect(pid, expected)
        : Promise.resolve({ command: 'vim notes.txt', startedAt: Date.now(), home: null })
    }

    expect(await endGateway(home, system.deps)).toBe('left')
    expect(system.signals).toEqual([[4242, 'SIGTERM']])
  })

  it('does nothing for a home with no gateway of its own', async () => {
    const home = path.join(await tempDir(), 'home')
    await mkdir(home, { recursive: true })
    const { deps, signals } = fakeSystem({ 4242: DAEMON })

    expect(await endGateway(home, deps)).toBe('none')
    expect(signals).toEqual([])
  })

  it('kills the Windows process tree and waits for exit polls before returning killed', async () => {
    const home = await homeWith(4242)
    const winDaemon: ProcessInfo = {
      command: WINDOWS_DAEMON_COMMAND,
      startedAt: NOW - 5_000,
      home: null,
    }
    const system = fakeSystem({ 4242: winDaemon }, { platform: 'win32' })
    let aliveChecksAfterKill = 0
    let killInvoked = false
    system.deps.killTree = async (pid) => {
      system.killedTrees.push(pid)
      killInvoked = true
    }
    system.deps.alive = (pid) => {
      if (pid !== 4242) return false
      if (!killInvoked) return true
      aliveChecksAfterKill += 1
      return aliveChecksAfterKill < 3
    }

    expect(await endGateway(home, system.deps)).toBe('killed')
    expect(system.killedTrees).toEqual([4242])
    expect(system.signals).toEqual([])
    expect(aliveChecksAfterKill).toBe(3)
  })

  it('returns left on Windows when taskkill fails and the gateway stays alive', async () => {
    const home = await homeWith(4242)
    const winDaemon: ProcessInfo = {
      command: WINDOWS_DAEMON_COMMAND,
      startedAt: NOW - 5_000,
      home: null,
    }
    const system = fakeSystem({ 4242: winDaemon }, { platform: 'win32' })
    system.deps.killTree = async () => {
      throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
    }

    expect(await endGateway(home, system.deps)).toBe('left')
  })
})

describe('stopping the gateway of a session that ended', () => {
  it('asks Hermes to stop it in the home of the session first, then ends what is left', async () => {
    const home = path.join(await tempDir(), 'home')
    await writeRecord(home, record(home, 4242))
    const { deps, ran, signals } = fakeSystem({ 4242: DAEMON })
    // Hermes' own stop leaves the gateway running, as when it refuses or gives up.
    const order: string[] = []
    const run = deps.run
    deps.run = (...args) => {
      order.push('stop')
      return run(...args)
    }
    const signal = deps.signal
    deps.signal = (pid, name) => {
      order.push(`signal ${name}`)
      signal(pid, name)
    }

    await stopHermesGateway({
      home,
      command: '/opt/hermes/bin/hermes',
      args: ['--profile', 'work'],
      env: { PATH: '/usr/bin', HERMES_HOME: '/Users/me/.hermes', KETTU_KEY: 'sk-secret' },
      deps,
    })

    expect(ran).toHaveLength(1)
    expect(ran[0]!.command).toBe('/opt/hermes/bin/hermes')
    expect(ran[0]!.args).toEqual(['--profile', 'work', 'gateway', 'stop', '--yes'])
    // Whatever home the environment of the session had, the stop is for the home of the session.
    expect(ran[0]!.env.HERMES_HOME).toBe(home)
    expect(order).toEqual(['stop', 'signal SIGTERM'])
    expect(signals).toEqual([[4242, 'SIGTERM']])
  })

  it('does not even start Hermes for a home no gateway was ever started for', async () => {
    const home = path.join(await tempDir(), 'home')
    await mkdir(home, { recursive: true })
    const { deps, ran } = fakeSystem({})

    await stopHermesGateway({ home, command: 'hermes', args: [], env: {}, deps })

    expect(ran).toEqual([])
  })

  it('leaves the gateway of the user alone when the record of the home names it', async () => {
    const root = await tempDir()
    const home = path.join(root, 'run', 'home')
    const user = path.join(root, 'user')
    await writeRecord(user, record(user, 777))
    await writeRecord(home, record(user, 777))
    const { deps, signals } = fakeSystem({ 777: DAEMON })

    await stopHermesGateway({ home, command: 'hermes', args: [], env: {}, deps })

    expect(signals).toEqual([])
  })

  it('on Windows deduplicates HERMES_HOME case variants and kills a .cmd gateway tree that survives stop', async () => {
    const home = path.join(await tempDir(), 'home')
    await writeRecord(home, record(home, 4242))
    const winDaemon: ProcessInfo = {
      command: WINDOWS_DAEMON_COMMAND,
      startedAt: NOW - 5_000,
      home: null,
    }
    const system = fakeSystem({ 4242: winDaemon }, { platform: 'win32' })
    const warnings: string[] = []

    await stopHermesGateway({
      home,
      command: 'C:\\Users\\me\\.local\\bin\\hermes.cmd',
      args: ['--profile', 'work'],
      env: { hermes_home: 'C:\\Users\\me\\.hermes', PATH: 'C:\\Windows\\System32' },
      platform: 'win32',
      deps: system.deps,
      log: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
    })

    expect(system.ran).toHaveLength(1)
    expect(system.ran[0]!.env.HERMES_HOME).toBe(home)
    expect(system.ran[0]!.env.hermes_home).toBeUndefined()
    expect(system.ran[0]!.env.HERMES_DISABLE_LAZY_INSTALLS).toBe('1')
    expect(system.killedTrees).toEqual([4242])
    expect(system.alive.has(4242)).toBe(false)
    expect(warnings).toHaveLength(1)
  })

  it('waits for a gateway that unlinked gateway.pid before exiting and force-kills if it hangs', async () => {
    // Case 1: gateway removes gateway.pid during stop and exits after 2 polls (no kill needed).
    const homeGraceful = path.join(await tempDir(), 'home-graceful')
    await writeRecord(homeGraceful, record(homeGraceful, 4242))
    const winDaemon: ProcessInfo = {
      command: WINDOWS_DAEMON_COMMAND,
      startedAt: NOW - 5_000,
      home: null,
    }
    const graceful = fakeSystem({ 4242: winDaemon }, { platform: 'win32' })
    let pollsAfterStop = 0
    let stopCompleted = false
    graceful.deps.run = async () => {
      await rm(path.join(homeGraceful, 'gateway.pid'), { force: true })
      stopCompleted = true
    }
    graceful.deps.alive = (pid) => {
      if (pid !== 4242) return false
      if (!stopCompleted) return true
      pollsAfterStop += 1
      return pollsAfterStop < 3
    }

    await stopHermesGateway({
      home: homeGraceful,
      command: 'C:\\bin\\hermes.cmd',
      args: [],
      env: {},
      platform: 'win32',
      deps: graceful.deps,
    })

    expect(pollsAfterStop).toBe(3)
    expect(graceful.killedTrees).toEqual([])

    // Case 2: gateway removes gateway.pid during stop but stays stuck past the grace period.
    const homeHung = path.join(await tempDir(), 'home-hung')
    await writeRecord(homeHung, record(homeHung, 4343))
    const hung = fakeSystem({ 4343: winDaemon }, { platform: 'win32' })
    hung.deps.run = async () => {
      await rm(path.join(homeHung, 'gateway.pid'), { force: true })
    }

    await stopHermesGateway({
      home: homeHung,
      command: 'C:\\bin\\hermes.cmd',
      args: [],
      env: {},
      platform: 'win32',
      deps: hung.deps,
    })

    expect(hung.killedTrees).toEqual([4343])
    expect(hung.alive.has(4343)).toBe(false)

    // Case 3: gateway removes gateway.pid and exits, and an unrelated process reuses its PID.
    const homeReused = path.join(await tempDir(), 'home-reused')
    await writeRecord(homeReused, record(homeReused, 4444))
    const reused = fakeSystem({ 4444: winDaemon }, { platform: 'win32' })
    let stoppedOnce = false
    reused.deps.run = async () => {
      await rm(path.join(homeReused, 'gateway.pid'), { force: true })
      stoppedOnce = true
    }
    reused.deps.inspect = async (pid) =>
      pid === 4444
        ? stoppedOnce
          ? { command: 'C:\\Windows\\System32\\notepad.exe', startedAt: NOW + 1_000, home: null }
          : winDaemon
        : null

    await stopHermesGateway({
      home: homeReused,
      command: 'C:\\bin\\hermes.cmd',
      args: [],
      env: {},
      platform: 'win32',
      deps: reused.deps,
    })

    expect(reused.killedTrees).toEqual([])
    expect(reused.alive.has(4444)).toBe(true)
  })

  it('stops a Windows .cmd gateway tree, waits for exit, and safely removes a transiently locked session folder', async () => {
    const root = await tempDir()
    const runs = path.join(root, 'provider-runs')
    const sleeps: number[] = []
    let gatewayRunning = true
    let releaseDelayChecks = 2
    let removeAttemptsBeforeUnlock = 2

    const run = await createPrivateRun(runs, {
      files: { 'home/config.yaml': 'model: {}\n' },
      env: { HERMES_HOME: `${PRIVATE_DIR_TOKEN}/${HERMES_HOME_FOLDER}` },
      args: [],
      platform: 'win32',
      cleanup: {
        retryDelaysMs: [10, 20, 40],
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        removeDir: async (target) => {
          if (gatewayRunning || removeAttemptsBeforeUnlock > 0) {
            removeAttemptsBeforeUnlock -= 1
            throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${target}'`), {
              code: 'EBUSY',
            })
          }
          await rm(target, { recursive: true, force: true })
        },
      },
    })

    const home = path.join(run.dir, HERMES_HOME_FOLDER)
    await writeRecord(home, record(home, 5150))

    const spawnedStop: Array<{ file: string; args: readonly string[]; verbatim: unknown }> = []
    const killedPids: number[] = []
    const fakeSpawn = ((
      file: string,
      args: readonly string[],
      options: Record<string, unknown>,
    ) => {
      spawnedStop.push({ file, args, verbatim: options.windowsVerbatimArguments })
      const child = Object.assign(new EventEmitter(), { pid: 9001, kill: () => true })
      queueMicrotask(() => child.emit('close', 0, null))
      return child as unknown as ChildProcess
    }) as unknown as typeof spawn

    const winDeps = gatewayDeps({
      platform: 'win32',
      alive: (pid) => {
        if (pid !== 5150) return false
        if (killedPids.includes(5150) && releaseDelayChecks > 0) {
          releaseDelayChecks -= 1
          if (releaseDelayChecks === 0) gatewayRunning = false
        }
        return gatewayRunning
      },
      inspect: (pid) =>
        inspectWindowsProcess(pid, {
          systemRoot: 'C:\\Windows',
          runToolFn: async () =>
            `5150\t${toWindowsFileTime(NOW - 4_000)}\t${WINDOWS_DAEMON_COMMAND}\r\n`,
        }),
      killTree: async (pid) => {
        await killWindowsProcessTree(pid, {
          systemRoot: 'C:\\Windows',
          runToolFn: async (file, args) => {
            expect(file).toBe('C:\\Windows\\System32\\taskkill.exe')
            expect(args).toEqual(['/T', '/F', '/PID', '5150'])
            killedPids.push(pid)
            return ''
          },
        })
      },
      sleep: async () => {},
      run: (command, args, env, cwd, timeoutMs) =>
        runGatewayStopCommand(command, args, env, cwd, timeoutMs, {
          platform: 'win32',
          spawnProcess: fakeSpawn,
        }),
    })

    await stopHermesGateway({
      home,
      command: 'C:\\Program Files\\Hermes\\hermes.cmd',
      args: [],
      env: { hermes_home: 'C:\\Users\\me\\.hermes' },
      platform: 'win32',
      deps: winDeps,
    })

    expect(spawnedStop).toEqual([
      {
        file: process.env.comspec ?? 'cmd.exe',
        args: [
          '/e:on',
          '/v:off',
          '/d',
          '/s',
          '/c',
          '""C:\\Program Files\\Hermes\\hermes.cmd" gateway stop --yes"',
        ],
        verbatim: true,
      },
    ])
    expect(killedPids).toEqual([5150])
    expect(gatewayRunning).toBe(false)

    // Session folder removal retries transient post-exit EBUSY locks and cleans up completely.
    await run.remove()
    expect(sleeps).toEqual([10, 20])
    await expect(realpath(run.dir)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('the gateways a crash left running', () => {
  it('ends the ones recorded in a run folder of Kettu, and no other', async () => {
    const root = await tempDir()
    const runs = path.join(root, 'provider-runs')
    const first = path.join(runs, 'run-aaaa', HERMES_HOME_FOLDER)
    const second = path.join(runs, 'run-bbbb', HERMES_HOME_FOLDER)
    const user = path.join(root, 'user')
    await writeRecord(first, record(first, 101))
    await writeRecord(second, record(second, 102))
    await writeRecord(user, record(user, 103))
    const { deps, signals } = fakeSystem({ 101: DAEMON, 102: DAEMON, 103: DAEMON })

    expect(await stopLeftoverGateways(runs, { deps })).toBe(2)
    expect(signals.sort()).toEqual([
      [101, 'SIGTERM'],
      [102, 'SIGTERM'],
    ])
  })

  it('never takes the gateway of the user for one of a run, whatever a record claims', async () => {
    const root = await tempDir()
    const runs = path.join(root, 'provider-runs')
    const home = path.join(runs, 'run-aaaa', HERMES_HOME_FOLDER)
    const user = path.join(root, 'user')
    // A record of a run that names the home of the user, and a gateway that runs on that home.
    await writeRecord(home, record(user, 103))
    const { deps, signals } = fakeSystem({ 103: { ...DAEMON, home: user } })

    expect(await stopLeftoverGateways(runs, { deps })).toBe(0)
    expect(signals).toEqual([])
  })

  it('does not follow a run folder that is a link out of the folder of runs', async () => {
    const root = await tempDir()
    const runs = path.join(root, 'provider-runs')
    const user = path.join(root, 'user')
    await writeRecord(
      path.join(user, HERMES_HOME_FOLDER),
      record(path.join(user, HERMES_HOME_FOLDER), 104),
    )
    await mkdir(runs, { recursive: true })
    await symlink(user, path.join(runs, 'run-cccc'))
    const { deps, signals } = fakeSystem({ 104: DAEMON })

    expect(await stopLeftoverGateways(runs, { deps })).toBe(0)
    expect(signals).toEqual([])
  })

  it('has nothing to do where there is no folder of runs', async () => {
    const root = await tempDir()

    expect(
      await stopLeftoverGateways(path.join(root, 'missing'), { deps: fakeSystem({}).deps }),
    ).toBe(0)
  })

  it('kills leftover Windows gateway process trees across run folders without touching the user gateway', async () => {
    const root = await tempDir()
    const runs = path.join(root, 'provider-runs')
    const first = path.join(runs, 'run-aaaa', HERMES_HOME_FOLDER)
    const second = path.join(runs, 'run-bbbb', HERMES_HOME_FOLDER)
    const otherRun = path.join(runs, 'run-other')
    const user = path.join(root, 'user')
    await writeRecord(first, record(first, 201))
    await writeRecord(second, record(second, 202))
    await mkdir(otherRun, { recursive: true })
    await writeRecord(user, record(user, 203))
    const winDaemon: ProcessInfo = {
      command: WINDOWS_DAEMON_COMMAND,
      startedAt: NOW - 5_000,
      home: null,
    }
    const system = fakeSystem(
      { 201: winDaemon, 202: winDaemon, 203: winDaemon },
      { platform: 'win32' },
    )

    expect(await stopLeftoverGateways(runs, { platform: 'win32', deps: system.deps })).toBe(2)
    expect(system.killedTrees.sort((a, b) => a - b)).toEqual([201, 202])
    expect(system.alive.has(201)).toBe(false)
    expect(system.alive.has(202)).toBe(false)
    expect(system.alive.has(203)).toBe(true)
  })
})
