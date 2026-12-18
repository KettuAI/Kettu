import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { isProcessInServiceCgroup, resolveLocalAdbPort } from './adb-server'
import { AndroidDriver, prepareAdbServer, type AndroidDriverDeps } from './android'
import { DriverError, type DriverEvents } from './driver'

describe('isProcessInServiceCgroup', () => {
  it('detects kettu.service in cgroup v2 and v1 systemd hierarchies', () => {
    expect(
      isProcessInServiceCgroup(
        '0::/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service\n',
      ),
    ).toBe(true)
    expect(
      isProcessInServiceCgroup(
        '1:name=systemd:/user.slice/user-1000.slice/user@1000.service/kettu.service\n',
      ),
    ).toBe(true)
    expect(isProcessInServiceCgroup('0::/\n')).toBe(false)
    expect(isProcessInServiceCgroup('0::/user.slice/user-1000.slice/session-2.scope\n')).toBe(false)
  })
})

describe('resolveLocalAdbPort', () => {
  it('defaults to 5037 and honors ANDROID_ADB_SERVER_PORT and local ADB_SERVER_SOCKET', () => {
    expect(resolveLocalAdbPort({})).toBe(5037)
    expect(resolveLocalAdbPort({ ANDROID_ADB_SERVER_PORT: '5038' })).toBe(5038)
    expect(resolveLocalAdbPort({ ADB_SERVER_SOCKET: 'tcp:5040' })).toBe(5040)
    expect(resolveLocalAdbPort({ ADB_SERVER_SOCKET: 'tcp:127.0.0.1:5041' })).toBe(5041)
    expect(resolveLocalAdbPort({ ADB_SERVER_SOCKET: 'tcp:localhost:5042' })).toBe(5042)
  })

  it('returns null for remote or non-TCP ADB_SERVER_SOCKET or invalid ports', () => {
    expect(resolveLocalAdbPort({ ADB_SERVER_SOCKET: 'tcp:192.168.1.5:5037' })).toBeNull()
    expect(resolveLocalAdbPort({ ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' })).toBeNull()
    expect(resolveLocalAdbPort({ ANDROID_ADB_SERVER_PORT: 'not-a-port' })).toBeNull()
    expect(resolveLocalAdbPort({ ANDROID_ADB_SERVER_PORT: '70000' })).toBeNull()
  })
})

describe('prepareAdbServer', () => {
  it('starts adb inside a user scope on Linux when running in kettu.service and port is closed', async () => {
    const startInUserScope = vi.fn(async () => 'started' as const)
    const isPortListening = vi.fn(async () => false)

    await prepareAdbServer(
      '/sdk/platform-tools/adb',
      { ANDROID_ADB_SERVER_PORT: '5038' },
      {
        platform: 'linux',
        inServiceCgroup: async () => true,
        isPortListening,
        startInUserScope,
      },
    )

    expect(isPortListening).toHaveBeenCalledWith(5038)
    expect(startInUserScope).toHaveBeenCalledWith('/sdk/platform-tools/adb', {
      ANDROID_ADB_SERVER_PORT: '5038',
    })
  })

  it('skips scope launch when adb server is already listening', async () => {
    const startInUserScope = vi.fn(async () => 'started' as const)

    await prepareAdbServer(
      '/sdk/platform-tools/adb',
      {},
      {
        platform: 'linux',
        inServiceCgroup: async () => true,
        isPortListening: async () => true,
        startInUserScope,
      },
    )

    expect(startInUserScope).not.toHaveBeenCalled()
  })

  it('is a no-op outside Linux or outside kettu.service or for remote sockets', async () => {
    const startInUserScope = vi.fn(async () => 'started' as const)

    await prepareAdbServer(
      '/sdk/adb',
      {},
      {
        platform: 'darwin',
        inServiceCgroup: async () => true,
        isPortListening: async () => false,
        startInUserScope,
      },
    )
    await prepareAdbServer(
      '/sdk/adb',
      {},
      {
        platform: 'linux',
        inServiceCgroup: async () => false,
        isPortListening: async () => false,
        startInUserScope,
      },
    )
    await prepareAdbServer(
      '/sdk/adb',
      { ADB_SERVER_SOCKET: 'tcp:10.0.0.8:5037' },
      {
        platform: 'linux',
        inServiceCgroup: async () => true,
        isPortListening: async () => false,
        startInUserScope,
      },
    )

    expect(startInUserScope).not.toHaveBeenCalled()
  })

  it('fails open when systemd-run is unavailable or returns non-zero', async () => {
    await expect(
      prepareAdbServer(
        '/sdk/adb',
        {},
        {
          platform: 'linux',
          inServiceCgroup: async () => true,
          isPortListening: async () => false,
          startInUserScope: async () => 'unavailable',
        },
      ),
    ).resolves.toBeUndefined()

    await expect(
      prepareAdbServer(
        '/sdk/adb',
        {},
        {
          platform: 'linux',
          inServiceCgroup: async () => true,
          isPortListening: async () => false,
          startInUserScope: async () => 'failed',
        },
      ),
    ).resolves.toBeUndefined()
  })
})

function createFakeProcess(): ChildProcess & { kill: ReturnType<typeof vi.fn> } {
  const proc = new EventEmitter() as ChildProcess & { kill: ReturnType<typeof vi.fn> }
  proc.stdout = new EventEmitter() as ChildProcess['stdout']
  proc.stderr = new EventEmitter() as ChildProcess['stderr']
  proc.kill = vi.fn(() => true)
  return proc
}

function createFakeSocket(): Socket & { destroy: ReturnType<typeof vi.fn> } {
  const socket = new EventEmitter() as Socket & {
    destroyed: boolean
    destroy: ReturnType<typeof vi.fn>
    write: ReturnType<typeof vi.fn>
  }
  socket.destroyed = false
  socket.destroy = vi.fn(() => {
    if (!socket.destroyed) {
      socket.destroyed = true
      socket.emit('close')
    }
    return socket
  })
  socket.write = vi.fn(() => true)
  return socket
}

function createDriverEvents() {
  return {
    frame: vi.fn<DriverEvents['frame']>(),
    screen: vi.fn<DriverEvents['screen']>(),
    ended: vi.fn<DriverEvents['ended']>(),
    input: vi.fn<DriverEvents['input']>(),
  }
}

describe('AndroidDriver lifecycle cleanup', () => {
  it('rolls back the adb child process and port forward when video connection fails during start', async () => {
    const server = createFakeProcess()
    const runCalls: string[][] = []
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        return ''
      }),
      freePort: vi.fn(async () => 27183),
      spawn: vi.fn(() => server),
      connectOnce: vi.fn(async () => {
        throw new Error('ECONNREFUSED')
      }),
      connectTimeoutMs: 10,
      connectRetryMs: 2,
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toBeInstanceOf(DriverError)

    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27183']])
    expect(events.ended).not.toHaveBeenCalled()

    // Calling stop again after start rollback is idempotent and does not duplicate forward removal.
    await driver.stop()
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toHaveLength(1)
  })

  it('destroys the video socket, kills adb server, and removes forward when control connect fails', async () => {
    const server = createFakeProcess()
    const videoSocket = createFakeSocket()
    const runCalls: string[][] = []
    let connectAttempts = 0
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        return ''
      }),
      freePort: vi.fn(async () => 27184),
      spawn: vi.fn(() => server),
      connectOnce: vi.fn(async () => {
        connectAttempts += 1
        if (connectAttempts === 1) {
          setTimeout(() => videoSocket.emit('data', Buffer.from([0])), 0)
          return videoSocket
        }
        throw new Error('control refused')
      }),
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toThrow('control refused')

    expect(videoSocket.destroy).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27184']])
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('removes the adb port forward when the server exits unexpectedly at runtime', async () => {
    const server = createFakeProcess()
    const videoSocket = createFakeSocket()
    const controlSocket = createFakeSocket()
    const runCalls: string[][] = []
    let connectAttempts = 0
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        return ''
      }),
      freePort: vi.fn(async () => 27185),
      spawn: vi.fn(() => server),
      connectOnce: vi.fn(async () => {
        connectAttempts += 1
        if (connectAttempts === 1) {
          setTimeout(() => videoSocket.emit('data', Buffer.from([0])), 0)
          return videoSocket
        }
        return controlSocket
      }),
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await driver.start(events)
    expect(events.input).toHaveBeenCalledWith(true)

    server.emit('exit', 1)
    await Promise.resolve()

    expect(videoSocket.destroy).toHaveBeenCalledTimes(1)
    expect(controlSocket.destroy).toHaveBeenCalledTimes(1)
    expect(events.ended).toHaveBeenCalledTimes(1)
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27185']])

    await driver.stop()
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toHaveLength(1)
  })

  it('removes the adb port forward if stop() runs while adb forward is in flight', async () => {
    const runCalls: string[][] = []
    let finishForward!: () => void
    const forwardPending = new Promise<void>((resolve) => {
      finishForward = resolve
    })
    const spawnFn = vi.fn(() => createFakeProcess())
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        if (args[2] === 'forward' && args[3] !== '--remove') await forwardPending
        return ''
      }),
      freePort: vi.fn(async () => 27186),
      spawn: spawnFn,
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    const starting = driver.start(events)
    for (let i = 0; i < 20 && !runCalls.some((args) => args[2] === 'forward'); i++) {
      await Promise.resolve()
    }
    await driver.stop()
    finishForward()

    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(spawnFn).not.toHaveBeenCalled()
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27186']])
  })
})
