import { describe, expect, it, vi } from 'vitest'
import { isProcessInServiceCgroup, resolveLocalAdbPort } from './adb-server'
import { prepareAdbServer } from './android'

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
