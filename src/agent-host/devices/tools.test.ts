import { describe, expect, it, vi } from 'vitest'
import type { DeviceAccessAnswer, DeviceCall } from '@shared/device-agent'
import type { DeviceInfo } from '@shared/device-host'
import { DeviceTools } from './tools'

const SIMULATOR: DeviceInfo = {
  id: 'sim-1',
  name: 'iPhone 17 Pro',
  platform: 'ios',
  kind: 'simulator',
  osVersion: '27.0',
  model: 'iPhone 17 Pro',
  state: 'booted',
  connection: null,
  sessionId: 'sess-1',
  operator: null,
  problems: [],
  input: true,
  bootedByHost: false,
}

const PHYSICAL_PHONE: DeviceInfo = {
  id: 'phone-1',
  name: 'My iPhone',
  platform: 'ios',
  kind: 'physical',
  osVersion: '27.0',
  model: 'iPhone 17 Pro',
  state: 'connected',
  connection: 'usb',
  sessionId: 'sess-1',
  operator: null,
  problems: [],
  input: true,
  bootedByHost: false,
}

describe('DeviceTools simulator vs physical phone guardrails', () => {
  it('auto-allows simulators when fullAccess/relaxedSurfaceAccess is true, while physical phones always ask unless alwaysAllowed or shared', async () => {
    const asked: string[] = []
    const used: string[] = []
    let fullAccess = true
    const always = new Set<string>()

    const tools = new DeviceTools({
      call: vi.fn(async (call: DeviceCall) => {
        if (call.kind === 'list') {
          return {
            result: {
              text: 'devices',
              value: { devices: [SIMULATOR, PHYSICAL_PHONE] },
            },
          }
        }
        return { result: { text: 'ok', value: { ok: true } } }
      }),
      sessionOf: (sid) => sid,
      agentName: () => 'Claude Code',
      projectOf: () => '/repo/app',
      ask: vi.fn(async (_sid, deviceId): Promise<DeviceAccessAnswer> => {
        asked.push(deviceId)
        return 'deny'
      }),
      alwaysAllowed: (deviceId) => always.has(deviceId),
      allowAlways: (deviceId) => {
        always.add(deviceId)
      },
      fullAccess: () => fullAccess,
      used: (_sid, name) => used.push(name),
    })

    const caller = { sessionId: 'sess-1', project: '/repo/app' }

    // 1. Simulator already attached by user auto-allows when fullAccess/relaxed is true.
    const simResult = await tools.call(caller, 'device_snapshot', { deviceId: 'sim-1' })
    expect(simResult.isError).toBeUndefined()
    expect(asked).toEqual([])
    expect(used).toEqual(['iPhone 17 Pro'])

    // 2. Physical phone ALWAYS asks even when fullAccess/relaxed is true.
    const phoneResult = await tools.call(caller, 'device_snapshot', { deviceId: 'phone-1' })
    expect(phoneResult.isError).toBe(true)
    expect(asked).toEqual(['phone-1'])

    // 3. Turning strict mode on (fullAccess=false) restores ask for simulators in a new session.
    fullAccess = false
    const simStrict = await tools.call(
      { sessionId: 'sess-2', project: '/repo/app' },
      'device_snapshot',
      { deviceId: 'sim-1' },
    )
    expect(simStrict.isError).toBe(true)
    expect(asked).toEqual(['phone-1', 'sim-1'])
  })
})
