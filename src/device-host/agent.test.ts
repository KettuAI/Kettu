import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FoundDevice } from './discovery'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: spawnMock }
})

import { AgentActions, buildAgentDeviceEnv } from './agent'

function pathKeys(env: Record<string, string | undefined>): string[] {
  return Object.keys(env).filter((key) => key.toUpperCase() === 'PATH')
}

function fakeChildProcess(
  stdout = 'ok\n',
  code = 0,
): EventEmitter & {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: ReturnType<typeof vi.fn>
} {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  })
  queueMicrotask(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout))
    child.emit('exit', code)
  })
  return child
}

afterEach(() => {
  spawnMock.mockReset()
})

describe('buildAgentDeviceEnv', () => {
  it('merges Android tool directories into Windows Path without truncating system entries or leaving duplicate keys', () => {
    const systemPath =
      'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0'
    const base = {
      Path: systemPath,
      SystemRoot: 'C:\\Windows',
    }

    const env = buildAgentDeviceEnv({
      base,
      dataDir: 'C:\\Users\\alice\\AppData\\Roaming\\Kettu',
      tools: {
        adb: 'C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe',
        emulator: 'C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\emulator\\emulator.exe',
      },
      platform: 'win32',
    })

    expect(pathKeys(env)).toEqual(['PATH'])
    expect('Path' in env).toBe(false)
    expect(env.PATH).toBe(
      [
        'C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\platform-tools',
        'C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\emulator',
        systemPath,
      ].join(';'),
    )
    expect(env.ANDROID_HOME).toBe('C:\\Users\\alice\\AppData\\Local\\Android\\Sdk')
    expect(env.AGENT_DEVICE_HOME).toBe('C:\\Users\\alice\\AppData\\Roaming\\Kettu\\agent-device')
    expect(env.AGENT_DEVICE_STATE_DIR).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\Kettu\\agent-device',
    )
    expect(env.AGENT_DEVICE_NO_UPDATE_NOTIFIER).toBe('1')
    expect(env.SystemRoot).toBe('C:\\Windows')
    // Does not mutate the caller's environment object.
    expect(base).toEqual({ Path: systemPath, SystemRoot: 'C:\\Windows' })
  })

  it('collapses multiple Windows PATH case variants without dropping system entries', () => {
    const systemPath = 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0'
    const tools = {
      adb: 'C:\\Android\\Sdk\\platform-tools\\adb.exe',
      emulator: null,
    }

    const fromEmptyUpper = buildAgentDeviceEnv({
      base: { PATH: '', Path: systemPath },
      dataDir: 'C:\\Kettu',
      tools,
      platform: 'win32',
    })
    expect(pathKeys(fromEmptyUpper)).toEqual(['PATH'])
    expect(fromEmptyUpper.PATH).toBe(`C:\\Android\\Sdk\\platform-tools;${systemPath}`)

    const fromBothSet = buildAgentDeviceEnv({
      base: { Path: systemPath, PATH: 'C:\\Custom\\Bin', pAtH: systemPath },
      dataDir: 'C:\\Kettu',
      tools,
      platform: 'win32',
    })
    expect(pathKeys(fromBothSet)).toEqual(['PATH'])
    expect(fromBothSet.PATH).toBe(`C:\\Android\\Sdk\\platform-tools;C:\\Custom\\Bin;${systemPath}`)
  })

  it('respects case-insensitive ANDROID_HOME/ANDROID_SDK_ROOT and replaces AGENT_DEVICE_* case variants on Windows', () => {
    const envWithHome = buildAgentDeviceEnv({
      base: {
        pAtH: 'C:\\Windows\\System32',
        android_home: 'D:\\CustomSdk',
        agent_device_home: 'C:\\legacy-home',
        agent_device_state_dir: 'C:\\legacy-state',
        agent_device_no_update_notifier: '0',
      },
      dataDir: 'C:\\Kettu',
      tools: {
        adb: 'C:\\Android\\Sdk\\platform-tools\\adb.exe',
        emulator: 'c:\\android\\sdk\\platform-tools\\emulator.exe',
      },
      platform: 'win32',
    })

    expect(pathKeys(envWithHome)).toEqual(['PATH'])
    expect(envWithHome.PATH).toBe('C:\\Android\\Sdk\\platform-tools;C:\\Windows\\System32')
    expect(envWithHome.android_home).toBe('D:\\CustomSdk')
    expect('ANDROID_HOME' in envWithHome).toBe(false)
    expect('agent_device_home' in envWithHome).toBe(false)
    expect('agent_device_state_dir' in envWithHome).toBe(false)
    expect('agent_device_no_update_notifier' in envWithHome).toBe(false)
    expect(envWithHome.AGENT_DEVICE_HOME).toBe('C:\\Kettu\\agent-device')
    expect(envWithHome.AGENT_DEVICE_STATE_DIR).toBe('C:\\Kettu\\agent-device')
    expect(envWithHome.AGENT_DEVICE_NO_UPDATE_NOTIFIER).toBe('1')

    const envWithSdkRoot = buildAgentDeviceEnv({
      base: { Path: 'C:\\Windows\\System32', Android_Sdk_Root: 'D:\\SdkRoot' },
      dataDir: 'C:\\Kettu',
      tools: {
        adb: 'C:\\Android\\Sdk\\platform-tools\\adb.exe',
        emulator: null,
      },
      platform: 'win32',
    })
    expect(envWithSdkRoot.Android_Sdk_Root).toBe('D:\\SdkRoot')
    expect('ANDROID_HOME' in envWithSdkRoot).toBe(false)
  })

  it('keeps POSIX environment variables case-sensitive and uses colon delimiters', () => {
    const env = buildAgentDeviceEnv({
      base: {
        PATH: '/usr/bin:/bin',
        path: '/unrelated-lowercase-var',
      },
      dataDir: '/Users/alice/Library/Application Support/Kettu',
      tools: {
        adb: '/opt/homebrew/share/android-commandlinetools/platform-tools/adb',
        emulator: '/opt/homebrew/share/android-commandlinetools/emulator/emulator',
      },
      platform: 'darwin',
      iosTeamId: 'TEAM123456',
    })

    expect(env.PATH).toBe(
      '/opt/homebrew/share/android-commandlinetools/platform-tools:/opt/homebrew/share/android-commandlinetools/emulator:/usr/bin:/bin',
    )
    expect(env.path).toBe('/unrelated-lowercase-var')
    expect(env.ANDROID_HOME).toBe('/opt/homebrew/share/android-commandlinetools')
    expect(env.AGENT_DEVICE_HOME).toBe(
      '/Users/alice/Library/Application Support/Kettu/agent-device',
    )
    expect(env.AGENT_DEVICE_STATE_DIR).toBe(
      '/Users/alice/Library/Application Support/Kettu/agent-device',
    )
    expect(env.AGENT_DEVICE_IOS_TEAM_ID).toBe('TEAM123456')
  })

  it('preserves base Path when no Android tools were discovered', () => {
    const env = buildAgentDeviceEnv({
      base: { Path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0' },
      dataDir: 'C:\\Kettu',
      tools: { adb: null, emulator: null },
      platform: 'win32',
    })

    expect(env.Path).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0')
    expect('PATH' in env).toBe(false)
    expect(env.AGENT_DEVICE_HOME).toBe('C:\\Kettu\\agent-device')
    expect(env.AGENT_DEVICE_STATE_DIR).toBe('C:\\Kettu\\agent-device')
    expect(env.AGENT_DEVICE_NO_UPDATE_NOTIFIER).toBe('1')
  })
})

