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

  it('deduplicates concurrent first calls before device list resolves into a single access prompt', async () => {
    let resolveList!: () => void
    const listGate = new Promise<void>((resolve) => {
      resolveList = resolve
    })
    let resolveAsk!: (answer: DeviceAccessAnswer) => void
    const askGate = new Promise<DeviceAccessAnswer>((resolve) => {
      resolveAsk = resolve
    })
    const listCalls: DeviceCall[] = []
    const otherCalls: DeviceCall[] = []
    const ask = vi.fn(async (): Promise<DeviceAccessAnswer> => askGate)

    const tools = new DeviceTools({
      call: vi.fn(async (call: DeviceCall) => {
        if (call.kind === 'list') {
          listCalls.push(call)
          await listGate
          return { result: { text: 'devices', value: { devices: [PHYSICAL_PHONE] } } }
        }
        otherCalls.push(call)
        return { result: { text: 'ok', value: { ok: true } } }
      }),
      // Subagent calls map to the parent session and must share its access card.
      sessionOf: () => 'sess-1',
      agentName: () => 'Claude Code',
      projectOf: () => '/repo/app',
      ask,
      alwaysAllowed: () => false,
      allowAlways: () => {},
    })

    const first = tools.call({ sessionId: 'sess-1', project: '/repo/app' }, 'device_open', {
      deviceId: 'phone-1',
    })
    const second = tools.call({ sessionId: 'sub-1', project: '/repo/app' }, 'device_snapshot', {
      deviceId: 'phone-1',
    })

    // Both calls reached access() concurrently; only one list query should have been sent.
    expect(listCalls).toHaveLength(1)
    resolveList()
    for (let i = 0; i < 10 && ask.mock.calls.length === 0; i++) {
      await Promise.resolve()
    }
    expect(ask).toHaveBeenCalledTimes(1)

    resolveAsk('session')
    const [openRes, snapRes] = await Promise.all([first, second])
    expect(openRes.isError).toBeUndefined()
    expect(snapRes.isError).toBeUndefined()
    expect(otherCalls.map((call) => call.kind)).toEqual(['open', 'action'])
  })

  it('shares denial across concurrent callers and clears the placeholder for later retries', async () => {
    let resolveList!: () => void
    const listGate = new Promise<void>((resolve) => {
      resolveList = resolve
    })
    const answers: DeviceAccessAnswer[] = ['deny', 'always']
    const ask = vi.fn(async (): Promise<DeviceAccessAnswer> => answers.shift()!)
    const allowAlways = vi.fn()
    let listCount = 0

    const tools = new DeviceTools({
      call: vi.fn(async (call: DeviceCall) => {
        if (call.kind === 'list') {
          listCount += 1
          if (listCount === 1) await listGate
          return { result: { text: 'devices', value: { devices: [PHYSICAL_PHONE] } } }
        }
        return { result: { text: 'ok', value: { ok: true } } }
      }),
      sessionOf: (sid) => sid,
      agentName: () => 'Claude Code',
      projectOf: () => '/repo/app',
      ask,
      alwaysAllowed: () => false,
      allowAlways,
    })

    const caller = { sessionId: 'sess-1', project: '/repo/app' }
    const first = tools.call(caller, 'device_snapshot', { deviceId: 'phone-1' })
    const second = tools.call(caller, 'device_screenshot', { deviceId: 'phone-1' })
    resolveList()

    const [res1, res2] = await Promise.all([first, second])
    expect(ask).toHaveBeenCalledTimes(1)
    expect(res1.isError).toBe(true)
    expect(res2.isError).toBe(true)

    // Subsequent call after denial asks again cleanly and records allowAlways once.
    const retry = await tools.call(caller, 'device_snapshot', { deviceId: 'phone-1' })
    expect(ask).toHaveBeenCalledTimes(2)
    expect(allowAlways).toHaveBeenCalledTimes(1)
    expect(allowAlways).toHaveBeenCalledWith('phone-1')
    expect(retry.isError).toBeUndefined()
  })

  it('clears the pending placeholder if asking rejects so subsequent calls can retry', async () => {
    let attempt = 0
    const ask = vi.fn(async (): Promise<DeviceAccessAnswer> => {
      attempt += 1
      if (attempt === 1) throw new Error('prompt failed')
      return 'session'
    })

    const tools = new DeviceTools({
      call: vi.fn(async (call: DeviceCall) => {
        if (call.kind === 'list') {
          return { result: { text: 'devices', value: { devices: [PHYSICAL_PHONE] } } }
        }
        return { result: { text: 'ok', value: { ok: true } } }
      }),
      sessionOf: (sid) => sid,
      agentName: () => 'Claude Code',
      projectOf: () => '/repo/app',
      ask,
      alwaysAllowed: () => false,
      allowAlways: () => {},
    })

    const caller = { sessionId: 'sess-1', project: '/repo/app' }
    await expect(tools.call(caller, 'device_snapshot', { deviceId: 'phone-1' })).rejects.toThrow(
      'prompt failed',
    )
    const next = await tools.call(caller, 'device_snapshot', { deviceId: 'phone-1' })
    expect(ask).toHaveBeenCalledTimes(2)
    expect(next.isError).toBeUndefined()
  })
})

