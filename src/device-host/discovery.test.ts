import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasSelectedSimctl, hasXcode, listAndroid, type CachedAndroidProps } from './discovery'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('hasXcode first-launch and simctl pre-checks (#6566)', () => {
  it('returns null without spawning any subprocess when no selected simctl exists on disk', async () => {
    const access = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const run = vi.fn<() => Promise<string>>().mockResolvedValue('')

    const result = await hasXcode(
      {},
      {
        hasSelectedSimctl: async () => false,
        access,
        run,
      },
    )

    expect(result).toBeNull()
    expect(access).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('aborts before invoking xcrun simctl help when xcodebuild -checkFirstLaunchStatus exits non-zero (e.g. 69)', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const run = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args })
      if (file === '/usr/bin/xcodebuild' && args[0] === '-checkFirstLaunchStatus') {
        const error = Object.assign(new Error('First launch components required'), { code: 69 })
        throw error
      }
      return ''
    })

    const result = await hasXcode(
      { DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' },
      {
        hasSelectedSimctl: async () => true,
        access: async () => undefined,
        run,
      },
    )

    expect(result).toBeNull()
    expect(calls).toEqual([{ file: '/usr/bin/xcodebuild', args: ['-checkFirstLaunchStatus'] }])
  })

  it('returns /usr/bin/xcrun only after xcodebuild -checkFirstLaunchStatus and xcrun simctl help both succeed', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const env = { DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' }
    const access = vi.fn(async () => undefined)
    const run = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args })
      return ''
    })

    const result = await hasXcode(env, {
      hasSelectedSimctl: async () => true,
      access,
      run,
    })

    expect(result).toBe('/usr/bin/xcrun')
    expect(access).toHaveBeenCalledWith('/usr/bin/xcrun')
    expect(access).toHaveBeenCalledWith('/usr/bin/xcodebuild')
    expect(calls).toEqual([
      { file: '/usr/bin/xcodebuild', args: ['-checkFirstLaunchStatus'] },
      { file: '/usr/bin/xcrun', args: ['simctl', 'help'] },
    ])
  })

  it('returns null when xcodebuild -checkFirstLaunchStatus succeeds but xcrun simctl help fails', async () => {
    const run = vi.fn(async (file: string, args: string[]) => {
      if (file === '/usr/bin/xcrun' && args[0] === 'simctl') {
        throw new Error('simctl failed')
      }
      return ''
    })

    const result = await hasXcode(
      {},
      {
        hasSelectedSimctl: async () => true,
        access: async () => undefined,
        run,
      },
    )

    expect(result).toBeNull()
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('detects selected simctl from DEVELOPER_DIR (both Developer dir and .app bundle) without spawning processes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kettu-xcode-probe-'))
    tempDirs.push(root)

    // Missing simctl (e.g. Command Line Tools only).
    expect(await hasSelectedSimctl({ DEVELOPER_DIR: root })).toBe(false)

    // Executable simctl inside an Xcode.app bundle.
    const appDir = path.join(root, 'Xcode.app')
    const simctl = path.join(appDir, 'Contents', 'Developer', 'usr', 'bin', 'simctl')
    await mkdir(path.dirname(simctl), { recursive: true })
    await writeFile(simctl, '#!/bin/sh\nexit 0\n')
    await chmod(simctl, 0o755)

    expect(await hasSelectedSimctl({ DEVELOPER_DIR: appDir })).toBe(true)
    expect(
      await hasSelectedSimctl({ DEVELOPER_DIR: path.join(appDir, 'Contents', 'Developer') }),
    ).toBe(true)
  })
})

describe('listAndroid getprop caching and parallelism (#12360)', () => {
  it('caches getprop per online serial and invalidates on disconnect or state change', async () => {
    const propsCache = new Map<string, CachedAndroidProps>()
    let devicesOutput = [
      'List of devices attached',
      'serial-1 device product:p1 model:Pixel_8 device:shiba',
      'emulator-5554 device product:sdk model:sdk_gphone64 device:emu',
    ].join('\n')
    const getpropCalls: string[] = []

    const fakeRun = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'devices') return devicesOutput
      if (args[0] === '-s' && args[2] === 'shell') {
        const serial = args[1]!
        getpropCalls.push(serial)
        if (serial === 'serial-1') return '15\n'
        if (serial === 'emulator-5554') return '14\nPixel_8_API_34\n'
      }
      return ''
    })

    const tools = { xcrun: null, adb: '/mock/adb', emulator: null }
    const opts = { run: fakeRun, prepareAdb: async () => undefined, propsCache }

    // First poll queries getprop once per online device.
    const first = await listAndroid(tools, {}, opts)
    expect(getpropCalls).toEqual(['serial-1', 'emulator-5554'])
    expect(first).toEqual([
      expect.objectContaining({ id: 'android:serial-1', osVersion: '15', name: 'Pixel 8' }),
      expect.objectContaining({
        id: 'android:emulator-5554',
        osVersion: '14',
        name: 'Pixel 8 API 34',
      }),
    ])

    // Second poll reuses cached properties without spawning any adb shell getprop.
    const second = await listAndroid(tools, {}, opts)
    expect(getpropCalls).toEqual(['serial-1', 'emulator-5554'])
    expect(second).toEqual(first)

    // serial-1 goes offline and emulator-5554 disconnects -> both cache entries invalidated.
    devicesOutput = [
      'List of devices attached',
      'serial-1 offline product:p1 model:Pixel_8 device:shiba',
    ].join('\n')
    await listAndroid(tools, {}, opts)
    expect(propsCache.size).toBe(0)

    // serial-1 returns to device state -> re-queries getprop once.
    devicesOutput = [
      'List of devices attached',
      'serial-1 device product:p1 model:Pixel_8 device:shiba',
    ].join('\n')
    await listAndroid(tools, {}, opts)
    expect(getpropCalls).toEqual(['serial-1', 'emulator-5554', 'serial-1'])
  })

  it('runs getprop concurrently across new devices and retries devices whose getprop failed', async () => {
    const propsCache = new Map<string, CachedAndroidProps>()
    const devicesOutput = [
      'List of devices attached',
      'slow-1 device model:SlowPhone',
      'fast-2 device model:FastPhone',
    ].join('\n')
    let inFlight = 0
    let maxInFlight = 0
    let slowFails = true

    const fakeRun = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'devices') return devicesOutput
      if (args[0] === '-s' && args[2] === 'shell') {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 15))
        inFlight -= 1
        if (args[1] === 'slow-1') {
          if (slowFails) throw new Error('timeout')
          return '16\n'
        }
        return '15\n'
      }
      return ''
    })

    const tools = { xcrun: null, adb: '/mock/adb', emulator: null }
    const opts = { run: fakeRun, prepareAdb: async () => undefined, propsCache }

    const first = await listAndroid(tools, {}, opts)
    expect(maxInFlight).toBe(2)
    expect(first.find((d) => d.target === 'fast-2')?.osVersion).toBe('15')
    expect(first.find((d) => d.target === 'slow-1')?.osVersion).toBeNull()
    expect(propsCache.has('fast-2')).toBe(true)
    expect(propsCache.has('slow-1')).toBe(false)

    // Next poll only retries the previously failed device while fast-2 hits cache.
    slowFails = false
    const second = await listAndroid(tools, {}, opts)
    expect(second.find((d) => d.target === 'slow-1')?.osVersion).toBe('16')
    const getpropTargets = fakeRun.mock.calls
      .filter(([, args]) => args[0] === '-s')
      .map(([, args]) => args[1])
    expect(getpropTargets).toEqual(['slow-1', 'fast-2', 'slow-1'])
  })
})