describe('AgentActions.run', () => {
  it('spawns agent-device with merged Windows PATH and isolated state dir', async () => {
    spawnMock.mockImplementation(() => fakeChildProcess('Opened\n', 0))

    const device: FoundDevice = {
      id: 'android:emulator-5554',
      platform: 'android',
      kind: 'emulator',
      name: 'Pixel 9',
      osVersion: '16',
      model: 'Pixel 9',
      state: 'booted',
      connection: null,
      problems: [],
      target: 'emulator-5554',
    }
    const actions = new AgentActions(
      'C:\\Users\\alice\\AppData\\Roaming\\Kettu',
      async () => ({
        Path: 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        SystemRoot: 'C:\\Windows',
      }),
      async () => ({
        xcrun: null,
        adb: 'C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe',
        emulator: null,
      }),
      () => undefined,
      'win32',
    )

    const result = await actions.run(
      'session-1',
      device,
      { type: 'launch', app: 'com.example.app' },
      new AbortController().signal,
    )

    expect(result).toEqual({ text: 'Opened' })
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const spawnEnv = spawnMock.mock.calls[0]?.[2]?.env as Record<string, string | undefined>
    expect(pathKeys(spawnEnv)).toEqual(['PATH'])
    expect(spawnEnv.PATH).toBe(
      'C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\platform-tools;C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
    )
    expect(spawnEnv.AGENT_DEVICE_HOME).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\Kettu\\agent-device',
    )
    expect(spawnEnv.AGENT_DEVICE_STATE_DIR).toBe(
      'C:\\Users\\alice\\AppData\\Roaming\\Kettu\\agent-device',
    )
  })
})