describe('DeviceTools screenshot MIME emission', () => {
  const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString(
    'base64',
  )
  const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')
  const UNKNOWN_B64 = Buffer.from('plain-bytes').toString('base64')

  async function takeScreenshot(result: {
    image: string
    imageMimeType?: 'image/jpeg' | 'image/png'
  }) {
    const tools = new DeviceTools({
      call: vi.fn(async (call: DeviceCall) => {
        if (call.kind === 'list') {
          return { result: { text: 'devices', value: { devices: [SIMULATOR] } } }
        }
        return { result: { text: 'Screenshot of the device.', ...result } }
      }),
      sessionOf: (sid) => sid,
      agentName: () => 'Claude Code',
      projectOf: () => '/repo/app',
      ask: vi.fn(async (): Promise<DeviceAccessAnswer> => 'session'),
      alwaysAllowed: () => true,
      allowAlways: () => {},
    })
    return tools.call({ sessionId: 'sess-1', project: '/repo/app' }, 'device_screenshot', {
      deviceId: 'sim-1',
    })
  }

  it('emits image/jpeg when JPEG bytes and imageMimeType are returned', async () => {
    const res = await takeScreenshot({ image: JPEG_B64, imageMimeType: 'image/jpeg' })
    expect(res.content).toEqual([
      { type: 'text', text: 'Screenshot of the device.' },
      { type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' },
    ])
  })

  it('emits image/png when PNG bytes are returned', async () => {
    const res = await takeScreenshot({ image: PNG_B64, imageMimeType: 'image/png' })
    expect(res.content).toEqual([
      { type: 'text', text: 'Screenshot of the device.' },
      { type: 'image', data: PNG_B64, mimeType: 'image/png' },
    ])
  })

  it('prefers magic-byte sniffing over omitted or mismatched imageMimeType', async () => {
    const jpegWithoutHint = await takeScreenshot({ image: JPEG_B64 })
    expect(jpegWithoutHint.content[1]).toEqual({
      type: 'image',
      data: JPEG_B64,
      mimeType: 'image/jpeg',
    })

    const jpegMismatchedHint = await takeScreenshot({
      image: JPEG_B64,
      imageMimeType: 'image/png',
    })
    expect(jpegMismatchedHint.content[1]).toEqual({
      type: 'image',
      data: JPEG_B64,
      mimeType: 'image/jpeg',
    })

    const pngMismatchedHint = await takeScreenshot({
      image: PNG_B64,
      imageMimeType: 'image/jpeg',
    })
    expect(pngMismatchedHint.content[1]).toEqual({
      type: 'image',
      data: PNG_B64,
      mimeType: 'image/png',
    })
  })

  it('falls back to imageMimeType or image/png when bytes have no recognized image signature', async () => {
    const withHint = await takeScreenshot({ image: UNKNOWN_B64, imageMimeType: 'image/jpeg' })
    expect(withHint.content[1]).toEqual({
      type: 'image',
      data: UNKNOWN_B64,
      mimeType: 'image/jpeg',
    })

    const withoutHint = await takeScreenshot({ image: UNKNOWN_B64 })
    expect(withoutHint.content[1]).toEqual({
      type: 'image',
      data: UNKNOWN_B64,
      mimeType: 'image/png',
    })
  })

  it('allows physical devices directly when isFullAccess is true, while relaxed fullAccess still prompts', async () => {
    const askFull = vi.fn(async (): Promise<DeviceAccessAnswer> => 'deny')
    const usedFull = vi.fn()
    const fullTools = new DeviceTools({
      call: vi.fn(async (call: DeviceCall) =>
        call.kind === 'list'
          ? { result: { text: 'devices', value: { devices: [PHYSICAL_PHONE] } } }
          : { result: { text: 'ok', value: { ok: true } } },
      ),
      sessionOf: (sid) => sid,
      agentName: () => 'Claude Code',
      projectOf: () => '/repo/app',
      ask: askFull,
      alwaysAllowed: () => false,
      allowAlways: () => {},
      fullAccess: () => true,
      isFullAccess: () => true,
      used: usedFull,
    })

    const fullRes = await fullTools.call(
      { sessionId: 'sess-full', project: '/repo/app' },
      'device_snapshot',
      { deviceId: 'phone-1' },
    )
    expect(fullRes.isError).toBeUndefined()
    expect(askFull).not.toHaveBeenCalled()
    expect(usedFull).toHaveBeenCalledWith('sess-full', PHYSICAL_PHONE.name)

    const askRelaxed = vi.fn(async (): Promise<DeviceAccessAnswer> => 'deny')
    const relaxedTools = new DeviceTools({
      call: vi.fn(async (call: DeviceCall) =>
        call.kind === 'list'
          ? { result: { text: 'devices', value: { devices: [PHYSICAL_PHONE] } } }
          : { result: { text: 'ok', value: { ok: true } } },
      ),
      sessionOf: (sid) => sid,
      agentName: () => 'Claude Code',
      projectOf: () => '/repo/app',
      ask: askRelaxed,
      alwaysAllowed: () => false,
      allowAlways: () => {},
      fullAccess: () => true,
      isFullAccess: () => false,
    })

    const relaxedRes = await relaxedTools.call(
      { sessionId: 'sess-relaxed', project: '/repo/app' },
      'device_snapshot',
      { deviceId: 'phone-1' },
    )
    expect(relaxedRes.isError).toBe(true)
    expect(askRelaxed).toHaveBeenCalledTimes(1)
  })
})
