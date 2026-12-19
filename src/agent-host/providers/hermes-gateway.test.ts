import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  endGateway,
  gatewayDeps,
  HERMES_HOME_FOLDER,
  homeFromEnvironmentText,
  isGatewayCommand,
  ownedGatewayPid,
  readGatewayRecord,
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

/** A fake system of processes: which run, what they are, and the signals they were sent. */
function fakeSystem(processes: Record<number, ProcessInfo | null>) {
  const alive = new Set(
    Object.entries(processes)
      .filter(([, info]) => info !== null)
      .map(([pid]) => Number(pid)),
  )
  const signals: Array<[number, string]> = []
  const ran: Array<{
    command: string
    args: readonly string[]
    env: Record<string, string | undefined>
  }> = []
  const deps: GatewayDeps = {
    platform: 'linux',
    inspect: (pid) => Promise.resolve(alive.has(pid) ? (processes[pid] ?? null) : null),
    alive: (pid) => alive.has(pid),
    signal: (pid, signal) => {
      signals.push([pid, signal])
      // A process leaves on SIGTERM unless it is told to stay.
      if (signal === 'SIGKILL' || !stubborn.has(pid)) alive.delete(pid)
    },
    sleep: () => Promise.resolve(),
    run: (command, args, env) => {
      ran.push({ command, args, env })
      return Promise.resolve()
    },
    ownPid: 1234,
  }
  const stubborn = new Set<number>()
  return { deps, signals, ran, alive, stubborn }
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
    ['python -m hermes_cli.main gateway run', true],
    ['/Users/me/.local/bin/hermes gateway run', true],
    ['/Users/me/.local/bin/hermes gateway stop', false],
    ['/Users/me/.local/bin/hermes gateway status', false],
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

  it('is none on Windows, where nothing can be proven', async () => {
    const home = await homeWith(4242)

    expect(await ownedGatewayPid(home, gatewayDeps({ platform: 'win32' }))).toBeNull()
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
})
