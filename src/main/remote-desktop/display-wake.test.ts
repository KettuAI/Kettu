import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  inspectMacDisplayState,
  parseIoregDisplayPowerState,
  parseSystemProfilerDisplays,
  wakeMacDisplay,
  type DisplayWakeSpawn,
} from './display-wake'

function makeSpawnedChild(): ChildProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    unref: vi.fn(),
  }) as unknown as ChildProcess & EventEmitter
}

describe('wakeMacDisplay', () => {
  it('spawns detached /usr/bin/caffeinate -u -t 5 on macOS and resolves on spawn without blocking', async () => {
    const calls: { command: string; args: readonly string[]; detached?: boolean }[] = []
    let unrefSpy: ReturnType<typeof vi.fn> | null = null
    const spawn: DisplayWakeSpawn = (command, args, options) => {
      calls.push({ command, args, detached: options.detached })
      const child = makeSpawnedChild()
      unrefSpy = child.unref as unknown as ReturnType<typeof vi.fn>
      queueMicrotask(() => child.emit('spawn'))
      return child
    }

    const ok = await wakeMacDisplay({ platform: 'darwin', spawn })
    expect(ok).toBe(true)
    expect(calls).toEqual([
      { command: '/usr/bin/caffeinate', args: ['-u', '-t', '5'], detached: true },
    ])
    expect(unrefSpy).toHaveBeenCalledTimes(1)
  })

  it('returns false without spawning on non-macOS platforms and handles spawn failures safely', async () => {
    const spawn = vi.fn()
    expect(await wakeMacDisplay({ platform: 'win32', spawn })).toBe(false)
    expect(spawn).not.toHaveBeenCalled()

    const failingSpawn: DisplayWakeSpawn = () => {
      const child = makeSpawnedChild()
      queueMicrotask(() => child.emit('error', new Error('ENOENT')))
      return child
    }
    expect(await wakeMacDisplay({ platform: 'darwin', spawn: failingSpawn })).toBe(false)
  })
})

describe('parseSystemProfilerDisplays', () => {
  it('counts online and explicitly asleep displays on Apple Silicon and Intel output', () => {
    const onlinePayload = JSON.stringify({
      SPDisplaysDataType: [
        {
          _name: 'Apple M4',
          spdisplays_ndrvs: [
            {
              _name: 'Studio Display',
              _spdisplays_displayID: '1',
              spdisplays_online: 'spdisplays_yes',
            },
          ],
        },
      ],
    })
    expect(parseSystemProfilerDisplays(onlinePayload)).toEqual({
      onlineCount: 1,
      asleepCount: 0,
    })

    const asleepPayload = JSON.stringify({
      SPDisplaysDataType: [
        {
          _name: 'Apple M4',
          spdisplays_ndrvs: [
            {
              _name: 'DELL U2723QE',
              _spdisplays_displayID: '2',
              spdisplays_online: 'spdisplays_yes',
              spdisplays_asleep: 'spdisplays_yes',
            },
          ],
        },
      ],
    })
    expect(parseSystemProfilerDisplays(asleepPayload)).toEqual({
      onlineCount: 1,
      asleepCount: 1,
    })
  })

  it('reports zero online displays for a headless Mac without attached monitors', () => {
    const headlessPayload = JSON.stringify({
      SPDisplaysDataType: [
        {
          _name: 'Apple M2',
          sppci_model: 'Apple M2',
        },
      ],
    })
    expect(parseSystemProfilerDisplays(headlessPayload)).toEqual({
      onlineCount: 0,
      asleepCount: 0,
    })

    const offlinePayload = JSON.stringify({
      SPDisplaysDataType: [
        {
          _name: 'Apple M2',
          spdisplays_ndrvs: [{ _name: 'Disconnected', spdisplays_online: 'spdisplays_no' }],
        },
      ],
    })
    expect(parseSystemProfilerDisplays(offlinePayload)).toEqual({
      onlineCount: 0,
      asleepCount: 0,
    })
    expect(parseSystemProfilerDisplays('not-json')).toBeNull()
  })
})

describe('parseIoregDisplayPowerState', () => {
  it('parses Apple Silicon IOMobileFramebuffer and Intel IODisplayWrangler power states', () => {
    const appleSiliconAwake = `
      +-o IOMobileFramebufferShim
        "IOPowerManagement" = {"CapabilityFlags"=32768,"MaxPowerState"=1,"CurrentPowerState"=1}
    `
    const appleSiliconAsleep = `
      +-o IOMobileFramebufferShim
        "IOPowerManagement" = {"CapabilityFlags"=32768,"MaxPowerState"=1,"CurrentPowerState"=0}
    `
    const intelAsleep = `
      +-o IODisplayWrangler
        "IOPowerManagement" = {"MaxPowerState"=4,"CurrentPowerState"=1}
    `
    const intelAwake = `
      +-o IODisplayWrangler
        "IOPowerManagement" = {"MaxPowerState"=4,"CurrentPowerState"=4}
    `

    expect(parseIoregDisplayPowerState(appleSiliconAwake)).toBe('awake')
    expect(parseIoregDisplayPowerState(appleSiliconAsleep)).toBe('asleep')
    expect(parseIoregDisplayPowerState(intelAsleep)).toBe('asleep')
    expect(parseIoregDisplayPowerState(intelAwake)).toBe('awake')
    expect(parseIoregDisplayPowerState('')).toBeNull()
  })
})

describe('inspectMacDisplayState', () => {
  it('distinguishes active, online-asleep, headless none, and ioreg fallback states', async () => {
    expect(await inspectMacDisplayState({ platform: 'darwin', activeDisplayCount: 1 })).toBe(
      'active',
    )

    expect(
      await inspectMacDisplayState({
        platform: 'darwin',
        activeDisplayCount: 0,
        execFile: async () => ({
          stdout: JSON.stringify({
            SPDisplaysDataType: [
              {
                _name: 'Apple M4',
                spdisplays_ndrvs: [
                  { _spdisplays_displayID: '1', spdisplays_online: 'spdisplays_yes' },
                ],
              },
            ],
          }),
        }),
      }),
    ).toBe('asleep')

    expect(
      await inspectMacDisplayState({
        platform: 'darwin',
        activeDisplayCount: 0,
        execFile: async () => ({
          stdout: JSON.stringify({
            SPDisplaysDataType: [{ _name: 'Apple M4' }],
          }),
        }),
      }),
    ).toBe('none')

    expect(
      await inspectMacDisplayState({
        platform: 'darwin',
        activeDisplayCount: 0,
        execFile: async (file) => {
          if (file.endsWith('system_profiler')) throw new Error('timed out')
          return {
            stdout:
              '"IOPowerManagement" = {"CapabilityFlags"=32768,"MaxPowerState"=1,"CurrentPowerState"=0}',
          }
        },
      }),
    ).toBe('asleep')
  })
})
