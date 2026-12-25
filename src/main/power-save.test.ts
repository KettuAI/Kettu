import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  createPowerSaveBackend,
  IdleSleepBlocker,
  LINUX_SLEEP_INHIBITOR_COMMANDS,
  LinuxSleepInhibitorBackend,
  usesWaylandOzone,
  type PowerSaveBackend,
  type SleepInhibitorSpawn,
} from './power-save'

interface FakeInhibitorChild extends EventEmitter {
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn<() => void>> }
  stderr: EventEmitter
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  killed: boolean
  unref: ReturnType<typeof vi.fn<() => void>>
  kill: ReturnType<typeof vi.fn<(signal?: NodeJS.Signals | number) => boolean>>
}

function makeFakeChild(options: { killMarksKilled?: boolean } = {}): FakeInhibitorChild {
  const stdin = Object.assign(new EventEmitter(), {
    end: vi.fn<() => void>(),
  })
  const stderr = new EventEmitter()
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    unref: vi.fn<() => void>(),
    kill: vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => {
      if (options.killMarksKilled ?? true) {
        child.killed = true
      }
      return options.killMarksKilled ?? true
    }),
  })
  return child
}

function makeElectronBackend(): PowerSaveBackend & {
  active: Set<number>
  start: ReturnType<typeof vi.fn<(type: 'prevent-app-suspension') => number>>
  stop: ReturnType<typeof vi.fn<(id: number) => void>>
  isStarted: ReturnType<typeof vi.fn<(id: number) => boolean>>
} {
  let nextId = 1
  const active = new Set<number>()
  return {
    active,
    start: vi.fn<(type: 'prevent-app-suspension') => number>(() => {
      const id = nextId++
      active.add(id)
      return id
    }),
    stop: vi.fn((id: number) => {
      active.delete(id)
    }),
    isStarted: vi.fn((id: number) => active.has(id)),
  }
}

function enoent(command: string): NodeJS.ErrnoException {
  const err = new Error(`spawn ${command} ENOENT`) as NodeJS.ErrnoException
  err.code = 'ENOENT'
  return err
}

describe('usesWaylandOzone', () => {
  it('detects native Wayland sessions on Linux and returns false on macOS and Windows', () => {
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
      }),
    ).toBe(true)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-1' },
      }),
    ).toBe(true)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' },
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' },
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { DISPLAY: ':0' },
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: {},
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'darwin',
        env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'win32',
        env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
      }),
    ).toBe(false)
  })

  it('honors explicit --ozone-platform, --ozone-platform-hint, and ELECTRON_OZONE_PLATFORM_HINT', () => {
    const waylandEnv = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' }
    const x11Env = { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }

    // Explicit --ozone-platform=x11 forces XWayland so Electron does not use zwp_idle_inhibit.
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: waylandEnv,
        ozonePlatform: 'x11',
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: waylandEnv,
        ozonePlatform: 'x11',
        ozonePlatformHint: 'wayland',
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: x11Env,
        ozonePlatform: 'wayland',
      }),
    ).toBe(true)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: waylandEnv,
        ozonePlatform: 'headless',
      }),
    ).toBe(false)

    // --ozone-platform-hint and ELECTRON_OZONE_PLATFORM_HINT control auto-selection.
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: waylandEnv,
        ozonePlatformHint: 'x11',
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { ...waylandEnv, ELECTRON_OZONE_PLATFORM_HINT: 'x11' },
      }),
    ).toBe(false)
    // Empty CLI switch string (from app.commandLine.getSwitchValue) falls through to env hint.
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { ...waylandEnv, ELECTRON_OZONE_PLATFORM_HINT: 'x11' },
        ozonePlatform: '',
        ozonePlatformHint: '',
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { ...waylandEnv, ELECTRON_OZONE_PLATFORM_HINT: 'auto' },
      }),
    ).toBe(true)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: { ...waylandEnv, ELECTRON_OZONE_PLATFORM_HINT: 'wayland' },
        ozonePlatformHint: 'x11',
      }),
    ).toBe(false)
    expect(
      usesWaylandOzone({
        platform: 'linux',
        env: x11Env,
        ozonePlatformHint: 'wayland',
      }),
    ).toBe(true)
  })
})

