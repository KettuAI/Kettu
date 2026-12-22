import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { isProcessInServiceCgroup, resolveLocalAdbPort } from './adb-server'
import { AndroidDriver, prepareAdbServer, type AndroidDriverDeps } from './android'
import { DriverError, type DriverEvents } from './driver'
import { SCRCPY_CODEC_H264 } from './scrcpy'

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

function scrcpyMetaAndCodec(codec = SCRCPY_CODEC_H264): Buffer {
  const out = Buffer.alloc(68)
  Buffer.from('Pixel').copy(out, 0)
  out.writeUInt32BE(codec, 64)
  return out
}

function scrcpySessionHeader(width: number, height: number): Buffer {
  const out = Buffer.alloc(12)
  out[0] = 0x80
  out.writeUInt32BE(width, 4)
  out.writeUInt32BE(height, 8)
  return out
}

function scrcpyPacketHeader(flags: number, size: number): Buffer {
  const out = Buffer.alloc(12)
  out[0] = flags
  out.writeUInt32BE(size, 8)
  return out
}

function scrcpyPacket(flags: number, payload: Uint8Array): Buffer {
  return Buffer.concat([scrcpyPacketHeader(flags, payload.length), Buffer.from(payload)])
}

const SAMPLE_SPS_PPS = Uint8Array.from([
  0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e, 0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
])
const SAMPLE_IDR = Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84])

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

  it('catches runtime ScrcpyProtocolError and isolates the failing stream from sibling devices', async () => {
    const server1 = createFakeProcess()
    const videoSocket1 = createFakeSocket()
    const controlSocket1 = createFakeSocket()
    const runCalls1: string[][] = []
    const logs1: string[] = []
    let connectAttempts1 = 0
    const driver1 = new AndroidDriver(
      'emulator-5554',
      '/sdk/adb',
      null,
      {},
      (msg) => logs1.push(msg),
      {
        helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
        prepareAdbServer: vi.fn(async () => undefined),
        run: vi.fn(async (_file, args) => {
          runCalls1.push(args)
          return ''
        }),
        freePort: vi.fn(async () => 27187),
        spawn: vi.fn(() => server1),
        connectOnce: vi.fn(async () => {
          connectAttempts1 += 1
          if (connectAttempts1 === 1) {
            setTimeout(() => videoSocket1.emit('data', Buffer.from([0])), 0)
            return videoSocket1
          }
          return controlSocket1
        }),
      },
    )
    const events1 = createDriverEvents()

    const server2 = createFakeProcess()
    const videoSocket2 = createFakeSocket()
    const controlSocket2 = createFakeSocket()
    let connectAttempts2 = 0
    const driver2 = new AndroidDriver('emulator-5556', '/sdk/adb', null, {}, () => undefined, {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async () => ''),
      freePort: vi.fn(async () => 27188),
      spawn: vi.fn(() => server2),
      connectOnce: vi.fn(async () => {
        connectAttempts2 += 1
        if (connectAttempts2 === 1) {
          setTimeout(() => videoSocket2.emit('data', Buffer.from([0])), 0)
          return videoSocket2
        }
        return controlSocket2
      }),
    })
    const events2 = createDriverEvents()

    await driver1.start(events1)
    await driver2.start(events2)

    const oversizedBytes = 32 * 1024 * 1024 + 1
    const corruptChunk = Buffer.concat([
      scrcpyMetaAndCodec(),
      scrcpyPacketHeader(0x00, oversizedBytes),
    ])

    expect(() => videoSocket1.emit('data', corruptChunk)).not.toThrow()
    await Promise.resolve()

    expect(videoSocket1.destroy).toHaveBeenCalledTimes(1)
    expect(controlSocket1.destroy).toHaveBeenCalledTimes(1)
    expect(server1.kill).toHaveBeenCalledTimes(1)
    expect(server1.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls1.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27187']])
    expect(events1.ended).toHaveBeenCalledTimes(1)
    expect(events1.ended).toHaveBeenCalledWith(`A packet of ${oversizedBytes} bytes`)
    expect(logs1.some((msg) => msg.includes(`A packet of ${oversizedBytes} bytes`))).toBe(true)

    // Subsequent chunks on the failed socket are ignored and stop() stays idempotent.
    expect(() => videoSocket1.emit('data', corruptChunk)).not.toThrow()
    expect(events1.ended).toHaveBeenCalledTimes(1)
    await driver1.stop()
    expect(
      runCalls1.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toHaveLength(1)

    // Sibling Android driver keeps streaming without interruption.
    expect(videoSocket2.destroy).not.toHaveBeenCalled()
    expect(controlSocket2.destroy).not.toHaveBeenCalled()
    expect(server2.kill).not.toHaveBeenCalled()
    expect(events2.ended).not.toHaveBeenCalled()

    videoSocket2.emit(
      'data',
      Buffer.concat([
        scrcpyMetaAndCodec(),
        scrcpySessionHeader(1080, 2400),
        scrcpyPacket(0x40, SAMPLE_SPS_PPS),
        scrcpyPacket(0x20, SAMPLE_IDR),
      ]),
    )
    expect(events2.screen).toHaveBeenCalledWith({
      width: 1080,
      height: 2400,
      orientation: 'portrait',
      codec: 'avc1.42e01e',
    })
    expect(events2.frame).toHaveBeenCalledWith('description', expect.any(Uint8Array))
    expect(events2.frame).toHaveBeenCalledWith('key', expect.any(Uint8Array))

    await driver2.stop()
  })

  it('catches ScrcpyProtocolError on the initial video chunk and rolls back start() cleanly', async () => {
    const server = createFakeProcess()
    const videoSocket = createFakeSocket()
    const runCalls: string[][] = []
    const oversizedBytes = 32 * 1024 * 1024 + 1
    const firstChunk = Buffer.concat([
      Buffer.from([0]),
      scrcpyMetaAndCodec(),
      scrcpyPacketHeader(0x00, oversizedBytes),
    ])
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        return ''
      }),
      freePort: vi.fn(async () => 27189),
      spawn: vi.fn(() => server),
      connectOnce: vi.fn(async () => {
        setTimeout(() => {
          expect(() => videoSocket.emit('data', firstChunk)).not.toThrow()
        }, 0)
        return videoSocket
      }),
      connectTimeoutMs: 5_000,
      connectRetryMs: 50,
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DriverError &&
        error.code === 'protocol' &&
        error.message === `A packet of ${oversizedBytes} bytes`,
    )

    expect(videoSocket.destroy).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27189']])
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('catches synchronous onVideo callback errors at runtime and tears down the stream', async () => {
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
      freePort: vi.fn(async () => 27190),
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
    events.frame.mockImplementationOnce(() => {
      throw new Error('frame consumer failed')
    })

    await driver.start(events)

    expect(() =>
      videoSocket.emit(
        'data',
        Buffer.concat([
          scrcpyMetaAndCodec(),
          scrcpySessionHeader(1080, 2400),
          scrcpyPacket(0x40, SAMPLE_SPS_PPS),
        ]),
      ),
    ).not.toThrow()
    await Promise.resolve()

    expect(videoSocket.destroy).toHaveBeenCalledTimes(1)
    expect(controlSocket.destroy).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27190']])
    expect(events.ended).toHaveBeenCalledTimes(1)
    expect(events.ended).toHaveBeenCalledWith('frame consumer failed')
  })

  it('times out and cleans up resources when the forwarded video socket never sends a first byte', async () => {
    const server = createFakeProcess()
    const silentSocket = createFakeSocket()
    const runCalls: string[][] = []
    const connectOnce = vi.fn(async () => silentSocket)
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        return ''
      }),
      freePort: vi.fn(async () => 27191),
      spawn: vi.fn(() => server),
      connectOnce,
      connectTimeoutMs: 40,
      connectRetryMs: 10,
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) => error instanceof DriverError && error.code === 'connect',
    )

    expect(connectOnce).toHaveBeenCalledTimes(1)
    expect(silentSocket.destroy).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27191']])
    expect(events.ended).not.toHaveBeenCalled()

    // Late data on the timed-out socket is ignored and stop() stays idempotent.
    expect(() => silentSocket.emit('data', Buffer.from([0]))).not.toThrow()
    expect(events.ended).not.toHaveBeenCalled()
    await driver.stop()
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toHaveLength(1)
  })

  it('recovers from video socket error before first byte and retries to establish the stream', async () => {
    const server = createFakeProcess()
    const brokenSocket = createFakeSocket()
    const readySocket = createFakeSocket()
    const controlSocket = createFakeSocket()
    let connectAttempts = 0
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async () => ''),
      freePort: vi.fn(async () => 27192),
      spawn: vi.fn(() => server),
      connectOnce: vi.fn(async () => {
        connectAttempts += 1
        if (connectAttempts === 1) {
          // Emits error without a prior close event to verify the error convergence branch.
          setTimeout(() => brokenSocket.emit('error', new Error('ECONNRESET')), 0)
          return brokenSocket
        }
        if (connectAttempts === 2) {
          setTimeout(() => readySocket.emit('data', Buffer.from([0])), 0)
          return readySocket
        }
        return controlSocket
      }),
      connectTimeoutMs: 500,
      connectRetryMs: 5,
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await driver.start(events)

    expect(brokenSocket.destroy).toHaveBeenCalledTimes(1)
    expect(readySocket.destroy).not.toHaveBeenCalled()
    expect(events.input).toHaveBeenCalledWith(true)
    expect(events.ended).not.toHaveBeenCalled()

    await driver.stop()
  })

  it('enforces the remaining deadline across retries when a later socket hangs before first byte', async () => {
    const server = createFakeProcess()
    const closedSocket = createFakeSocket()
    const silentSocket = createFakeSocket()
    const runCalls: string[][] = []
    let connectAttempts = 0
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        return ''
      }),
      freePort: vi.fn(async () => 27193),
      spawn: vi.fn(() => server),
      connectOnce: vi.fn(async () => {
        connectAttempts += 1
        if (connectAttempts === 1) {
          setTimeout(() => closedSocket.emit('close'), 5)
          return closedSocket
        }
        return silentSocket
      }),
      connectTimeoutMs: 60,
      connectRetryMs: 10,
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    vi.useFakeTimers()
    try {
      const rejected = expect(driver.start(events)).rejects.toSatisfy(
        (error: unknown) => error instanceof DriverError && error.code === 'connect',
      )
      await vi.advanceTimersByTimeAsync(60)
      await rejected
    } finally {
      vi.useRealTimers()
    }

    expect(connectAttempts).toBe(2)
    expect(closedSocket.destroy).toHaveBeenCalledTimes(1)
    expect(silentSocket.destroy).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27193']])
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('aborts promptly and cleans up when stop() runs while waiting for the first video byte', async () => {
    const server = createFakeProcess()
    const silentSocket = createFakeSocket()
    const runCalls: string[][] = []
    const connectOnce = vi.fn(async () => silentSocket)
    const deps: AndroidDriverDeps = {
      helperPath: vi.fn(async () => '/helpers/scrcpy-server'),
      prepareAdbServer: vi.fn(async () => undefined),
      run: vi.fn(async (_file, args) => {
        runCalls.push(args)
        return ''
      }),
      freePort: vi.fn(async () => 27194),
      spawn: vi.fn(() => server),
      connectOnce,
      connectTimeoutMs: 10_000,
      connectRetryMs: 250,
    }
    const driver = new AndroidDriver('emulator-5554', '/sdk/adb', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    const starting = driver.start(events)
    for (let i = 0; i < 20 && connectOnce.mock.calls.length === 0; i++) {
      await Promise.resolve()
    }
    await driver.stop()

    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(silentSocket.destroy).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27194']])
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('handles runtime video socket errors without crashing and isolates stream teardown', async () => {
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
      freePort: vi.fn(async () => 27195),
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

    expect(() => videoSocket.emit('error', new Error('ECONNRESET'))).not.toThrow()
    expect(() => videoSocket.emit('error', new Error('secondary error'))).not.toThrow()
    await Promise.resolve()

    expect(videoSocket.destroy).toHaveBeenCalledTimes(1)
    expect(controlSocket.destroy).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledTimes(1)
    expect(server.kill).toHaveBeenCalledWith('SIGTERM')
    expect(
      runCalls.filter((args) => args.includes('forward') && args.includes('--remove')),
    ).toEqual([['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27195']])
    expect(events.ended).toHaveBeenCalledTimes(1)
    expect(events.ended).toHaveBeenCalledWith('ECONNRESET')
  })
})