describe('createPowerSaveBackend', () => {
  it('uses Electron powerSaveBlocker on macOS, Windows, Linux X11, and Linux XWayland', () => {
    const electronBackend = makeElectronBackend()
    const spawn = vi.fn<SleepInhibitorSpawn>()

    for (const opts of [
      { platform: 'darwin' as const, env: {} },
      { platform: 'win32' as const, env: {} },
      { platform: 'linux' as const, env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' } },
      {
        platform: 'linux' as const,
        env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
        ozonePlatform: 'x11',
      },
      {
        platform: 'linux' as const,
        env: {
          XDG_SESSION_TYPE: 'wayland',
          WAYLAND_DISPLAY: 'wayland-0',
          ELECTRON_OZONE_PLATFORM_HINT: 'x11',
        },
      },
    ]) {
      const selected = createPowerSaveBackend({ ...opts, electronBackend, spawn })
      expect(selected).toBe(electronBackend)
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it('uses LinuxSleepInhibitorBackend on Linux native Wayland without touching Electron powerSaveBlocker', () => {
    const electronBackend = makeElectronBackend()
    const spawned: { command: string; args: readonly string[]; child: FakeInhibitorChild }[] = []
    const spawn: SleepInhibitorSpawn = (command, args) => {
      const child = makeFakeChild()
      spawned.push({ command, args, child })
      queueMicrotask(() => child.emit('spawn'))
      return child as unknown as ChildProcess
    }

    const backend = createPowerSaveBackend({
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
      electronBackend,
      spawn,
    })

    expect(backend).toBeInstanceOf(LinuxSleepInhibitorBackend)
    const id = backend.start('prevent-app-suspension')
    expect(electronBackend.start).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.command).toBe('systemd-inhibit')
    expect(spawned[0]!.args).toContain('--what=sleep')
    expect(spawned[0]!.args.join(' ')).not.toContain('idle')

    backend.stop(id)
    expect(electronBackend.stop).not.toHaveBeenCalled()
  })
})

describe('LinuxSleepInhibitorBackend', () => {
  it('spawns systemd-inhibit with sleep-only block lock and releases cleanly via stdin EOF + SIGTERM', () => {
    const calls: { command: string; args: readonly string[]; options: SpawnOptions }[] = []
    const children: FakeInhibitorChild[] = []
    const spawn: SleepInhibitorSpawn = (command, args, options) => {
      calls.push({ command, args, options })
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const backend = new LinuxSleepInhibitorBackend({ spawn })
    const id = backend.start('prevent-app-suspension')

    expect(backend.isStarted(id)).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('systemd-inhibit')
    expect(calls[0]!.args).toEqual([
      '--what=sleep',
      '--who=Kettu',
      '--why=Prevent system sleep while Kettu tasks or remote access are active',
      '--mode=block',
      'cat',
    ])
    expect(calls[0]!.options.stdio).toEqual(['pipe', 'ignore', 'pipe'])
    expect(children[0]!.unref).toHaveBeenCalledTimes(1)

    children[0]!.emit('spawn')
    backend.stop(id)

    expect(backend.isStarted(id)).toBe(false)
    expect(children[0]!.stdin.end).toHaveBeenCalledTimes(1)
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGTERM')

    // Duplicate stop is a safe no-op.
    backend.stop(id)
    expect(children[0]!.stdin.end).toHaveBeenCalledTimes(1)
    expect(children[0]!.kill).toHaveBeenCalledTimes(1)
  })

  it('falls back across candidate binaries on ENOENT and caches the resolved binary', () => {
    const attempted: string[] = []
    const children: FakeInhibitorChild[] = []
    const spawn: SleepInhibitorSpawn = (command) => {
      attempted.push(command)
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const backend = new LinuxSleepInhibitorBackend({ spawn })
    const id1 = backend.start('prevent-app-suspension')
    expect(attempted).toEqual(['systemd-inhibit'])

    // First candidate missing -> falls back to /usr/bin/systemd-inhibit.
    children[0]!.emit('error', enoent('systemd-inhibit'))
    expect(attempted).toEqual(['systemd-inhibit', '/usr/bin/systemd-inhibit'])
    expect(backend.isStarted(id1)).toBe(true)

    // Second candidate succeeds -> cached for subsequent starts.
    children[1]!.emit('spawn')
    backend.stop(id1)

    const id2 = backend.start('prevent-app-suspension')
    expect(attempted).toEqual([
      'systemd-inhibit',
      '/usr/bin/systemd-inhibit',
      '/usr/bin/systemd-inhibit',
    ])
    expect(backend.isStarted(id2)).toBe(true)
    backend.stop(id2)
  })

  it('marks inhibitor unavailable when all candidate binaries are missing without spawning again', () => {
    const attempted: string[] = []
    const children: FakeInhibitorChild[] = []
    const warn = vi.fn()
    const spawn: SleepInhibitorSpawn = (command) => {
      attempted.push(command)
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const backend = new LinuxSleepInhibitorBackend({ spawn, log: { warn } })
    const id1 = backend.start('prevent-app-suspension')

    for (let i = 0; i < LINUX_SLEEP_INHIBITOR_COMMANDS.length; i++) {
      children[i]!.emit('error', enoent(LINUX_SLEEP_INHIBITOR_COMMANDS[i]!))
    }

    expect(attempted).toEqual([...LINUX_SLEEP_INHIBITOR_COMMANDS])
    expect(backend.isStarted(id1)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)

    // Subsequent starts no-op cleanly without spawning or repeating warnings.
    const id2 = backend.start('prevent-app-suspension')
    expect(backend.isStarted(id2)).toBe(false)
    expect(attempted).toHaveLength(LINUX_SLEEP_INHIBITOR_COMMANDS.length)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('handles synchronous spawn throws (ENOENT fallback and EPERM failure) safely', () => {
    const attempted: string[] = []
    const warn = vi.fn()
    const spawn: SleepInhibitorSpawn = (command) => {
      attempted.push(command)
      if (command === 'systemd-inhibit') {
        throw enoent(command)
      }
      const err = new Error('spawn EPERM') as NodeJS.ErrnoException
      err.code = 'EPERM'
      throw err
    }

    const backend = new LinuxSleepInhibitorBackend({ spawn, log: { warn } })
    const id = backend.start('prevent-app-suspension')

    expect(attempted).toEqual(['systemd-inhibit', '/usr/bin/systemd-inhibit'])
    expect(backend.isStarted(id)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('EPERM')
  })

  it('clears active state and logs once when systemd-inhibit exits unexpectedly with stderr', () => {
    const children: FakeInhibitorChild[] = []
    const warn = vi.fn()
    const spawn: SleepInhibitorSpawn = () => {
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const backend = new LinuxSleepInhibitorBackend({ spawn, log: { warn } })
    const id1 = backend.start('prevent-app-suspension')
    children[0]!.emit('spawn')
    children[0]!.stderr.emit('data', Buffer.from('Failed to inhibit: Access denied\n'))
    children[0]!.exitCode = 1
    children[0]!.emit('exit', 1, null)

    expect(backend.isStarted(id1)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('Access denied')

    // Repeated runtime failures do not spam warnings.
    const id2 = backend.start('prevent-app-suspension')
    children[1]!.emit('spawn')
    children[1]!.exitCode = 1
    children[1]!.emit('exit', 1, null)
    expect(backend.isStarted(id2)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)

    // After a clean hold + stop cycle, warning suppression resets for future real failures.
    const id3 = backend.start('prevent-app-suspension')
    children[2]!.emit('spawn')
    backend.stop(id3)

    const id4 = backend.start('prevent-app-suspension')
    children[3]!.emit('spawn')
    children[3]!.exitCode = 1
    children[3]!.emit('exit', 1, null)
    expect(backend.isStarted(id4)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('does not advance fallback or leak child if stop() is called before spawn or during ENOENT', () => {
    const attempted: string[] = []
    const children: FakeInhibitorChild[] = []
    const spawn: SleepInhibitorSpawn = (command) => {
      attempted.push(command)
      // Simulate pre-spawn state where kill() before spawn does not yet mark killed=true.
      const child = makeFakeChild({ killMarksKilled: false })
      children.push(child)
      return child as unknown as ChildProcess
    }

    const backend = new LinuxSleepInhibitorBackend({ spawn })

    // Case 1: stop() called before ENOENT arrives -> must NOT spawn next candidate.
    const id1 = backend.start('prevent-app-suspension')
    backend.stop(id1)
    children[0]!.emit('error', enoent('systemd-inhibit'))
    expect(attempted).toEqual(['systemd-inhibit'])

    // Case 2: stop() called before 'spawn' fires -> 'spawn' handler terminates child again.
    const id2 = backend.start('prevent-app-suspension')
    backend.stop(id2)
    expect(children[1]!.stdin.end).toHaveBeenCalledTimes(1)
    expect(children[1]!.kill).toHaveBeenCalledTimes(1)
    children[1]!.emit('spawn')
    expect(children[1]!.stdin.end).toHaveBeenCalledTimes(2)
    expect(children[1]!.kill).toHaveBeenCalledTimes(2)
  })

  it('isolates rapid stop -> start transitions from stale exit events', () => {
    const children: FakeInhibitorChild[] = []
    const spawn: SleepInhibitorSpawn = () => {
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const backend = new LinuxSleepInhibitorBackend({ spawn })
    const id1 = backend.start('prevent-app-suspension')
    children[0]!.emit('spawn')
    backend.stop(id1)

    const id2 = backend.start('prevent-app-suspension')
    children[1]!.emit('spawn')

    // Stale exit of child 1 must not disturb active lock 2.
    children[0]!.exitCode = 0
    children[0]!.emit('exit', 0, null)

    expect(backend.isStarted(id1)).toBe(false)
    expect(backend.isStarted(id2)).toBe(true)
    backend.stop(id2)
    expect(backend.isStarted(id2)).toBe(false)
  })
})

describe('IdleSleepBlocker', () => {
  it('never calls Electron powerSaveBlocker on Linux Wayland when Bot/Routine runs with preventSleep off', () => {
    const electronBackend = makeElectronBackend()
    const children: FakeInhibitorChild[] = []
    const spawnedArgs: (readonly string[])[] = []
    const spawn: SleepInhibitorSpawn = (_command, args) => {
      spawnedArgs.push(args)
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const blocker = new IdleSleepBlocker({
      backend: createPowerSaveBackend({
        platform: 'linux',
        env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
        electronBackend,
        spawn,
      }),
      remoteEnabled: true,
      remotePreventSleep: 'off',
      onBattery: false,
    })

    // With preventSleep: 'off' and no Bot/Routine running, nothing is blocked.
    expect(blocker.isBlocking()).toBe(false)
    expect(electronBackend.start).not.toHaveBeenCalled()
    expect(children).toHaveLength(0)

    // Bot work starts -> acquires sleep-only systemd-inhibit lock, never Electron powerSaveBlocker.
    blocker.setBotWorkWorking(true)
    children[0]!.emit('spawn')
    expect(blocker.isBlocking()).toBe(true)
    expect(electronBackend.start).not.toHaveBeenCalled()
    expect(children).toHaveLength(1)
    expect(spawnedArgs[0]).toContain('--what=sleep')

    // Routine also starts -> shares the single existing lock without spawning another process.
    blocker.setRoutinesWorking(true)
    expect(children).toHaveLength(1)
    expect(blocker.isBlocking()).toBe(true)

    // Bot work stops while routine still runs -> lock stays held.
    blocker.setBotWorkWorking(false)
    expect(children[0]!.stdin.end).not.toHaveBeenCalled()
    expect(blocker.isBlocking()).toBe(true)

    // Routine finishes -> sleep-only lock releases cleanly.
    blocker.setRoutinesWorking(false)
    expect(blocker.isBlocking()).toBe(false)
    expect(children[0]!.stdin.end).toHaveBeenCalledTimes(1)
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGTERM')
    expect(electronBackend.start).not.toHaveBeenCalled()
    expect(electronBackend.stop).not.toHaveBeenCalled()
  })

  it('preserves Electron prevent-app-suspension and remote.preventSleep semantics on macOS, Windows, and Linux X11', () => {
    for (const target of [
      { platform: 'darwin' as const, env: {} },
      { platform: 'win32' as const, env: {} },
      { platform: 'linux' as const, env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' } },
    ]) {
      const electronBackend = makeElectronBackend()
      const spawn = vi.fn<SleepInhibitorSpawn>()
      const blocker = new IdleSleepBlocker({
        backend: createPowerSaveBackend({ ...target, electronBackend, spawn }),
        remoteEnabled: false,
        remotePreventSleep: 'off',
        onBattery: false,
      })

      expect(blocker.isBlocking()).toBe(false)

      // remoteEnabled: false never blocks even with remotePreventSleep: 'always'.
      blocker.setRemote(false, 'always')
      expect(blocker.isBlocking()).toBe(false)

      // remotePreventSleep: 'off' never blocks when remote is enabled and no work runs.
      blocker.setRemote(true, 'off')
      expect(blocker.isBlocking()).toBe(false)

      // remotePreventSleep: 'ac' blocks on AC power and releases on battery.
      blocker.setRemote(true, 'ac')
      expect(blocker.isBlocking()).toBe(true)
      expect(electronBackend.start).toHaveBeenCalledWith('prevent-app-suspension')

      blocker.setOnBattery(true)
      expect(blocker.isBlocking()).toBe(false)
      expect(electronBackend.stop).toHaveBeenCalledTimes(1)

      // remotePreventSleep: 'always' blocks even on battery power.
      blocker.setRemote(true, 'always')
      expect(blocker.isBlocking()).toBe(true)
      expect(electronBackend.start).toHaveBeenCalledTimes(2)

      // Turning off remote releases the assertion.
      blocker.setRemote(false, 'always')
      expect(blocker.isBlocking()).toBe(false)
      expect(electronBackend.stop).toHaveBeenCalledTimes(2)

      // Running routines or Bot work still acquires prevent-app-suspension on macOS/Windows/X11.
      blocker.setRoutinesWorking(true)
      expect(blocker.isBlocking()).toBe(true)
      blocker.setBotWorkWorking(true)
      expect(electronBackend.start).toHaveBeenCalledTimes(3)
      blocker.setRoutinesWorking(false)
      expect(blocker.isBlocking()).toBe(true)
      blocker.setBotWorkWorking(false)
      expect(blocker.isBlocking()).toBe(false)

      // Dispose releases any active lock and ignores future updates.
      blocker.setRemote(true, 'always')
      expect(blocker.isBlocking()).toBe(true)
      blocker.dispose()
      expect(blocker.isBlocking()).toBe(false)
      blocker.setBotWorkWorking(true)
      blocker.setRoutinesWorking(true)
      blocker.setRemote(true, 'always')
      expect(blocker.isBlocking()).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
    }
  })

  it('honors remote.preventSleep ac and always modes via systemd-inhibit on Linux Wayland', () => {
    const electronBackend = makeElectronBackend()
    const children: FakeInhibitorChild[] = []
    const spawn: SleepInhibitorSpawn = () => {
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const blocker = new IdleSleepBlocker({
      backend: createPowerSaveBackend({
        platform: 'linux',
        env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
        electronBackend,
        spawn,
      }),
      remoteEnabled: true,
      remotePreventSleep: 'ac',
      onBattery: false,
    })

    // Initial state on AC power acquires sleep-only lock immediately.
    expect(blocker.isBlocking()).toBe(true)
    expect(children).toHaveLength(1)
    expect(electronBackend.start).not.toHaveBeenCalled()

    // Switching to battery releases it.
    blocker.setOnBattery(true)
    expect(blocker.isBlocking()).toBe(false)
    expect(children[0]!.stdin.end).toHaveBeenCalledTimes(1)

    // Switching to 'always' reacquires even on battery.
    blocker.setRemote(true, 'always')
    expect(blocker.isBlocking()).toBe(true)
    expect(children).toHaveLength(2)

    // Dispose releases cleanly.
    blocker.dispose()
    expect(blocker.isBlocking()).toBe(false)
    expect(children[1]!.stdin.end).toHaveBeenCalledTimes(1)
    expect(electronBackend.start).not.toHaveBeenCalled()
  })

  it('reports isBlocking() as false when Linux sleep inhibitor exits or binaries are unavailable', () => {
    const children: FakeInhibitorChild[] = []
    const spawn: SleepInhibitorSpawn = () => {
      const child = makeFakeChild()
      children.push(child)
      return child as unknown as ChildProcess
    }

    const blocker = new IdleSleepBlocker({
      backend: new LinuxSleepInhibitorBackend({ spawn }),
      remoteEnabled: false,
      remotePreventSleep: 'off',
    })

    blocker.setBotWorkWorking(true)
    expect(blocker.isBlocking()).toBe(true)

    for (let i = 0; i < LINUX_SLEEP_INHIBITOR_COMMANDS.length; i++) {
      children[i]!.emit('error', enoent(LINUX_SLEEP_INHIBITOR_COMMANDS[i]!))
    }

    expect(blocker.isBlocking()).toBe(false)

    // Stopping and restarting does not throw and keeps isBlocking() false.
    blocker.setBotWorkWorking(false)
    blocker.setRoutinesWorking(true)
    expect(blocker.isBlocking()).toBe(false)
  })

  it('reacquires Linux sleep inhibitor with backoff after unexpected exits without spamming warnings (#11897)', () => {
    vi.useFakeTimers()
    try {
      const children: FakeInhibitorChild[] = []
      const warn = vi.fn()
      const spawn: SleepInhibitorSpawn = () => {
        const child = makeFakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      }

      const blocker = new IdleSleepBlocker({
        backend: new LinuxSleepInhibitorBackend({ spawn, log: { warn } }),
        remoteEnabled: true,
        remotePreventSleep: 'always',
        onBattery: false,
      })

      expect(children).toHaveLength(1)
      children[0]!.emit('spawn')
      expect(blocker.isBlocking()).toBe(true)

      // 1st unexpected exit -> retries after 5s.
      children[0]!.exitCode = 1
      children[0]!.emit('exit', 1, null)
      expect(blocker.isBlocking()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(4_999)
      expect(children).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(children).toHaveLength(2)
      expect(blocker.isBlocking()).toBe(true)

      // 2nd quick exit -> backs off to 30s without repeating warnings.
      children[1]!.emit('spawn')
      children[1]!.exitCode = 1
      children[1]!.emit('exit', 1, null)
      expect(blocker.isBlocking()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(29_999)
      expect(children).toHaveLength(2)
      vi.advanceTimersByTime(1)
      expect(children).toHaveLength(3)

      // 3rd quick exit -> backs off to 5 minutes.
      children[2]!.emit('spawn')
      children[2]!.exitCode = 1
      children[2]!.emit('exit', 1, null)
      vi.advanceTimersByTime(299_999)
      expect(children).toHaveLength(3)
      vi.advanceTimersByTime(1)
      expect(children).toHaveLength(4)

      // 4th quick exit -> stays capped at 5 minutes.
      children[3]!.emit('spawn')
      children[3]!.exitCode = 1
      children[3]!.emit('exit', 1, null)
      vi.advanceTimersByTime(299_999)
      expect(children).toHaveLength(4)
      vi.advanceTimersByTime(1)
      expect(children).toHaveLength(5)
      expect(warn).toHaveBeenCalledTimes(1)

      // After staying alive stably, backoff resets to 5s on the next unexpected exit.
      children[4]!.emit('spawn')
      vi.advanceTimersByTime(60_000)
      children[4]!.exitCode = 0
      children[4]!.emit('exit', 0, null)
      expect(blocker.isBlocking()).toBe(false)

      vi.advanceTimersByTime(4_999)
      expect(children).toHaveLength(5)
      vi.advanceTimersByTime(1)
      expect(children).toHaveLength(6)
      expect(blocker.isBlocking()).toBe(true)
      expect(warn).toHaveBeenCalledTimes(1)

      blocker.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels pending Linux sleep inhibitor retries when all reasons turn off or on dispose() (#11897)', () => {
    vi.useFakeTimers()
    try {
      const children: FakeInhibitorChild[] = []
      const spawn: SleepInhibitorSpawn = () => {
        const child = makeFakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      }

      const blocker = new IdleSleepBlocker({
        backend: new LinuxSleepInhibitorBackend({ spawn }),
        remoteEnabled: true,
        remotePreventSleep: 'always',
        onBattery: false,
      })
      children[0]!.emit('spawn')
      children[0]!.exitCode = 1
      children[0]!.emit('exit', 1, null)
      expect(vi.getTimerCount()).toBe(1)

      // Unrelated state updates while waiting for retry do not bypass backoff.
      blocker.setOnBattery(true)
      blocker.setBotWorkWorking(true)
      blocker.setRoutinesWorking(true)
      expect(children).toHaveLength(1)

      // Turning off all reasons cancels the pending retry timer.
      blocker.setRemote(false, 'always')
      blocker.setBotWorkWorking(false)
      blocker.setRoutinesWorking(false)
      expect(vi.getTimerCount()).toBe(0)
      vi.advanceTimersByTime(600_000)
      expect(children).toHaveLength(1)
      expect(blocker.isBlocking()).toBe(false)

      // Turning a reason back on acquires immediately, and dispose() cancels any queued retry.
      blocker.setRoutinesWorking(true)
      expect(children).toHaveLength(2)
      children[1]!.emit('spawn')
      children[1]!.exitCode = 1
      children[1]!.emit('exit', 1, null)
      expect(vi.getTimerCount()).toBe(1)

      blocker.dispose()
      expect(vi.getTimerCount()).toBe(0)
      vi.advanceTimersByTime(600_000)
      expect(children).toHaveLength(2)
      expect(blocker.isBlocking()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry when Linux sleep inhibitor binaries are unavailable, but retries transient spawn errors (#11897)', () => {
    vi.useFakeTimers()
    try {
      // 1. All candidates missing (async ENOENT): warn once, never retry.
      const missingChildren: FakeInhibitorChild[] = []
      const missingWarn = vi.fn()
      const missingBlocker = new IdleSleepBlocker({
        backend: new LinuxSleepInhibitorBackend({
          spawn: () => {
            const child = makeFakeChild()
            missingChildren.push(child)
            return child as unknown as ChildProcess
          },
          log: { warn: missingWarn },
        }),
        remoteEnabled: true,
        remotePreventSleep: 'always',
      })
      for (let i = 0; i < LINUX_SLEEP_INHIBITOR_COMMANDS.length; i++) {
        missingChildren[i]!.emit('error', enoent(LINUX_SLEEP_INHIBITOR_COMMANDS[i]!))
      }
      expect(missingBlocker.isBlocking()).toBe(false)
      expect(missingWarn).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(600_000)
      expect(missingChildren).toHaveLength(LINUX_SLEEP_INHIBITOR_COMMANDS.length)
      expect(missingWarn).toHaveBeenCalledTimes(1)
      missingBlocker.dispose()

      // 2. All candidates missing (sync ENOENT): warn once, never retry.
      const syncMissingSpawn = vi.fn<SleepInhibitorSpawn>((command) => {
        throw enoent(command)
      })
      const syncMissingWarn = vi.fn()
      const syncMissingBlocker = new IdleSleepBlocker({
        backend: new LinuxSleepInhibitorBackend({
          spawn: syncMissingSpawn,
          log: { warn: syncMissingWarn },
        }),
        remoteEnabled: true,
        remotePreventSleep: 'always',
      })
      expect(syncMissingBlocker.isBlocking()).toBe(false)
      expect(syncMissingSpawn).toHaveBeenCalledTimes(LINUX_SLEEP_INHIBITOR_COMMANDS.length)
      expect(syncMissingWarn).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(600_000)
      expect(syncMissingSpawn).toHaveBeenCalledTimes(LINUX_SLEEP_INHIBITOR_COMMANDS.length)
      syncMissingBlocker.dispose()

      // 3. Transient sync/async non-ENOENT error retries after backoff.
      let attempt = 0
      const transientChildren: FakeInhibitorChild[] = []
      const transientWarn = vi.fn()
      const transientBlocker = new IdleSleepBlocker({
        backend: new LinuxSleepInhibitorBackend({
          spawn: () => {
            attempt += 1
            if (attempt === 1) {
              const err = new Error('spawn EAGAIN') as NodeJS.ErrnoException
              err.code = 'EAGAIN'
              throw err
            }
            const child = makeFakeChild()
            transientChildren.push(child)
            return child as unknown as ChildProcess
          },
          log: { warn: transientWarn },
        }),
        remoteEnabled: true,
        remotePreventSleep: 'always',
      })
      expect(transientBlocker.isBlocking()).toBe(false)
      expect(transientWarn).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(5_000)
      expect(attempt).toBe(2)
      expect(transientChildren).toHaveLength(1)
      // Async non-ENOENT error triggers next backoff step (30s).
      const eperm = Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })
      transientChildren[0]!.emit('error', eperm)
      expect(transientBlocker.isBlocking()).toBe(false)
      expect(transientWarn).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(30_000)
      expect(attempt).toBe(3)
      expect(transientChildren).toHaveLength(2)
      transientChildren[1]!.emit('spawn')
      expect(transientBlocker.isBlocking()).toBe(true)
      transientBlocker.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reacquires on state change when a backend without onLost reports isStarted() as false (#11897)', () => {
    const backend = makeElectronBackend()
    const blocker = new IdleSleepBlocker({
      backend,
      remoteEnabled: true,
      remotePreventSleep: 'always',
    })
    expect(blocker.isBlocking()).toBe(true)
    expect(backend.start).toHaveBeenCalledTimes(1)

    backend.active.clear()
    expect(blocker.isBlocking()).toBe(false)

    blocker.setBotWorkWorking(true)
    expect(backend.start).toHaveBeenCalledTimes(2)
    expect(blocker.isBlocking()).toBe(true)
    blocker.dispose()
  })
})
