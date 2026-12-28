import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerHold } from '@shared/computer-use'
import { type NativePluginRunState } from '@shared/native-plugins'
import {
  decodeOpenPayload,
  encodeAckPayload,
  encodeBusFrame,
  PluginStreamFrameDecoder,
  PluginStreamFrameType,
} from '@shared/plugin-stream-bus'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError, type PortError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { PairedDevice } from '@shared/remote/device'
import { assertRemoteSettingsPatchAllowed } from '@shared/remote/host-admin'
import type { MuxStream } from '@shared/remote/stream-mux'
import {
  REMOTE_DESKTOP_ID,
  DEFAULT_REMOTE_DESKTOP_SETTINGS,
  decodeRemoteDesktopVideoFrame,
  encodeRemoteDesktopControlMessage,
  encodeRemoteDesktopVideoFrame,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_IPC_PROTOCOL_VERSION,
  REMOTE_DESKTOP_RUNAWAY_IN_FLIGHT_FRAMES,
  REMOTE_DESKTOP_SCTP_MAX_BUFFERED_BYTES,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopControlDecoder,
  RemoteDesktopVideoStreamDecoder,
  type RemoteDesktopDisplay,
  type RemoteDesktopEvent,
  type RemoteDesktopHostToPluginControl,
  type RemoteDesktopHostToViewerControl,
  type RemoteDesktopIndicatorState,
  type RemoteDesktopPluginToHostControl,
  type RemoteDesktopSettings,
  type RemoteDesktopVideoPacket,
} from '@shared/remote-desktop'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { DataLaneRouter } from '../../remote-host/data-lane'
import { spawnManagedNativeProcess, type ManagedNativeProcess } from '../native-plugins/host'
import {
  RemoteDesktopHostService,
  type RemoteDesktopCaller,
  type RemoteDesktopLanePortMessage,
} from './host-service'
import {
  LocalRemoteDesktopPluginBridge,
  type RemoteDesktopPluginBridge,
  type RemoteDesktopPluginState,
  type RemoteDesktopPluginViewerStreams,
} from './plugin-bridge'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-rd-host-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const TEST_DISPLAYS: RemoteDesktopDisplay[] = [
  {
    id: 1,
    index: 0,
    name: 'Built-in Retina Display',
    width: 2560,
    height: 1440,
    scaleFactor: 2,
    primary: true,
  },
  {
    id: 2,
    index: 1,
    name: 'Studio Display',
    width: 5120,
    height: 2880,
    scaleFactor: 2,
    primary: false,
  },
]

interface MockViewerHandle extends RemoteDesktopPluginViewerStreams {
  sentControls: RemoteDesktopHostToPluginControl[]
  closeCalls: number
  emitControl(msg: RemoteDesktopPluginToHostControl): void
  emitVideo(bytes: Uint8Array): void
  emitClose(): void
}

class MockPluginBridge implements RemoteDesktopPluginBridge {
  readonly events = new EventEmitter()
  runState: NativePluginRunState = { state: 'off' }
  state: RemoteDesktopPluginState = {
    version: '1.0.0',
    hardwareEncoder: true,
    permissions: { screenRecording: true, accessibility: true },
    displays: structuredClone(TEST_DISPLAYS),
  }
  readonly viewerHandles = new Map<string, MockViewerHandle>()
  disconnectAllCalls = 0
  stopCalls = 0

  onStateChange(listener: (state: RemoteDesktopPluginState) => void): () => void {
    this.events.on('state', listener)
    return () => this.events.off('state', listener)
  }

  onRunStateChange(listener: (state: NativePluginRunState) => void): () => void {
    this.events.on('runState', listener)
    return () => this.events.off('runState', listener)
  }

  async ensureStarted(): Promise<RemoteDesktopPluginState> {
    this.runState = { state: 'running' }
    this.events.emit('runState', this.runState)
    return structuredClone(this.state)
  }

  async probe(): Promise<RemoteDesktopPluginState> {
    return structuredClone(this.state)
  }

  async requestPermission(
    permission: 'screenRecording' | 'accessibility',
  ): Promise<RemoteDesktopPluginState> {
    this.state = {
      ...this.state,
      permissions: { ...this.state.permissions, [permission]: true },
    }
    this.events.emit('state', structuredClone(this.state))
    return structuredClone(this.state)
  }

  async openViewerStreams(params: {
    viewerId: string
    peerDeviceId: string
    peerDeviceName: string
    via: 'direct' | 'relay' | 'local'
  }): Promise<RemoteDesktopPluginViewerStreams> {
    const controlListeners = new Set<(msg: RemoteDesktopPluginToHostControl) => void>()
    const videoListeners = new Set<(bytes: Uint8Array) => void>()
    const closeListeners = new Set<(err?: PortError) => void>()
    const sentControls: RemoteDesktopHostToPluginControl[] = []

    const handle: MockViewerHandle = {
      sentControls,
      closeCalls: 0,
      sendControl: async (msg) => {
        sentControls.push(msg)
      },
      onControl: (listener) => {
        controlListeners.add(listener)
        return () => controlListeners.delete(listener)
      },
      onVideoBytes: (listener) => {
        videoListeners.add(listener)
        return () => videoListeners.delete(listener)
      },
      onClose: (listener) => {
        closeListeners.add(listener)
        return () => closeListeners.delete(listener)
      },
      close: async () => {
        handle.closeCalls++
      },
      emitControl: (msg) => {
        for (const l of controlListeners) l(msg)
      },
      emitVideo: (bytes) => {
        for (const l of videoListeners) l(bytes)
      },
      emitClose: () => {
        for (const l of closeListeners) l()
      },
    }

    this.viewerHandles.set(params.viewerId, handle)
    return handle
  }

  async disconnectAll(): Promise<void> {
    this.disconnectAllCalls++
  }

  async stop(): Promise<void> {
    this.stopCalls++
    this.runState = { state: 'off' }
    this.events.emit('runState', this.runState)
  }
}

function createMemoryPortPair(): {
  client: PortChannel
  host: PortChannel
  clientEvents: RemoteDesktopEvent[]
  rpc: (method: string, params?: unknown) => Promise<unknown>
} {
  let hostOnMsg: ((data: unknown) => void) | null = null
  let hostOnClose: (() => void) | null = null
  let clientOnMsg: ((data: unknown) => void) | null = null
  let clientOnClose: (() => void) | null = null
  let closed = false

  const host: PortChannel = {
    send: (msg) => {
      if (!closed) clientOnMsg?.(msg)
    },
    onMessage: (listener) => {
      hostOnMsg = listener
    },
    onClose: (listener) => {
      hostOnClose = listener
    },
    close: () => {
      if (closed) return
      closed = true
      hostOnClose?.()
      clientOnClose?.()
    },
  }

  const client: PortChannel = {
    send: (msg) => {
      if (!closed) hostOnMsg?.(msg)
    },
    onMessage: (listener) => {
      clientOnMsg = listener
    },
    onClose: (listener) => {
      clientOnClose = listener
    },
    close: () => {
      if (closed) return
      closed = true
      clientOnClose?.()
      hostOnClose?.()
    },
  }

  const clientEvents: RemoteDesktopEvent[] = []
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>()
  let nextId = 1

  client.onMessage((raw) => {
    const msg = raw as Record<string, unknown>
    if (msg.type === 'event') {
      clientEvents.push(msg.event as RemoteDesktopEvent)
    } else if (msg.type === 'response' && typeof msg.id === 'number') {
      pending.get(msg.id)?.resolve(msg.result)
      pending.delete(msg.id)
    } else if (msg.type === 'error' && typeof msg.id === 'number') {
      const err = msg.error as PortError
      pending.get(msg.id)?.reject(new PortRequestError(err))
      pending.delete(msg.id)
    }
  })

  const rpc = (method: string, params?: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      client.send({ type: 'request', id, method, params })
    })

  return { client, host, clientEvents, rpc }
}

describe('Remote Desktop security gate, mutex, backpressure & Stream Bus integration', () => {
  it('forbids remote devices from flipping remoteDesktop.enabled from false to true, while allowing disable & quality updates', () => {
    const disabledSettings = structuredClone(DEFAULT_SETTINGS)
    expect(disabledSettings.remoteDesktop.enabled).toBe(false)

    let caught: unknown
    try {
      assertRemoteSettingsPatchAllowed(disabledSettings, { remoteDesktop: { enabled: true } })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PortRequestError)
    expect((caught as PortRequestError).code).toBe('forbidden')

    // Quality updates and disabling remain allowed remotely.
    expect(() =>
      assertRemoteSettingsPatchAllowed(disabledSettings, {
        remoteDesktop: { defaultQuality: 'crisp' },
      }),
    ).not.toThrow()

    const enabledSettings = structuredClone(DEFAULT_SETTINGS)
    enabledSettings.remoteDesktop.enabled = true
    expect(() =>
      assertRemoteSettingsPatchAllowed(enabledSettings, { remoteDesktop: { enabled: false } }),
    ).not.toThrow()
    expect(() =>
      assertRemoteSettingsPatchAllowed(enabledSettings, { remoteDesktop: { enabled: true } }),
    ).not.toThrow()
  })

  it('rejects isolated Bot callers and remote calls to local-only setup methods with forbidden', async () => {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge,
    })

    const botCaller: RemoteDesktopCaller = {
      kind: 'remote',
      deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      deviceName: 'External Bot',
      via: 'relay',
      role: 'bot',
    }
    await expect(
      service.handleRequest(botCaller, 'remoteDesktop.status', {}),
    ).rejects.toMatchObject({
      code: 'forbidden',
    })
    await expect(service.handleRequest(botCaller, 'remoteDesktop.open', {})).rejects.toMatchObject({
      code: 'forbidden',
    })

    const ownerCaller: RemoteDesktopCaller = {
      kind: 'remote',
      deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      deviceName: 'iPhone 17 Pro',
      via: 'relay',
      role: 'owner',
    }
    for (const localMethod of [
      'remoteDesktop.probePermissions',
      'remoteDesktop.requestPermission',
      'remoteDesktop.disconnectAll',
    ]) {
      await expect(service.handleRequest(ownerCaller, localMethod, {})).rejects.toMatchObject({
        code: 'forbidden',
      })
    }

    await service.dispose()
  })

  it('enforces single-controller mutex, atomic takeOver, strict view-mode input dropping, and Computer Use handoff', async () => {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const indicators: (RemoteDesktopIndicatorState | null)[] = []
    let currentHold: ComputerHold | null = {
      sessionId: 'sess-cu-1',
      agentId: 'codex',
      agentName: 'Codex',
      app: 'Safari',
      appPath: null,
      control: 'agent',
      act: null,
      window: null,
    }
    const pausedSessions: string[] = []
    const onPointerInput = vi.fn()

    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      getComputerHold: () => currentHold,
      pauseComputerUse: (sessionId) => {
        pausedSessions.push(sessionId)
        if (currentHold && currentHold.sessionId === sessionId) {
          currentHold = { ...currentHold, control: 'you' }
        }
      },
      onIndicatorChange: (ind) => indicators.push(ind),
      onPointerInput,
      bridge,
    })

    const p1 = createMemoryPortPair()
    const p2 = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: '11111111111111111111111111111111', deviceName: 'MacBook Air', via: 'direct' },
      p1.host,
    )
    service.connectRemotePort(
      { deviceId: '22222222222222222222222222222222', deviceName: 'iPad Pro', via: 'relay' },
      p2.host,
    )

    // Computer Use agent operator exposed in status before opening (including cross-host provenance when set).
    currentHold = {
      ...currentHold!,
      sourceHostName: 'Office Mac',
      sourceSessionId: 'remote-sess-1',
    }
    const statusBefore = (await p1.rpc('remoteDesktop.status', {})) as {
      agentOperator: {
        sessionId: string
        agentName: string
        sourceHostName?: string
        sourceSessionId?: string
      } | null
    }
    expect(statusBefore.agentOperator).toEqual({
      sessionId: 'sess-cu-1',
      agentName: 'Codex',
      sourceHostName: 'Office Mac',
      sourceSessionId: 'remote-sess-1',
    })

    // Viewer 1 opens -> gets control, pauses Computer Use, and updates top indicator pill.
    const open1 = (await p1.rpc('remoteDesktop.open', { mode: 'control' })) as {
      viewerId: string
      mode: string
      activeController: { deviceName: string } | null
    }
    expect(open1.mode).toBe('control')
    expect(open1.activeController?.deviceName).toBe('MacBook Air')
    expect(pausedSessions).toEqual(['sess-cu-1'])
    expect(indicators.at(-1)).toEqual({
      mode: 'control',
      deviceId: '11111111111111111111111111111111',
      deviceName: 'MacBook Air',
      viewerCount: 1,
    })

    // Viewer 2 opens with mode 'control' without takeOver -> automatically opens in 'view'.
    const open2 = (await p2.rpc('remoteDesktop.open', { mode: 'control' })) as {
      viewerId: string
      mode: string
      activeController: { viewerId: string; deviceName: string } | null
    }
    expect(open2.mode).toBe('view')
    expect(open2.activeController?.viewerId).toBe(open1.viewerId)

    const h1 = bridge.viewerHandles.get(open1.viewerId)!
    const h2 = bridge.viewerHandles.get(open2.viewerId)!

    // Input from read-only Viewer 2 is STRICTLY DROPPED.
    await p2.rpc('remoteDesktop.input', {
      viewerId: open2.viewerId,
      event: { kind: 'mouseMove', x: 0.4, y: 0.6 },
    })
    expect(h2.sentControls.filter((m) => m.type === 'input')).toHaveLength(0)
    expect(onPointerInput).not.toHaveBeenCalled()

    // Input from controlling Viewer 1 is forwarded.
    await p1.rpc('remoteDesktop.input', {
      viewerId: open1.viewerId,
      event: { kind: 'mouseMove', x: 0.25, y: 0.75 },
    })
    expect(h1.sentControls.filter((m) => m.type === 'input')).toHaveLength(1)
    expect(onPointerInput.mock.calls).toEqual([[{ kind: 'mouseMove', x: 0.25, y: 0.75 }, true]])

    // Viewer 2 calls takeOver -> atomic promotion + demotion of Viewer 1 + modeChanged events.
    const takeOver = (await p2.rpc('remoteDesktop.takeOver', { viewerId: open2.viewerId })) as {
      mode: string
      activeController: { viewerId: string; deviceName: string }
    }
    expect(takeOver.mode).toBe('control')
    expect(takeOver.activeController.viewerId).toBe(open2.viewerId)
    expect(indicators.at(-1)).toEqual({
      mode: 'control',
      deviceId: '22222222222222222222222222222222',
      deviceName: 'iPad Pro',
      viewerCount: 2,
    })

    expect(
      p1.clientEvents.some(
        (e) =>
          e.type === 'remoteDesktop.modeChanged' &&
          e.viewerId === open1.viewerId &&
          e.mode === 'view',
      ),
    ).toBe(true)
    expect(
      p2.clientEvents.some(
        (e) =>
          e.type === 'remoteDesktop.modeChanged' &&
          e.viewerId === open2.viewerId &&
          e.mode === 'control',
      ),
    ).toBe(true)

    // Now Viewer 1's input is dropped while Viewer 2's input is forwarded!
    await p1.rpc('remoteDesktop.input', {
      viewerId: open1.viewerId,
      event: { kind: 'key', code: 'KeyA', action: 'press' },
    })
    expect(h1.sentControls.filter((m) => m.type === 'input')).toHaveLength(1)

    await p2.rpc('remoteDesktop.input', {
      viewerId: open2.viewerId,
      event: { kind: 'key', code: 'KeyB', action: 'press' },
    })
    expect(h2.sentControls.filter((m) => m.type === 'input')).toHaveLength(1)
    // Keys say nothing of the pointer.
    expect(onPointerInput).toHaveBeenCalledTimes(1)

    // Host top indicator "Read-only" button demotes Viewer 2 to view-only.
    await service.demoteActiveControllerToReadOnly()
    expect(indicators.at(-1)?.mode).toBe('view')

    await service.dispose()
    expect(indicators.at(-1)).toBeNull()
  })

  it('never drops encoded delta frames mid-stream on RPC, forwards rich video.ack metrics, and recovers cleanly on runaway backlog', async () => {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge,
    })

    const p = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: '33333333333333333333333333333333', deviceName: 'Safari Web', via: 'direct' },
      p.host,
    )

    const opened = (await p.rpc('remoteDesktop.open', { mode: 'view', localCursor: true })) as {
      viewerId: string
    }
    const handle = bridge.viewerHandles.get(opened.viewerId)!
    expect(handle.sentControls[0]).toMatchObject({ type: 'session.start', localCursor: true })

    const sendPacket = (kind: 'config' | 'key' | 'delta', seq: number): void => {
      handle.emitVideo(
        encodeRemoteDesktopVideoFrame({
          kind,
          displayIndex: 0,
          cursorIncluded: false,
          hardwareEncoded: true,
          seq,
          timestampUs: seq * 16_667,
          width: 1280,
          height: 720,
          payload: new Uint8Array([seq & 0xff]),
        }),
      )
    }

    // Normal in-flight burst: ALL encoded P-frames MUST be delivered intact (no destructive drops, no IDR storm).
    sendPacket('config', 0)
    sendPacket('key', 1)
    sendPacket('delta', 2)
    sendPacket('delta', 3)
    sendPacket('delta', 4)
    sendPacket('delta', 5)

    const deliveredFrames = () =>
      p.clientEvents.filter(
        (e): e is Extract<RemoteDesktopEvent, { type: 'remoteDesktop.frame' }> =>
          e.type === 'remoteDesktop.frame',
      )

    expect(deliveredFrames().map((f) => [f.kind, f.seq])).toEqual([
      ['config', 0],
      ['key', 1],
      ['delta', 2],
      ['delta', 3],
      ['delta', 4],
      ['delta', 5],
    ])
    expect(handle.sentControls.filter((m) => m.type === 'video.requestKeyframe')).toHaveLength(0)

    // Ack forwards recvAtUs, bytes, and decodeMs cleanly without spuriously requesting a keyframe.
    await p.rpc('remoteDesktop.ack', {
      viewerId: opened.viewerId,
      seq: 5,
      recvAtUs: 123_456,
      bytes: 18_432,
      decodeMs: 3.1,
    })
    expect(handle.sentControls).toContainEqual({
      type: 'video.ack',
      seq: 5,
      recvAtUs: 123_456,
      bytes: 18_432,
      decodeMs: 3.1,
    })
    expect(handle.sentControls.filter((m) => m.type === 'video.requestKeyframe')).toHaveLength(0)

    // Extreme runaway safety net: once unacked exceeds ceiling, drop deltas cleanly to next IDR once.
    const startSeq = 10
    for (let i = 0; i <= REMOTE_DESKTOP_RUNAWAY_IN_FLIGHT_FRAMES + 2; i++) {
      sendPacket('delta', startSeq + i)
    }
    expect(handle.sentControls.filter((m) => m.type === 'video.requestKeyframe')).toHaveLength(1)
    const countBeforeKey = deliveredFrames().length
    // Subsequent deltas while waiting for IDR are skipped cleanly without spamming IDR requests.
    sendPacket('delta', 200)
    expect(deliveredFrames().length).toBe(countBeforeKey)
    expect(handle.sentControls.filter((m) => m.type === 'video.requestKeyframe')).toHaveLength(1)
    // Next IDR replays config if needed and resumes streaming cleanly.
    sendPacket('key', 201)
    expect(deliveredFrames().at(-1)).toMatchObject({ kind: 'key', seq: 201 })

    await service.dispose()
  })

  it('replays cached avcC config and forwards video.requestKeyframe on remoteDesktop.requestKeyframe, enforcing viewer ownership', async () => {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge,
    })

    const ownerPort = createMemoryPortPair()
    const otherPort = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: '11111111111111111111111111111111', deviceName: 'Owner Mac', via: 'direct' },
      ownerPort.host,
    )
    service.connectRemotePort(
      { deviceId: '22222222222222222222222222222222', deviceName: 'Other Device', via: 'direct' },
      otherPort.host,
    )

    const opened = (await ownerPort.rpc('remoteDesktop.open', { mode: 'control' })) as {
      viewerId: string
    }
    const handle = bridge.viewerHandles.get(opened.viewerId)!

    const emitPkt = (kind: 'config' | 'key' | 'delta', seq: number, payload: number[]): void => {
      handle.emitVideo(
        encodeRemoteDesktopVideoFrame({
          kind,
          displayIndex: 0,
          cursorIncluded: true,
          hardwareEncoded: true,
          seq,
          timestampUs: seq * 16_667,
          width: 1920,
          height: 1080,
          payload: new Uint8Array(payload),
        }),
      )
    }

    const frames = () =>
      ownerPort.clientEvents.filter(
        (e): e is Extract<RemoteDesktopEvent, { type: 'remoteDesktop.frame' }> =>
          e.type === 'remoteDesktop.frame',
      )

    // Initial config + 2 in-flight frames fill the RPC window without any ack yet.
    emitPkt('config', 1, [0x01, 0x64, 0x00, 0x28, 0xff])
    emitPkt('key', 2, [0x65, 0x01])
    emitPkt('delta', 3, [0x41, 0x02])
    expect(frames().map((f) => [f.kind, f.seq])).toEqual([
      ['config', 1],
      ['key', 2],
      ['delta', 3],
    ])

    // A different remote device must be rejected with forbidden.
    await expect(
      otherPort.rpc('remoteDesktop.requestKeyframe', { viewerId: opened.viewerId }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // Owner requests a fresh keyframe: host immediately replays cached avcC config, clears stale
    // in-flight gating, and forwards video.requestKeyframe to the plugin.
    await expect(
      ownerPort.rpc('remoteDesktop.requestKeyframe', { viewerId: opened.viewerId }),
    ).resolves.toEqual({ ok: true })
    expect(handle.sentControls).toContainEqual({ type: 'video.requestKeyframe' })
    expect(frames().map((f) => [f.kind, f.seq])).toEqual([
      ['config', 1],
      ['key', 2],
      ['delta', 3],
      ['config', 1],
    ])

    // The recovery keyframe delivers immediately (not wedged behind stale seq 2/3) without
    // duplicating config right after the requestKeyframe replay.
    emitPkt('key', 30, [0x65, 0x30])
    expect(frames().map((f) => [f.kind, f.seq])).toEqual([
      ['config', 1],
      ['key', 2],
      ['delta', 3],
      ['config', 1],
      ['key', 30],
    ])

    // Without an ack since config(1), a subsequent unacked keyframe auto-replays cached config.
    await ownerPort.rpc('remoteDesktop.ack', { viewerId: opened.viewerId, seq: 0 })
    emitPkt('key', 60, [0x65, 0x60])
    expect(frames().map((f) => [f.kind, f.seq])).toEqual([
      ['config', 1],
      ['key', 2],
      ['delta', 3],
      ['config', 1],
      ['key', 30],
      ['config', 1],
      ['key', 60],
    ])

    // Once the viewer acks >= config.seq, subsequent keyframes do not replay config redundantly.
    await ownerPort.rpc('remoteDesktop.ack', { viewerId: opened.viewerId, seq: 60 })
    emitPkt('key', 90, [0x65, 0x90])
    expect(frames().map((f) => [f.kind, f.seq])).toEqual([
      ['config', 1],
      ['key', 2],
      ['delta', 3],
      ['config', 1],
      ['key', 30],
      ['config', 1],
      ['key', 60],
      ['key', 90],
    ])

    await service.dispose()
  })

  it('delivers the remoteDesktop.open response before dispatching session.start to the plugin', async () => {
    const order: string[] = []
    const bridge = new MockPluginBridge()
    const origOpenStreams = bridge.openViewerStreams.bind(bridge)
    bridge.openViewerStreams = async (params) => {
      const handle = (await origOpenStreams(params)) as MockViewerHandle
      const origSendControl = handle.sendControl
      handle.sendControl = async (msg) => {
        if (msg.type === 'session.start') {
          order.push('plugin:session.start')
          handle.emitVideo(
            encodeRemoteDesktopVideoFrame({
              kind: 'config',
              displayIndex: 0,
              cursorIncluded: true,
              hardwareEncoded: true,
              seq: 1,
              timestampUs: 1_000,
              width: 1920,
              height: 1080,
              payload: new Uint8Array([0x01, 0x64, 0x00, 0x28]),
            }),
          )
        }
        return origSendControl(msg)
      }
      return handle
    }

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge,
    })

    const p = createMemoryPortPair()
    const origSend = p.host.send.bind(p.host)
    p.host.send = (raw) => {
      const msg = raw as { type?: string; event?: { type?: string } }
      if (msg.type === 'response') order.push('port:open-response')
      if (msg.type === 'event' && msg.event?.type === 'remoteDesktop.frame') {
        order.push('port:frame-config')
      }
      origSend(raw)
    }

    service.connectRemotePort(
      { deviceId: '88888888888888888888888888888888', deviceName: 'MacBook', via: 'direct' },
      p.host,
    )

    const opened = (await p.rpc('remoteDesktop.open', { mode: 'control' })) as { viewerId: string }
    expect(opened.viewerId).toBeTruthy()
    expect(order).toEqual(['port:open-response', 'plugin:session.start', 'port:frame-config'])

    await service.dispose()
  })

  it('triggers OS screen lock on remote controller disconnect only when autoLockOnDisconnect is enabled', async () => {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = {
      ...DEFAULT_REMOTE_DESKTOP_SETTINGS,
      enabled: true,
      autoLockOnDisconnect: true,
    }
    const lockScreen = vi.fn(async () => true)
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      lockScreen,
      bridge,
    })

    const p = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: '44444444444444444444444444444444', deviceName: 'iPhone', via: 'relay' },
      p.host,
    )

    const opened = (await p.rpc('remoteDesktop.open', { mode: 'control' })) as { viewerId: string }
    await p.rpc('remoteDesktop.close', { viewerId: opened.viewerId })
    expect(lockScreen).toHaveBeenCalledTimes(1)
    expect(bridge.disconnectAllCalls).toBeGreaterThanOrEqual(1)

    // View-only disconnect does NOT lock the screen.
    const viewOnly = (await p.rpc('remoteDesktop.open', { mode: 'view' })) as { viewerId: string }
    await p.rpc('remoteDesktop.close', { viewerId: viewOnly.viewerId })
    expect(lockScreen).toHaveBeenCalledTimes(1)

    await service.dispose()
  })

  it('bridges a mock Tier 3 plugin over a real 0600 PluginStreamBus socket to DataLaneRouter with raw 24-byte video packets (zero base64)', async () => {
    const socketDir = await makeTempDir()
    let socketPathFromHandshake = ''
    let pluginSocket: net.Socket | null = null
    let pluginVideoStreamId = 0

    const rawVideoPacket = encodeRemoteDesktopVideoFrame({
      kind: 'key',
      displayIndex: 0,
      cursorIncluded: false,
      hardwareEncoded: true,
      seq: 7,
      timestampUs: 99_999,
      width: 1920,
      height: 1080,
      payload: new Uint8Array([0, 0, 0, 4, 0x65, 0x88, 0x80, 0x01]),
    })

    // Mock native plugin process speaking real stdio JSON + real PluginStreamBus v1 socket frames.
    const spawnProcess = async (): Promise<ManagedNativeProcess> => {
      const stdoutListeners: ((chunk: Uint8Array) => void)[] = []
      const exitListeners: ((code: number | null, signal: string | null) => void)[] = []
      const busDecoder = new PluginStreamFrameDecoder()

      const emitStdout = (obj: unknown): void => {
        const bytes = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8')
        for (const l of stdoutListeners) l(bytes)
      }

      return {
        write: (line: string) => {
          const msg = JSON.parse(line.trim()) as Record<string, unknown>
          if (msg.type === 'kettu.handshake') {
            expect(msg.protocolVersion).toBe(REMOTE_DESKTOP_IPC_PROTOCOL_VERSION)
            const sb = msg.streamBus as {
              socketPath: string
              tokenHex: string
              protocolVersion: number
            }
            expect(sb.protocolVersion).toBe(1)
            socketPathFromHandshake = sb.socketPath
            const sock = net.createConnection(sb.socketPath, () => {
              sock.write(Buffer.from(sb.tokenHex, 'hex'))
              emitStdout({
                type: 'rd.ready',
                version: '1.0.0',
                platform: 'darwin',
                hardwareEncoder: true,
                permissions: { screenRecording: true, accessibility: true },
                displays: TEST_DISPLAYS,
              })
            })
            pluginSocket = sock
            sock.on('data', (chunk: Buffer) => {
              const decoded = busDecoder.push(chunk)
              if (!decoded.ok) return
              for (const frame of decoded.frames) {
                if (frame.type === PluginStreamFrameType.OPEN) {
                  const open = decodeOpenPayload(frame.payload)
                  sock.write(
                    encodeBusFrame({
                      type: PluginStreamFrameType.ACK,
                      streamId: frame.streamId,
                      payload: encodeAckPayload({ ok: true, initWindow: 262_144 }),
                    }),
                  )
                  if (open?.channel === REMOTE_DESKTOP_VIDEO_CHANNEL) {
                    pluginVideoStreamId = frame.streamId
                  }
                }
              }
            })
          } else if (msg.type === 'quit') {
            pluginSocket?.destroy()
            for (const l of exitListeners) l(0, null)
          }
        },
        onStdout: (listener) => stdoutListeners.push(listener),
        onStderr: () => {},
        onExit: (listener) => exitListeners.push(listener),
        kill: () => {
          pluginSocket?.destroy()
          for (const l of exitListeners) l(null, 'SIGKILL')
        },
      }
    }

    const realBridge = new LocalRemoteDesktopPluginBridge({
      platform: 'darwin',
      socketDir,
      spawnProcess,
    })

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/bin',
      bridge: realBridge,
    })

    const router = new DataLaneRouter()
    const offLane = service.registerDataLane(router)

    const p = createMemoryPortPair()
    const deviceId = '55555555555555555555555555555555'
    service.connectRemotePort({ deviceId, deviceName: 'Desktop Client', via: 'direct' }, p.host)

    const opened = (await p.rpc('remoteDesktop.open', { mode: 'control' })) as { viewerId: string }

    // Verify the local Unix Domain Socket has strict 0600 permissions.
    if (process.platform !== 'win32') {
      const sockStat = await stat(socketPathFromHandshake)
      expect(sockStat.mode & 0o777).toBe(0o600)
    }

    // Attach Data Lane rd/video stream for this viewer and capture raw binary bytes.
    const receivedRaw: Uint8Array[] = []
    let accepted = false
    const device: PairedDevice = {
      id: deviceId,
      publicKey: '',
      name: 'Desktop Client',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
      addedAt: 0,
      lastConnectedAt: Date.now(),
      account: null,
    }
    const target: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_ID,
      channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
    }

    await router.dispatch({
      streamId: 1,
      device,
      via: 'direct',
      target,
      initWindow: 1_048_576,
      meta: { viewerId: opened.viewerId },
      accept: () => {
        accepted = true
        const sinkStream: MuxStream = {
          id: 1,
          target,
          sendCredit: 1_048_576,
          receiveWindow: 1_048_576,
          localEnded: false,
          remoteEnded: false,
          closed: false,
          done: Promise.resolve(),
          write: async (data) => {
            receivedRaw.push(new Uint8Array(data))
          },
          end: async () => {},
          cancel: async () => {},
          onData: () => () => {},
          onEnd: () => () => {},
          onClose: () => () => {},
          consume: () => {},
          grantCredit: () => {},
        }
        return sinkStream
      },
      reject: (err) => {
        throw new Error(`Unexpected lane rejection: ${JSON.stringify(err)}`)
      },
    })

    expect(accepted).toBe(true)
    expect(pluginVideoStreamId).toBeGreaterThan(0)
    expect(router.hasPlugin(REMOTE_DESKTOP_ID, REMOTE_DESKTOP_CONTROL_CHANNEL)).toBe(true)
    expect(router.hasPlugin(REMOTE_DESKTOP_ID, REMOTE_DESKTOP_VIDEO_CHANNEL)).toBe(true)

    // Mock plugin writes a raw 24-byte-header video frame into the local Stream Bus socket.
    pluginSocket!.write(
      encodeBusFrame({
        type: PluginStreamFrameType.DATA,
        streamId: pluginVideoStreamId,
        payload: rawVideoPacket,
      }),
    )

    // Wait briefly for socket -> PluginStreamBus -> RemoteDesktopHostService -> DataLane MuxStream.
    const deadline = Date.now() + 10_000
    while (receivedRaw.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }

    expect(receivedRaw.length).toBeGreaterThan(0)
    const combined = Buffer.concat(receivedRaw.map((c) => Buffer.from(c)))
    expect(Array.from(combined)).toEqual(Array.from(rawVideoPacket))

    // RPC port must NOT have received base64 frames while Data Lane video is attached.
    expect(p.clientEvents.filter((e) => e.type === 'remoteDesktop.frame')).toHaveLength(0)

    offLane()
    await service.dispose()
    await realBridge.dispose()
  })

  it('resolves LocalRemoteDesktopPluginBridge.stop() immediately when the child process already exited', async () => {
    const socketDir = await makeTempDir()
    const bridge = new LocalRemoteDesktopPluginBridge({
      platform: 'darwin',
      socketDir,
      quitWaitMs: 5_000,
      spawnProcess: () => {
        const stdoutListeners: ((chunk: Uint8Array) => void)[] = []
        let exitListener: ((code: number | null, signal: string | null) => void) | null = null
        return {
          write: (line: string) => {
            const msg = JSON.parse(line.trim()) as Record<string, unknown>
            if (msg.type === 'kettu.handshake') {
              // Simulate ready followed by an immediate crash before stop() runs.
              for (const l of stdoutListeners) {
                l(
                  Buffer.from(
                    `${JSON.stringify({
                      type: 'rd.ready',
                      version: '1.0.0',
                      hardwareEncoder: true,
                      permissions: { screenRecording: true, accessibility: true },
                      displays: TEST_DISPLAYS,
                    })}\n`,
                    'utf8',
                  ),
                )
              }
              queueMicrotask(() => exitListener?.(1, null))
            }
          },
          onStdout: (listener) => stdoutListeners.push(listener),
          onStderr: () => {},
          onExit: (listener) => {
            exitListener = listener
          },
          kill: () => {},
        }
      },
    })

    await bridge.ensureStarted('/mock/bin')
    await new Promise((r) => setTimeout(r, 10))
    const t0 = Date.now()
    await bridge.stop()
    expect(Date.now() - t0).toBeLessThan(500)
    await bridge.dispose()
  })

  it('auto-probes initial permissions once across concurrent startup sync and remote status on macOS', async () => {
    const socketDir = await makeTempDir()
    const realBridge = new LocalRemoteDesktopPluginBridge({
      platform: 'darwin',
      socketDir,
    })
    // Preserve the real bridge initial emptyPluginState() (`version: null`, permissions false).
    expect(realBridge.state.version).toBeNull()
    expect(realBridge.state.permissions).toEqual({
      screenRecording: false,
      accessibility: false,
    })

    const grantedState: RemoteDesktopPluginState = {
      version: '1.0.0',
      hardwareEncoder: true,
      permissions: { screenRecording: true, accessibility: true },
      displays: structuredClone(TEST_DISPLAYS),
    }

    let starts = 0
    let probes = 0
    let releaseStart!: () => void
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    realBridge.ensureStarted = async () => {
      starts++
      await startGate
      return structuredClone(grantedState)
    }
    realBridge.probe = async () => {
      probes++
      return structuredClone(grantedState)
    }

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/bin',
      bridge: realBridge,
    })

    const remotePort = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: '99999999999999999999999999999999', deviceName: 'iPad Pro', via: 'direct' },
      remotePort.host,
    )

    const startPromise = service.start()
    const statusPromise = remotePort.rpc('remoteDesktop.status', {}) as Promise<{
      installed: boolean
      enabled: boolean
      permissionsReady: boolean
      displays: RemoteDesktopDisplay[]
    }>

    releaseStart()
    const [, firstStatus] = await Promise.all([startPromise, statusPromise])

    expect(starts).toBe(1)
    expect(probes).toBe(0)
    expect(firstStatus.installed).toBe(true)
    expect(firstStatus.enabled).toBe(true)
    expect(firstStatus.permissionsReady).toBe(true)
    expect(firstStatus.displays).toEqual(TEST_DISPLAYS)

    // Subsequent status reads reuse the probed cache without restarting the helper.
    const secondStatus = (await remotePort.rpc('remoteDesktop.status', {})) as {
      permissionsReady: boolean
    }
    expect(secondStatus.permissionsReady).toBe(true)
    expect(starts).toBe(1)

    await service.dispose()
    await realBridge.dispose()
  })

  it('stops kettu-remote-desktop right after startup permission probe while preserving cached status and restarts on demand', async () => {
    const fakeBridge = new MockPluginBridge()
    fakeBridge.state = {
      version: null,
      hardwareEncoder: false,
      permissions: { screenRecording: false, accessibility: false },
      displays: [],
    }
    const probedState: RemoteDesktopPluginState = {
      version: '1.0.0',
      hardwareEncoder: true,
      permissions: { screenRecording: true, accessibility: true },
      displays: structuredClone(TEST_DISPLAYS),
    }
    let ensureStartCalls = 0
    let stopCalls = 0
    const origStop = fakeBridge.stop.bind(fakeBridge)
    fakeBridge.ensureStarted = async () => {
      ensureStartCalls += 1
      fakeBridge.state = structuredClone(probedState)
      fakeBridge.runState = { state: 'running' }
      fakeBridge.events.emit('runState', fakeBridge.runState)
      return structuredClone(probedState)
    }
    fakeBridge.stop = async () => {
      stopCalls += 1
      return origStop()
    }

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/kettu-remote-desktop',
      bridge: fakeBridge,
    })

    await service.start()
    expect(ensureStartCalls).toBe(1)
    expect(stopCalls).toBe(1)
    expect(fakeBridge.runState.state).toBe('off')

    // Cached permissions & displays survive helper exit; status queries do not respawn it.
    const status = service.getStatus()
    expect(status.permissionsReady).toBe(true)
    expect(status.displays).toEqual(TEST_DISPLAYS)

    // Opening a real viewer restarts the helper on demand and keeps it running.
    const localPort = createMemoryPortPair()
    service.connectLocalPort(localPort.host)
    const opened = (await localPort.rpc('remoteDesktop.open', {
      mode: 'view',
      displayIndex: 0,
    })) as { viewerId: string }
    expect(opened.viewerId).toBeTruthy()
    expect(ensureStartCalls).toBe(2)
    expect(fakeBridge.runState.state).toBe('running')

    await service.dispose()
  })

  it('falls back to bridge.probe() on first remoteDesktop.status when ensureStarted returns unprobed state', async () => {
    const socketDir = await makeTempDir()
    const realBridge = new LocalRemoteDesktopPluginBridge({
      platform: 'darwin',
      socketDir,
    })

    let starts = 0
    let probes = 0
    realBridge.ensureStarted = async () => {
      starts++
      return realBridge.state
    }
    realBridge.probe = async () => {
      probes++
      return {
        version: '1.0.0',
        hardwareEncoder: true,
        permissions: { screenRecording: true, accessibility: true },
        displays: structuredClone(TEST_DISPLAYS),
      }
    }

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/bin',
      bridge: realBridge,
    })

    const remotePort = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', deviceName: 'MacBook', via: 'direct' },
      remotePort.host,
    )

    const status = (await remotePort.rpc('remoteDesktop.status', {})) as {
      installed: boolean
      enabled: boolean
      permissionsReady: boolean
    }
    expect(starts).toBe(1)
    expect(probes).toBe(1)
    expect(status).toMatchObject({ installed: true, enabled: true, permissionsReady: true })
    expect(
      remotePort.clientEvents.some(
        (e) => e.type === 'remoteDesktop.status' && e.status.permissionsReady === true,
      ),
    ).toBe(true)

    await service.dispose()
    await realBridge.dispose()
  })

  it('does not start the helper when remoteDesktop.enabled is false, and probes once when enabled via settings', async () => {
    const socketDir = await makeTempDir()
    const realBridge = new LocalRemoteDesktopPluginBridge({
      platform: 'darwin',
      socketDir,
    })

    let starts = 0
    realBridge.ensureStarted = async () => {
      starts++
      return {
        version: '1.0.0',
        hardwareEncoder: true,
        permissions: { screenRecording: true, accessibility: true },
        displays: structuredClone(TEST_DISPLAYS),
      }
    }

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: false }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/bin',
      bridge: realBridge,
    })

    const remotePort = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', deviceName: 'iPhone', via: 'relay' },
      remotePort.host,
    )

    await service.start()
    const disabledStatus = (await remotePort.rpc('remoteDesktop.status', {})) as {
      installed: boolean
      enabled: boolean
      permissionsReady: boolean
    }
    expect(starts).toBe(0)
    expect(disabledStatus).toMatchObject({
      installed: true,
      enabled: false,
      permissionsReady: false,
    })

    // Turning remoteDesktop.enabled on triggers an asynchronous probe and broadcasts ready status.
    settings.enabled = true
    service.onSettingsChanged(settings)
    const deadline = Date.now() + 10_000
    while (
      !remotePort.clientEvents.some(
        (e) =>
          e.type === 'remoteDesktop.status' &&
          e.status.enabled === true &&
          e.status.permissionsReady === true,
      ) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10))
    }

    expect(starts).toBe(1)
    expect(service.getStatus().permissionsReady).toBe(true)

    await service.dispose()
    await realBridge.dispose()
  })

  it('swallows startup errors during initial auto-probe so start and remoteDesktop.status never reject', async () => {
    const socketDir = await makeTempDir()
    const realBridge = new LocalRemoteDesktopPluginBridge({
      platform: 'darwin',
      socketDir,
    })
    realBridge.ensureStarted = async () => {
      throw new Error('binary damaged')
    }

    const warnings: string[] = []
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/broken-bin',
      bridge: realBridge,
      log: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    })

    await expect(service.start()).resolves.toBeUndefined()

    const remotePort = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: 'cccccccccccccccccccccccccccccccc', deviceName: 'Web', via: 'relay' },
      remotePort.host,
    )
    await expect(remotePort.rpc('remoteDesktop.status', {})).resolves.toMatchObject({
      installed: true,
      enabled: true,
      permissionsReady: false,
    })
    expect(warnings.length).toBeGreaterThanOrEqual(1)

    await service.dispose()
    await realBridge.dispose()
  })
})

const REAL_RD_BIN = process.env.KETTU_RD_BIN?.trim() || ''
const describeRealBinary = REAL_RD_BIN && existsSync(REAL_RD_BIN) ? describe : describe.skip

describeRealBinary('Remote Desktop cross-repo E2E against real kettu-remote-desktop binary', () => {
  it('completes v4 handshake, Stream Bus v1, H.264 Data Lane + JPEG RPC streaming, takeOver, input, and clean stop', async () => {
    const socketDir = await makeTempDir()
    const realBridge = new LocalRemoteDesktopPluginBridge({
      platform: process.platform,
      socketDir,
      spawnProcess: (executablePath, env) =>
        spawnManagedNativeProcess(executablePath, env, ['--synthetic-test-source']),
    })

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: process.platform,
      getSettings: () => settings,
      program: REAL_RD_BIN,
      bridge: realBridge,
    })

    const router = new DataLaneRouter()
    const offLane = service.registerDataLane(router)

    const p1 = createMemoryPortPair()
    const p2 = createMemoryPortPair()
    const device1 = '66666666666666666666666666666666'
    const device2 = '77777777777777777777777777777777'
    service.connectRemotePort(
      { deviceId: device1, deviceName: 'Desktop Viewer', via: 'direct' },
      p1.host,
    )
    service.connectRemotePort(
      { deviceId: device2, deviceName: 'Web Viewer', via: 'relay' },
      p2.host,
    )

    try {
      // 1. Handshake (protocolVersion 4) + rd.ready + rd.probe
      const readyState = await realBridge.ensureStarted(REAL_RD_BIN)
      expect(readyState.displays.length).toBeGreaterThanOrEqual(1)
      const probed = await realBridge.probe()
      expect(probed.displays.length).toBeGreaterThanOrEqual(1)

      // 2. Viewer 1 opens H.264 control session + attaches zero-base64 Data Lane rd/video
      const open1 = (await p1.rpc('remoteDesktop.open', {
        mode: 'control',
        codec: 'h264',
        quality: 'auto',
      })) as {
        viewerId: string
        mode: string
        codec: string
        displays: RemoteDesktopDisplay[]
      }
      expect(open1.mode).toBe('control')
      expect(open1.displays.length).toBeGreaterThanOrEqual(1)

      const h264Packets: RemoteDesktopVideoPacket[] = []
      const laneDecoder = new RemoteDesktopVideoStreamDecoder()
      const target: LaneTarget = {
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      }
      await router.dispatch({
        streamId: 10,
        device: {
          id: device1,
          publicKey: '',
          name: 'Desktop Viewer',
          kind: 'desktop',
          platform: process.platform,
          model: '',
          addedAt: 0,
          lastConnectedAt: Date.now(),
          account: null,
        },
        via: 'direct',
        target,
        initWindow: 1_048_576,
        meta: { viewerId: open1.viewerId },
        accept: () => ({
          id: 10,
          target,
          sendCredit: 1_048_576,
          receiveWindow: 1_048_576,
          localEnded: false,
          remoteEnded: false,
          closed: false,
          done: Promise.resolve(),
          write: async (data) => {
            const res = laneDecoder.push(data)
            expect(res.ok).toBe(true)
            if (res.ok) h264Packets.push(...res.packets)
          },
          end: async () => {},
          cancel: async () => {},
          onData: () => () => {},
          onEnd: () => () => {},
          onClose: () => () => {},
          consume: () => {},
          grantCredit: () => {},
        }),
        reject: (err) => {
          throw new Error(`Unexpected Data Lane reject: ${JSON.stringify(err)}`)
        },
      })

      const waitUntil = async (pred: () => boolean, timeoutMs = 10_000): Promise<void> => {
        const deadline = Date.now() + timeoutMs
        while (!pred() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25))
        }
      }

      await waitUntil(
        () =>
          h264Packets.some((pkt) => pkt.kind === 'config' && pkt.payload.byteLength >= 4) &&
          h264Packets.some((pkt) => pkt.kind === 'key' && pkt.payload.byteLength > 0),
      )

      const configPkt = h264Packets.find((pkt) => pkt.kind === 'config')
      const keyPkt = h264Packets.find((pkt) => pkt.kind === 'key')
      expect(configPkt).toBeDefined()
      expect(configPkt!.payload[0]).toBe(0x01) // ISO/IEC 14496-15 avcC configurationVersion = 1
      expect(keyPkt).toBeDefined()
      expect(decodeRemoteDesktopVideoFrame(encodeRemoteDesktopVideoFrame(keyPkt!))).not.toBeNull()

      // 3. Viewer 2 opens JPEG session (without takeOver -> forced into read-only 'view')
      const open2 = (await p2.rpc('remoteDesktop.open', {
        mode: 'control',
        codec: 'jpeg',
        quality: 'smooth',
      })) as {
        viewerId: string
        mode: string
        activeController: { viewerId: string } | null
      }
      expect(open2.mode).toBe('view')
      expect(open2.activeController?.viewerId).toBe(open1.viewerId)

      await waitUntil(() =>
        p2.clientEvents.some(
          (e) =>
            e.type === 'remoteDesktop.frame' && e.viewerId === open2.viewerId && e.kind === 'jpeg',
        ),
      )
      const jpegFrame = p2.clientEvents.find(
        (e): e is Extract<RemoteDesktopEvent, { type: 'remoteDesktop.frame' }> =>
          e.type === 'remoteDesktop.frame' && e.viewerId === open2.viewerId && e.kind === 'jpeg',
      )
      expect(jpegFrame).toBeDefined()
      const jpegBytes =
        jpegFrame!.data instanceof Uint8Array
          ? jpegFrame!.data
          : Buffer.from(jpegFrame!.data, 'base64')
      // JPEG Start-Of-Image marker 0xFF 0xD8
      expect(jpegBytes[0]).toBe(0xff)
      expect(jpegBytes[1]).toBe(0xd8)

      await p2.rpc('remoteDesktop.ack', {
        viewerId: open2.viewerId,
        seq: jpegFrame!.seq,
        decodeMs: 2,
      })

      // 4. Take over control from Viewer 1 -> Viewer 2 and send input
      const taken = (await p2.rpc('remoteDesktop.takeOver', { viewerId: open2.viewerId })) as {
        mode: string
        activeController: { viewerId: string }
      }
      expect(taken.mode).toBe('control')
      expect(taken.activeController.viewerId).toBe(open2.viewerId)

      await p2.rpc('remoteDesktop.input', {
        viewerId: open2.viewerId,
        event: { kind: 'mouseMove', x: 0.5, y: 0.5 },
      })

      // 5. Close both viewers and verify clean shutdown without hitting quit timeout
      await p1.rpc('remoteDesktop.close', { viewerId: open1.viewerId })
      await p2.rpc('remoteDesktop.close', { viewerId: open2.viewerId })
      const stopStart = Date.now()
      await realBridge.stop()
      expect(Date.now() - stopStart).toBeLessThan(900)
    } finally {
      offLane()
      await service.dispose()
      await realBridge.dispose()
    }
  }, 20_000)

  it('rejects rd/video and rd/control Data Lane requests arriving over any official relay (primary or regional)', async () => {
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/bin',
      bridge: new MockPluginBridge(),
    })

    const router = new DataLaneRouter()
    const offLane = service.registerDataLane(router)
    const device: PairedDevice = {
      id: '77777777777777777777777777777777',
      publicKey: '',
      name: 'Remote Laptop',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
      addedAt: 0,
      lastConnectedAt: Date.now(),
      account: null,
    }

    const officialCases = [
      { acceptVia: 'main-relay' as const, viaMainRelay: true, viaOfficialRelay: true },
      { acceptVia: 'official-relay' as const, viaMainRelay: false, viaOfficialRelay: true },
    ]

    for (const c of officialCases) {
      for (const channel of [
        REMOTE_DESKTOP_VIDEO_CHANNEL,
        REMOTE_DESKTOP_CONTROL_CHANNEL,
      ] as const) {
        let rejected: unknown = null
        await router.dispatch({
          streamId: 1,
          device,
          via: 'relay',
          acceptVia: c.acceptVia,
          viaMainRelay: c.viaMainRelay,
          viaOfficialRelay: c.viaOfficialRelay,
          target: { kind: 'plugin', pluginId: REMOTE_DESKTOP_ID, channel },
          initWindow: 262_144,
          accept: () => {
            throw new Error(`Expected ${channel} over ${c.acceptVia} to be rejected`)
          },
          reject: (err) => {
            rejected = err
          },
        })
        expect(rejected).toMatchObject({
          code: 'restricted',
          key: 'remoteDesktop.officialRelayRestricted',
        })
      }
    }

    offLane()
    await service.dispose()
  })

  it('streams binary rd/video + rd/control over P2P Data Lane with video.ack, localCursor, session.stats, ping/pong, and SCTP backpressure protection', async () => {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/mock/bin',
      bridge,
    })

    const router = new DataLaneRouter()
    const offLane = service.registerDataLane(router)
    const device: PairedDevice = {
      id: '88888888888888888888888888888888',
      publicKey: '',
      name: 'Web Viewer',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
      addedAt: 0,
      lastConnectedAt: Date.now(),
      account: null,
    }

    const createMockStream = (id: number, target: LaneTarget) => {
      const dataListeners = new Set<(chunk: Uint8Array) => void>()
      const endListeners = new Set<() => void>()
      const closeListeners = new Set<(err?: PortError) => void>()
      const written: Uint8Array[] = []
      let resolveDone!: () => void
      const done = new Promise<void>((r) => {
        resolveDone = r
      })
      const stream: MuxStream = {
        id,
        target,
        sendCredit: 262_144,
        receiveWindow: 262_144,
        localEnded: false,
        remoteEnded: false,
        closed: false,
        done,
        write: async (data: Uint8Array) => {
          written.push(new Uint8Array(data))
        },
        end: async () => {
          for (const l of [...endListeners]) l()
        },
        cancel: async () => {
          ;(stream as { closed: boolean }).closed = true
          resolveDone()
          for (const l of [...closeListeners]) l()
        },
        consume: () => {},
        grantCredit: () => {},
        onData: (l) => {
          dataListeners.add(l)
          return () => dataListeners.delete(l)
        },
        onEnd: (l) => {
          endListeners.add(l)
          return () => endListeners.delete(l)
        },
        onClose: (l) => {
          closeListeners.add(l)
          return () => closeListeners.delete(l)
        },
      }
      return {
        stream,
        written,
        pushInbound(bytes: Uint8Array) {
          for (const l of [...dataListeners]) l(bytes)
        },
      }
    }

    const ctrlTarget: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_ID,
      channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
    }
    const vidTarget: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_ID,
      channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
    }
    const ctrlMock = createMockStream(1, ctrlTarget)
    const vidMock = createMockStream(2, vidTarget)
    let sctpBuffered = 0

    await router.dispatch({
      streamId: 1,
      device,
      via: 'direct',
      acceptVia: 'p2p',
      viaMainRelay: false,
      viaOfficialRelay: false,
      bufferedBytes: () => sctpBuffered,
      target: ctrlTarget,
      meta: { viewerId: 'rd_p2p_1', mode: 'control', codec: 'h264', localCursor: true },
      initWindow: 262_144,
      accept: () => ctrlMock.stream,
      reject: (err) => {
        throw new Error(`Unexpected rd/control reject: ${err?.message ?? 'unknown'}`)
      },
    })

    await router.dispatch({
      streamId: 2,
      device,
      via: 'direct',
      acceptVia: 'p2p',
      viaMainRelay: false,
      viaOfficialRelay: false,
      bufferedBytes: () => sctpBuffered,
      target: vidTarget,
      meta: { viewerId: 'rd_p2p_1' },
      initWindow: 1_048_576,
      accept: () => vidMock.stream,
      reject: (err) => {
        throw new Error(`Unexpected rd/video reject: ${err?.message ?? 'unknown'}`)
      },
    })

    await new Promise((r) => setTimeout(r, 15))

    const handle = bridge.viewerHandles.get('rd_p2p_1')!
    expect(handle).toBeDefined()
    expect(handle.sentControls[0]).toMatchObject({ type: 'session.start', localCursor: true })

    // Verify viewer control -> plugin forwarding (video.ack, session.setLocalCursor, session.ping).
    ctrlMock.pushInbound(
      encodeRemoteDesktopControlMessage({
        type: 'video.ack',
        seq: 42,
        recvAtUs: 1_234_567,
        bytes: 18_432,
        decodeMs: 3.1,
      }),
    )
    ctrlMock.pushInbound(
      encodeRemoteDesktopControlMessage({ type: 'session.setLocalCursor', localCursor: false }),
    )
    ctrlMock.pushInbound(
      encodeRemoteDesktopControlMessage({ type: 'session.ping', id: 7, sentAtMs: 500 }),
    )
    await new Promise((r) => setTimeout(r, 15))

    expect(handle.sentControls).toContainEqual({
      type: 'video.ack',
      seq: 42,
      recvAtUs: 1_234_567,
      bytes: 18_432,
      decodeMs: 3.1,
    })
    expect(handle.sentControls).toContainEqual({
      type: 'session.setLocalCursor',
      localCursor: false,
    })

    // Emit plugin `session.stats` -> forwarded over binary `rd/control`.
    handle.emitControl({
      type: 'session.stats',
      fps: 59.8,
      bitrateBps: 4_200_000,
      estimatedBandwidthBps: 5_000_000,
      width: 1920,
      height: 1080,
      rttMs: 24.5,
      minRttMs: 18.0,
      queueDelayMs: 6.5,
      decodeMs: 3.1,
      inFlightFrames: 2,
      inFlightBytes: 32_768,
      droppedFrames: 1,
      keyframesLastMinute: 2,
      idrReasons: { initial: 1, reconfigure: 1, viewerRequest: 0, postEncodeDrop: 0 },
      timing: { captureToEncodeMs: 1.2, encodeMs: 3.4, encodeToSendMs: 0.4, sendMs: 0.8 },
      hardware: true,
      localCursor: true,
    })

    const ctrlDecoder = new RemoteDesktopControlDecoder()
    const receivedControls: RemoteDesktopHostToViewerControl[] = []
    for (const chunk of ctrlMock.written) {
      const dec = ctrlDecoder.push(chunk)
      expect(dec.ok).toBe(true)
      if (dec.ok) receivedControls.push(...(dec.messages as RemoteDesktopHostToViewerControl[]))
    }
    expect(
      receivedControls.some((m) => m.type === 'session.ready' && m.viewerId === 'rd_p2p_1'),
    ).toBe(true)
    expect(receivedControls.some((m) => m.type === 'session.pong' && m.id === 7)).toBe(true)
    expect(
      receivedControls.some(
        (m) =>
          m.type === 'session.stats' && m.estimatedBandwidthBps === 5_000_000 && m.fps === 59.8,
      ),
    ).toBe(true)

    // Raw binary video packets flow end-to-end without base64, and SCTP overflow drops whole delta cleanly.
    const emitRaw = (kind: 'config' | 'key' | 'delta', seq: number): void => {
      handle.emitVideo(
        encodeRemoteDesktopVideoFrame({
          kind,
          displayIndex: 0,
          cursorIncluded: false,
          hardwareEncoded: true,
          seq,
          timestampUs: seq * 16_667,
          width: 1920,
          height: 1080,
          payload: new Uint8Array([0xaa, seq]),
        }),
      )
    }

    emitRaw('config', 0)
    emitRaw('key', 1)
    emitRaw('delta', 2)

    // Simulate SCTP backpressure overflow: delta 3 is dropped cleanly and requests IDR once, then key 4 resumes.
    sctpBuffered = REMOTE_DESKTOP_SCTP_MAX_BUFFERED_BYTES + 1
    emitRaw('delta', 3)
    sctpBuffered = 0
    emitRaw('delta', 4) // skipped while awaiting IDR
    emitRaw('key', 5)

    const vidDecoder = new RemoteDesktopVideoStreamDecoder()
    const receivedPackets: RemoteDesktopVideoPacket[] = []
    for (const chunk of vidMock.written) {
      const dec = vidDecoder.push(chunk)
      expect(dec.ok).toBe(true)
      if (dec.ok) receivedPackets.push(...dec.packets)
    }
    expect(receivedPackets.map((p) => [p.kind, p.seq])).toEqual([
      ['config', 0],
      ['key', 1],
      ['delta', 2],
      ['key', 5],
    ])

    offLane()
    await service.dispose()
  })

  it('forwards transportHint in session.start on both legacy RPC and binary Data Lane paths', async () => {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge,
    })

    // 1. Legacy RPC paths: direct, p2p, relay, and local (-> direct).
    const rpcCases: Array<{
      kind: 'local' | 'remote'
      via: 'direct' | 'p2p' | 'relay' | 'local'
      expected: 'direct' | 'p2p' | 'relay'
    }> = [
      { kind: 'remote', via: 'direct', expected: 'direct' },
      { kind: 'remote', via: 'p2p', expected: 'p2p' },
      { kind: 'remote', via: 'relay', expected: 'relay' },
      { kind: 'local', via: 'local', expected: 'direct' },
    ]

    for (const [idx, tc] of rpcCases.entries()) {
      const pair = createMemoryPortPair()
      if (tc.kind === 'local') {
        service.connectLocalPort(pair.host)
      } else {
        service.connectRemotePort(
          {
            deviceId: `dev-rpc-${idx}`,
            deviceName: `Client ${tc.via}`,
            via: tc.via,
          },
          pair.host,
        )
      }
      const openRes = (await pair.rpc('remoteDesktop.open', {
        mode: 'view',
        quality: 'auto',
      })) as { viewerId: string }
      const handle = bridge.viewerHandles.get(openRes.viewerId)!
      expect(handle.sentControls[0]).toMatchObject({
        type: 'session.start',
        viewerId: openRes.viewerId,
        transportHint: tc.expected,
      })
      pair.client.close()
    }

    // 2. Binary Data Lane paths via DataLaneRouter: direct, p2p (acceptVia), and own-relay.
    const router = new DataLaneRouter()
    const offLane = service.registerDataLane(router)

    const laneCases: Array<{
      viewerId: string
      via: 'direct' | 'relay'
      acceptVia?: 'p2p'
      expected: 'direct' | 'p2p' | 'relay'
    }> = [
      { viewerId: 'rd_lane_direct', via: 'direct', expected: 'direct' },
      { viewerId: 'rd_lane_p2p', via: 'direct', acceptVia: 'p2p', expected: 'p2p' },
      { viewerId: 'rd_lane_relay', via: 'relay', expected: 'relay' },
    ]

    for (const [idx, tc] of laneCases.entries()) {
      const target: LaneTarget = {
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_ID,
        channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
      }
      const device: PairedDevice = {
        id: `lane-dev-${idx}`.padEnd(32, '0'),
        publicKey: `pk-${idx}`,
        name: `Lane ${tc.expected}`,
        kind: 'desktop',
        platform: 'darwin',
        model: '',
        addedAt: 0,
        lastConnectedAt: Date.now(),
        account: null,
      }
      const noopStream: MuxStream = {
        id: idx + 10,
        target,
        sendCredit: 262_144,
        receiveWindow: 262_144,
        localEnded: false,
        remoteEnded: false,
        closed: false,
        done: Promise.resolve(),
        write: async () => {},
        end: async () => {},
        cancel: async () => {},
        consume: () => {},
        grantCredit: () => {},
        onData: () => () => {},
        onEnd: () => () => {},
        onClose: () => () => {},
      }
      await router.dispatch({
        streamId: idx + 10,
        device,
        via: tc.via,
        ...(tc.acceptVia ? { acceptVia: tc.acceptVia } : {}),
        viaMainRelay: false,
        viaOfficialRelay: false,
        target,
        meta: { viewerId: tc.viewerId, mode: 'view', quality: 'auto' },
        initWindow: 262_144,
        accept: () => noopStream,
        reject: (err) => {
          throw new Error(`Unexpected lane reject (${tc.viewerId}): ${err?.message ?? 'unknown'}`)
        },
      })
    }

    await new Promise((r) => setTimeout(r, 15))
    for (const tc of laneCases) {
      const handle = bridge.viewerHandles.get(tc.viewerId)!
      expect(handle).toBeDefined()
      expect(handle.sentControls[0]).toMatchObject({
        type: 'session.start',
        viewerId: tc.viewerId,
        transportHint: tc.expected,
      })
    }

    // 3. Cross-process binary Data Lane port bridge (`connectDataLanePort`).
    const lanePortAcks: unknown[] = []
    let closeLanePort: (() => void) | null = null
    const bridgePort: PortChannel<import('./host-service').RemoteDesktopLanePortMessage> = {
      send: (msg) => {
        if (msg.type === 'lane.ack') lanePortAcks.push(msg)
      },
      onMessage: () => {},
      onClose: (cb) => {
        closeLanePort = cb
      },
      close: () => {
        closeLanePort?.()
      },
    }
    service.connectDataLanePort(
      { deviceId: 'bridge-dev-1', deviceName: 'Bridge P2P', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_port_p2p', mode: 'view', quality: 'auto' },
      bridgePort,
    )
    await new Promise((r) => setTimeout(r, 15))
    expect(lanePortAcks).toEqual([{ type: 'lane.ack', ok: true }])
    expect(bridge.viewerHandles.get('rd_port_p2p')!.sentControls[0]).toMatchObject({
      type: 'session.start',
      viewerId: 'rd_port_p2p',
      transportHint: 'p2p',
    })

    offLane()
    await service.dispose()
  })
})

describe('Remote Desktop full-screen Agent vision mode (caller.kind = agent, #5904)', () => {
  const AGENT_CALLER = {
    sourceHostName: 'Office Mac',
    sourceSessionId: 'sess-agent-1',
    agentId: 'claude-code',
    agentName: 'Claude Code',
    sessionTitle: 'Fix Xcode',
  }

  function createAgentHarness(opts?: {
    enabled?: boolean
    computerUseEnabled?: boolean
    allowRemote?: boolean
    autoLockOnDisconnect?: boolean
    permissions?: { screenRecording: boolean; accessibility: boolean }
    idleMs?: number
    computerHold?: ComputerHold | null
  }) {
    const bridge = new MockPluginBridge()
    if (opts?.permissions) {
      bridge.state.permissions = { ...opts.permissions }
    }
    const settings: RemoteDesktopSettings = {
      ...DEFAULT_REMOTE_DESKTOP_SETTINGS,
      enabled: opts?.enabled ?? true,
      autoLockOnDisconnect: opts?.autoLockOnDisconnect ?? true,
    }
    let computerUseEnabled = opts?.computerUseEnabled ?? true
    let allowRemote = opts?.allowRemote ?? true
    let computerHold: ComputerHold | null = opts?.computerHold ?? null
    const indicators: (RemoteDesktopIndicatorState | null)[] = []
    const lockScreen = vi.fn()
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      getComputerUseEnabled: () => computerUseEnabled,
      getAllowRemoteAgentAutomation: () => allowRemote,
      getHostName: () => 'Studio Mac',
      program: '/fake/rd-bin',
      getComputerHold: () => computerHold,
      bridge,
      onIndicatorChange: (state) => indicators.push(state),
      lockScreen,
      agentFrameTimeoutMs: 2_000,
      agentIdleReleaseMs: opts?.idleMs ?? 60_000,
    })

    const emitJpegOnKeyframe = (handle: MockViewerHandle, seq = 1) => {
      const origSend = handle.sendControl
      handle.sendControl = async (msg) => {
        await origSend(msg)
        if (msg.type === 'video.requestKeyframe') {
          const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])
          const packet = encodeRemoteDesktopVideoFrame({
            kind: 'jpeg',
            displayIndex: 0,
            cursorIncluded: true,
            hardwareEncoded: false,
            seq,
            timestampUs: seq * 16_000,
            width: 1280,
            height: 800,
            payload: jpeg,
          })
          queueMicrotask(() => handle.emitVideo(packet))
        }
      }
    }

    return {
      bridge,
      service,
      settings,
      indicators,
      lockScreen,
      setAllowRemote: (v: boolean) => {
        allowRemote = v
      },
      setComputerUseEnabled: (v: boolean) => {
        computerUseEnabled = v
      },
      setComputerHold: (h: ComputerHold | null) => {
        computerHold = h
      },
      emitJpegOnKeyframe,
    }
  }

  it('enforces local-only allowRemoteAgentAutomation switch, Bot refusal, permissions, and Remote Desktop enabled gate', async () => {
    const offSwitch = createAgentHarness({ allowRemote: false })
    const resOff = await offSwitch.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(resOff.isError).toBe(true)
    expect(resOff.structuredContent?.code).toBe('unavailable')
    expect(String(resOff.structuredContent?.message ?? '')).toMatch(/Remote Agent automation/i)

    const botRes = await createAgentHarness({ allowRemote: true }).service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
      'bot',
    )
    expect(botRes.isError).toBe(true)
    expect(botRes.structuredContent?.code).toBe('unavailable')

    const disabledRd = createAgentHarness({ enabled: false, allowRemote: true })
    const resDisabled = await disabledRd.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(resDisabled.isError).toBe(true)
    expect(resDisabled.structuredContent?.code).toBe('unavailable')

    const noPerm = createAgentHarness({
      allowRemote: true,
      permissions: { screenRecording: false, accessibility: true },
    })
    const resPerm = await noPerm.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(resPerm.isError).toBe(true)
    expect(String(resPerm.structuredContent?.message ?? '')).toMatch(/Screen Recording/i)

    await offSwitch.service.dispose()
    await disabledRd.service.dispose()
    await noPerm.service.dispose()
  })

  it('captures on-demand JPEG snapshots with immediate pause, injects actions, blocks dangerous shortcuts, and exposes indicator metadata', async () => {
    const h = createAgentHarness({ allowRemote: true, autoLockOnDisconnect: true })
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      h.emitJpegOnKeyframe(handle, 7)
      return handle
    }

    const snap = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(snap.isError).toBeUndefined()
    expect(snap.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' })]),
    )
    expect(snap.structuredContent).toMatchObject({
      display_index: 0,
      width: 1280,
      height: 800,
      coord_space: 'normalized_0_to_1',
    })
    expect(snap.hold).toMatchObject({
      surface: 'screen',
      control: 'agent',
      action: 'read',
    })

    // On-demand capture unpauses -> requests keyframe -> acks -> immediately pauses to 0% idle capture.
    const viewerHandle = [...h.bridge.viewerHandles.values()][0]!
    expect(viewerHandle.sentControls.map((c) => c.type)).toContain('video.requestKeyframe')
    expect(viewerHandle.sentControls.map((c) => c.type)).toContain('video.ack')
    const pauseEvents = viewerHandle.sentControls.filter(
      (c): c is Extract<RemoteDesktopHostToPluginControl, { type: 'video.pause' }> =>
        c.type === 'video.pause',
    )
    expect(pauseEvents.at(-1)?.paused).toBe(true)

    // Top indicator & status name both Agent and source host.
    expect(h.service.getIndicatorState()).toMatchObject({
      mode: 'control',
      agentName: 'Claude Code',
      sourceHostName: 'Office Mac',
    })
    expect(h.service.getStatus().agentOperator).toMatchObject({
      agentName: 'Claude Code',
      sourceHostName: 'Office Mac',
    })

    // Outgoing targetHostName hold on getComputerHold does NOT count as a local target-host operator.
    h.setComputerHold({
      sessionId: 'outgoing-1',
      agentId: 'codex',
      agentName: 'Codex',
      app: 'Studio Display',
      appPath: null,
      control: 'agent',
      act: null,
      window: null,
      targetHostName: 'Another Mac',
    })
    expect(h.service.getStatus().agentOperator?.agentName).toBe('Claude Code')

    // Click action injects normalized mouseButton event and updates hold.act.
    const act = await h.service.handleAgentCall('dev-office', AGENT_CALLER, 'computer_screen_act', {
      action: 'click',
      x: 0.4,
      y: 0.6,
    })
    expect(act.isError).toBeUndefined()
    expect(act.hold?.act).toMatchObject({ kind: 'click', x: 0.4, y: 0.6 })
    expect(viewerHandle.sentControls).toContainEqual({
      type: 'input',
      event: { kind: 'mouseButton', button: 'left', action: 'click', x: 0.4, y: 0.6 },
    })

    // Dangerous shortcut is blocked cleanly before reaching plugin input.
    const refused = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      { action: 'key', key: 'q', modifiers: ['cmd'] },
    )
    expect(refused.isError).toBe(true)
    expect(refused.structuredContent?.code).toBe('blocked')

    // Live switch revocation closes cross-host Agent viewer immediately and NEVER locks the screen.
    h.setAllowRemote(false)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      allowRemoteAgentAutomation: false,
    })
    await Promise.resolve()
    expect(h.service.getIndicatorState()).toBeNull()
    expect(h.lockScreen).not.toHaveBeenCalled()

    await h.service.dispose()
  })

  it('shares the single-controller mutex with human Remote Desktop viewers and supports ask_user + hand-back (#5904)', async () => {
    const h = createAgentHarness({ allowRemote: true, autoLockOnDisconnect: true })
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      h.emitJpegOnKeyframe(handle, 1)
      return handle
    }

    // 1. Human controller opens first -> Agent call is blocked with busy.
    const humanPort = createMemoryPortPair()
    h.service.connectRemotePort(
      { deviceId: 'dev-human', deviceName: 'iPad Pro', via: 'direct', role: 'owner' },
      humanPort.host,
    )
    const humanOpen = (await humanPort.rpc('remoteDesktop.open', {
      mode: 'control',
      codec: 'jpeg',
      quality: 'auto',
    })) as { viewerId: string; mode: string }
    expect(humanOpen.mode).toBe('control')

    const blockedByHuman = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(blockedByHuman.isError).toBe(true)
    expect(blockedByHuman.structuredContent?.code).toBe('busy')
    expect(String(blockedByHuman.structuredContent?.message ?? '')).toContain('iPad Pro')

    // Human drops to read-only view -> Agent can now acquire control.
    await humanPort.rpc('remoteDesktop.setMode', { viewerId: humanOpen.viewerId, mode: 'view' })
    const snapOk = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(snapOk.isError).toBeUndefined()

    // 2. Human clicks Take over -> atomically demotes Agent to paused (`you`), holding next Agent call until hand-back.
    const taken = (await humanPort.rpc('remoteDesktop.takeOver', {
      viewerId: humanOpen.viewerId,
    })) as { mode: string }
    expect(taken.mode).toBe('control')

    let actResolved = false
    const pendingAct = h.service
      .handleAgentCall('dev-office', AGENT_CALLER, 'computer_screen_act', {
        action: 'move',
        x: 0.5,
        y: 0.5,
      })
      .then((res) => {
        actResolved = true
        return res
      })
    await Promise.resolve()
    await Promise.resolve()
    expect(actResolved).toBe(false)

    // Human drops back to view & hands back -> pending Agent action resumes and succeeds.
    await humanPort.rpc('remoteDesktop.setMode', { viewerId: humanOpen.viewerId, mode: 'view' })
    h.service.handleAgentControl('dev-office', AGENT_CALLER.sourceSessionId, 'hand-back')
    const resumedAct = await pendingAct
    expect(resumedAct.isError).toBeUndefined()

    // 3. Agent calls action='ask_user' -> releases mutex so human can control, then resolves on hand-back ('done').
    const askPromise = h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      {
        action: 'ask_user',
        step: 'sign_in',
        reason: 'Please enter your macOS password.',
        target: 'System Settings',
      },
    )
    await vi.waitFor(() => expect(h.service.getStatus().activeController).toBeNull())
    h.service.handleAgentControl('dev-office', AGENT_CALLER.sourceSessionId, 'hand-back')
    const askRes = await askPromise
    expect(askRes.isError).toBeUndefined()
    expect(askRes.structuredContent).toMatchObject({ ok: true, outcome: 'done' })

    // Releasing Agent never triggers autoLockOnDisconnect.
    h.service.handleAgentControl('dev-office', AGENT_CALLER.sourceSessionId, 'release')
    await humanPort.rpc('remoteDesktop.close', { viewerId: humanOpen.viewerId })
    await h.service.dispose()
  })

  it('forwards input.releaseAll to >= 1.1.1 plugins on Data Lane & RPC, blocks read-only viewers, and degrades safely on <= 1.1.0 plugins', async () => {
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const device: PairedDevice = {
      id: 'device-release-ctrl',
      publicKey: 'pub-release-ctrl',
      name: 'MacBook Pro',
      kind: 'desktop',
      platform: 'darwin',
      model: 'MacBookPro',
      addedAt: 0,
      lastConnectedAt: 0,
      account: null,
    }
    const readOnlyDevice: PairedDevice = {
      ...device,
      id: 'device-release-view',
      publicKey: 'pub-release-view',
      name: 'iPad Viewer',
    }

    const createMockStream = (id: number, target: LaneTarget) => {
      const dataListeners = new Set<(chunk: Uint8Array) => void>()
      const closeListeners = new Set<() => void>()
      const stream: MuxStream = {
        id,
        target,
        sendCredit: 262_144,
        receiveWindow: 262_144,
        localEnded: false,
        remoteEnded: false,
        closed: false,
        done: Promise.resolve(),
        write: async () => {},
        end: async () => {},
        cancel: async () => {
          ;(stream as { closed: boolean }).closed = true
          for (const l of [...closeListeners]) l()
        },
        consume: () => {},
        grantCredit: () => {},
        onData: (l) => {
          dataListeners.add(l)
          return () => dataListeners.delete(l)
        },
        onEnd: () => () => {},
        onClose: (l) => {
          closeListeners.add(l)
          return () => closeListeners.delete(l)
        },
      }
      return {
        stream,
        pushInbound(bytes: Uint8Array) {
          for (const l of [...dataListeners]) l(bytes)
        },
      }
    }

    // 1. Plugin >= 1.1.1: Data Lane `input.releaseAll` and RPC `remoteDesktop.releaseAll` forward
    // `{ type: 'input.releaseAll' }` for active controllers and drop calls from read-only viewers.
    const modernBridge = new MockPluginBridge()
    modernBridge.state.version = '1.1.1'
    const modernService = new RemoteDesktopHostService({
      supported: true,
      platform: 'win32',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge: modernBridge,
    })
    const router = new DataLaneRouter()
    const unregister = modernService.registerDataLane(router)
    const ctrlTarget: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_ID,
      channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
    }

    const ctrlStream = createMockStream(1, ctrlTarget)
    await router.dispatch({
      streamId: 1,
      device,
      via: 'direct',
      acceptVia: 'direct',
      viaMainRelay: false,
      viaOfficialRelay: false,
      target: ctrlTarget,
      meta: { viewerId: 'rd_ctrl_modern', mode: 'control', codec: 'h264' },
      initWindow: 262_144,
      accept: () => ctrlStream.stream,
      reject: (err) => {
        throw new Error(`Unexpected reject: ${err?.message ?? 'unknown'}`)
      },
    })

    const viewStream = createMockStream(2, ctrlTarget)
    await router.dispatch({
      streamId: 2,
      device: readOnlyDevice,
      via: 'direct',
      acceptVia: 'direct',
      viaMainRelay: false,
      viaOfficialRelay: false,
      target: ctrlTarget,
      meta: { viewerId: 'rd_view_modern', mode: 'view', codec: 'h264' },
      initWindow: 262_144,
      accept: () => viewStream.stream,
      reject: (err) => {
        throw new Error(`Unexpected reject: ${err?.message ?? 'unknown'}`)
      },
    })
    await new Promise((r) => setTimeout(r, 15))

    const ctrlHandle = modernBridge.viewerHandles.get('rd_ctrl_modern')!
    const viewHandle = modernBridge.viewerHandles.get('rd_view_modern')!

    // Read-only viewer cannot trigger input.releaseAll.
    viewStream.pushInbound(encodeRemoteDesktopControlMessage({ type: 'input.releaseAll' }))
    // Active controller forwards input.releaseAll to the >= 1.1.1 plugin.
    ctrlStream.pushInbound(encodeRemoteDesktopControlMessage({ type: 'input.releaseAll' }))
    await new Promise((r) => setTimeout(r, 15))

    expect(viewHandle.sentControls.some((c) => c.type === 'input.releaseAll')).toBe(false)
    expect(ctrlHandle.sentControls).toContainEqual({ type: 'input.releaseAll' })

    // Local RPC `remoteDesktop.releaseAll` also forwards on >= 1.1.1 and enforces ownership.
    const localPort = createMemoryPortPair()
    modernService.connectLocalPort(localPort.host)
    const opened = (await localPort.rpc('remoteDesktop.open', {
      mode: 'control',
      takeOver: true,
    })) as { viewerId: string }
    const localHandle = modernBridge.viewerHandles.get(opened.viewerId)!
    await localPort.rpc('remoteDesktop.releaseAll', { viewerId: opened.viewerId })
    expect(localHandle.sentControls).toContainEqual({ type: 'input.releaseAll' })

    unregister()
    await modernService.dispose()

    // 2. Legacy plugin (1.1.0): NEVER sends unknown `input.releaseAll` over `rd/control`
    // (which would cancel the stream on <= 1.1.0), and instead synthesizes key-ups for any
    // host-tracked pressed keys on releaseAll and mode switch / disconnect.
    const legacyBridge = new MockPluginBridge()
    legacyBridge.state.version = '1.1.0'
    const legacyService = new RemoteDesktopHostService({
      supported: true,
      platform: 'win32',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge: legacyBridge,
    })
    const legacyRouter = new DataLaneRouter()
    const unregisterLegacy = legacyService.registerDataLane(legacyRouter)

    const legacyCtrl = createMockStream(10, ctrlTarget)
    await legacyRouter.dispatch({
      streamId: 10,
      device,
      via: 'direct',
      acceptVia: 'direct',
      viaMainRelay: false,
      viaOfficialRelay: false,
      target: ctrlTarget,
      meta: { viewerId: 'rd_ctrl_legacy', mode: 'control', codec: 'h264' },
      initWindow: 262_144,
      accept: () => legacyCtrl.stream,
      reject: (err) => {
        throw new Error(`Unexpected reject: ${err?.message ?? 'unknown'}`)
      },
    })
    await new Promise((r) => setTimeout(r, 15))

    const legacyHandle = legacyBridge.viewerHandles.get('rd_ctrl_legacy')!
    legacyCtrl.pushInbound(
      encodeRemoteDesktopControlMessage({
        type: 'input',
        event: { kind: 'key', code: 'ShiftLeft', action: 'down', modifiers: ['shift'] },
      }),
    )
    legacyCtrl.pushInbound(
      encodeRemoteDesktopControlMessage({
        type: 'input',
        event: { kind: 'key', code: 'KeyA', action: 'down', modifiers: ['shift'] },
      }),
    )
    legacyCtrl.pushInbound(encodeRemoteDesktopControlMessage({ type: 'input.releaseAll' }))
    await new Promise((r) => setTimeout(r, 15))

    expect(legacyHandle.sentControls.some((c) => c.type === 'input.releaseAll')).toBe(false)
    const releaseUps = legacyHandle.sentControls.filter(
      (c) => c.type === 'input' && c.event.kind === 'key' && c.event.action === 'up',
    )
    expect(releaseUps).toEqual([
      { type: 'input', event: { kind: 'key', code: 'KeyA', action: 'up', modifiers: [] } },
      { type: 'input', event: { kind: 'key', code: 'ShiftLeft', action: 'up', modifiers: [] } },
    ])

    // Abrupt mode switch to 'view' on a legacy plugin also flushes remaining pressed keys first.
    legacyCtrl.pushInbound(
      encodeRemoteDesktopControlMessage({
        type: 'input',
        event: { kind: 'key', code: 'ControlLeft', action: 'down', modifiers: ['ctrl'] },
      }),
    )
    legacyCtrl.pushInbound(
      encodeRemoteDesktopControlMessage({ type: 'session.setMode', mode: 'view' }),
    )
    await new Promise((r) => setTimeout(r, 15))

    const ctrlUpIdx = legacyHandle.sentControls.findIndex(
      (c) =>
        c.type === 'input' &&
        c.event.kind === 'key' &&
        c.event.code === 'ControlLeft' &&
        c.event.action === 'up',
    )
    const viewModeIdx = legacyHandle.sentControls.findIndex(
      (c) => c.type === 'session.setMode' && c.mode === 'view',
    )
    expect(ctrlUpIdx).toBeGreaterThan(-1)
    expect(viewModeIdx).toBeGreaterThan(ctrlUpIdx)
    expect(legacyHandle.sentControls.some((c) => c.type === 'input.releaseAll')).toBe(false)

    unregisterLegacy()
    await legacyService.dispose()
  })

  it('auto-releases idle Agent vision sessions without locking the screen (#5904)', async () => {
    vi.useFakeTimers()
    try {
      const h = createAgentHarness({ allowRemote: true, autoLockOnDisconnect: true, idleMs: 5_000 })
      const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
      h.bridge.openViewerStreams = async (params) => {
        const handle = (await origOpen(params)) as MockViewerHandle
        h.emitJpegOnKeyframe(handle, 1)
        return handle
      }

      const snap = await h.service.handleAgentCall(
        'dev-office',
        AGENT_CALLER,
        'computer_screen_snapshot',
        {},
      )
      expect(snap.isError).toBeUndefined()
      expect(h.service.getIndicatorState()).not.toBeNull()

      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.service.getIndicatorState()).toBeNull()
      expect(h.lockScreen).not.toHaveBeenCalled()
      await h.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses local and remote Agent screen vision calls and terminates active local agent sessions when computerUse.enabled is false (#6145)', async () => {
    const h = createAgentHarness({ computerUseEnabled: false, allowRemote: true })
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      h.emitJpegOnKeyframe(handle, 1)
      return handle
    }

    const refusedLocal = await h.service.handleAgentCall(
      'local',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(refusedLocal.isError).toBe(true)
    expect(refusedLocal.structuredContent?.code).toBe('unavailable')

    const refusedRemote = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(refusedRemote.isError).toBe(true)
    expect(refusedRemote.structuredContent?.code).toBe('unavailable')
    expect(h.bridge.viewerHandles.size).toBe(0)

    // Enable, establish a local agent session, then flip computerUse.enabled off -> session terminates.
    h.setComputerUseEnabled(true)
    const ok = await h.service.handleAgentCall(
      'local',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(ok.isError).toBeUndefined()
    expect(h.service.getIndicatorState()).not.toBeNull()

    h.setComputerUseEnabled(false)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: false,
      allowRemoteAgentAutomation: true,
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(h.service.getIndicatorState()).toBeNull()
    await h.service.dispose()
  })

  it('allows the same Agent session to resume snapshot and act after toggling computerUse, allowRemoteAgentAutomation, or remoteDesktop off and back on (#8414)', async () => {
    const h = createAgentHarness({ computerUseEnabled: true, allowRemote: true })
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    let frameSeq = 1
    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      h.emitJpegOnKeyframe(handle, frameSeq++)
      return handle
    }

    // 1. Toggle computerUse.enabled off and back on for a local session.
    const localSnap1 = await h.service.handleAgentCall(
      'local',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(localSnap1.isError).toBeUndefined()
    expect(h.service.getStatus().viewerCount).toBe(1)

    h.setComputerUseEnabled(false)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: false,
      allowRemoteAgentAutomation: true,
    })
    await vi.waitFor(() => expect(h.service.getStatus().viewerCount).toBe(0))
    expect(h.service.getIndicatorState()).toBeNull()

    const localWhileOff = await h.service.handleAgentCall(
      'local',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(localWhileOff.isError).toBe(true)
    expect(localWhileOff.structuredContent?.code).toBe('unavailable')

    h.setComputerUseEnabled(true)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: true,
    })

    // Same session resumes without needing an explicit release.
    const localSnap2 = await h.service.handleAgentCall(
      'local',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(localSnap2.isError).toBeUndefined()
    const localAct2 = await h.service.handleAgentCall(
      'local',
      AGENT_CALLER,
      'computer_screen_act',
      {
        action: 'click',
        x: 0.3,
        y: 0.4,
      },
    )
    expect(localAct2.isError).toBeUndefined()
    h.service.handleAgentControl('local', AGENT_CALLER.sourceSessionId, 'release')
    await vi.waitFor(() => expect(h.service.getStatus().viewerCount).toBe(0))

    // 2. Toggle allowRemoteAgentAutomation off and back on for a cross-host session.
    const remoteSnap1 = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(remoteSnap1.isError).toBeUndefined()
    expect(h.service.getStatus().viewerCount).toBe(1)

    h.setAllowRemote(false)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: false,
    })
    await vi.waitFor(() => expect(h.service.getStatus().viewerCount).toBe(0))

    const remoteWhileOff = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      { action: 'click', x: 0.5, y: 0.5 },
    )
    expect(remoteWhileOff.isError).toBe(true)
    expect(remoteWhileOff.structuredContent?.code).toBe('unavailable')

    h.setAllowRemote(true)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: true,
    })

    const remoteSnap2 = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(remoteSnap2.isError).toBeUndefined()
    const remoteAct2 = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      { action: 'click', x: 0.6, y: 0.7 },
    )
    expect(remoteAct2.isError).toBeUndefined()

    // 3. Toggle remoteDesktop.enabled off (disconnectAll('disabled')) and back on.
    h.settings.enabled = false
    h.service.onSettingsChanged(h.settings)
    await vi.waitFor(() => expect(h.service.getStatus().viewerCount).toBe(0))

    const rdWhileOff = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(rdWhileOff.isError).toBe(true)
    expect(rdWhileOff.structuredContent?.code).toBe('unavailable')

    h.settings.enabled = true
    h.service.onSettingsChanged(h.settings)

    const remoteSnap3 = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(remoteSnap3.isError).toBeUndefined()
    const remoteAct3 = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      { action: 'move', x: 0.2, y: 0.8 },
    )
    expect(remoteAct3.isError).toBeUndefined()

    await h.service.dispose()
  })

  it('aborts in-flight open, frame capture, take-over wait, and ask_user cleanly on setting disable and allows resume after re-enable (#8414)', async () => {
    // 1. In-flight openViewerStreams aborted by disabling Computer Use.
    const h1 = createAgentHarness({ computerUseEnabled: true, allowRemote: true })
    const origOpen1 = h1.bridge.openViewerStreams.bind(h1.bridge)
    let releaseOpenGate!: () => void
    const openGate = new Promise<void>((resolve) => {
      releaseOpenGate = resolve
    })
    let openCount = 0
    let firstViewerId: string | null = null
    h1.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen1(params)) as MockViewerHandle
      h1.emitJpegOnKeyframe(handle, ++openCount)
      if (openCount === 1) {
        firstViewerId = params.viewerId
        await openGate
      }
      return handle
    }

    const inFlightOpenCall = h1.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    await vi.waitFor(() => expect(firstViewerId).not.toBeNull())

    h1.setComputerUseEnabled(false)
    h1.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: false,
      allowRemoteAgentAutomation: true,
    })
    releaseOpenGate()

    const abortedOpen = await inFlightOpenCall
    expect(abortedOpen.isError).toBe(true)
    expect(abortedOpen.structuredContent?.code).toBe('unavailable')
    expect(h1.bridge.viewerHandles.get(firstViewerId!)!.closeCalls).toBe(1)
    expect(h1.service.getStatus().viewerCount).toBe(0)

    // Re-enable -> same session opens and succeeds without release.
    h1.setComputerUseEnabled(true)
    h1.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: true,
    })
    const resumedAfterOpen = await h1.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(resumedAfterOpen.isError).toBeUndefined()
    await h1.service.dispose()

    // 2. Call waiting in ask_user or Take over aborted by disabling allowRemoteAgentAutomation,
    //    and in-flight frame capture aborted by disabling remoteDesktop.enabled.
    const h2 = createAgentHarness({ computerUseEnabled: true, allowRemote: true })
    const origOpen2 = h2.bridge.openViewerStreams.bind(h2.bridge)
    let stallNextKeyframe = false
    let seq2 = 1
    h2.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen2(params)) as MockViewerHandle
      const origSend = handle.sendControl
      handle.sendControl = async (msg) => {
        await origSend(msg)
        if (msg.type === 'video.requestKeyframe' && !stallNextKeyframe) {
          const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])
          const packet = encodeRemoteDesktopVideoFrame({
            kind: 'jpeg',
            displayIndex: 0,
            cursorIncluded: true,
            hardwareEncoded: false,
            seq: seq2++,
            timestampUs: seq2 * 16_000,
            width: 1280,
            height: 800,
            payload: jpeg,
          })
          queueMicrotask(() => handle.emitVideo(packet))
        }
      }
      return handle
    }

    // Establish active session, enter ask_user wait, then toggle allowRemoteAgentAutomation off.
    const initial = await h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(initial.isError).toBeUndefined()

    const pendingAsk = h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      {
        action: 'ask_user',
        step: 'sign_in',
        reason: 'Sign in on the remote host.',
      },
    )
    await vi.waitFor(() => expect(h2.service.getStatus().activeController).toBeNull())

    h2.setAllowRemote(false)
    h2.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: false,
    })
    const abortedAsk = await pendingAsk
    expect(abortedAsk.isError).toBe(true)
    expect(abortedAsk.structuredContent?.code).toBe('unavailable')
    await vi.waitFor(() => expect(h2.service.getStatus().viewerCount).toBe(0))

    // Re-enable -> same session resumes cleanly.
    h2.setAllowRemote(true)
    h2.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: true,
    })
    const resumedAfterAsk = await h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(resumedAfterAsk.isError).toBeUndefined()

    // Enter Take over wait, then toggle Computer Use off -> aborted as unavailable and resumes.
    h2.service.handleAgentControl('dev-office', AGENT_CALLER.sourceSessionId, 'take-over')
    const pendingHeld = h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      { action: 'click', x: 0.5, y: 0.5 },
    )
    await Promise.resolve()
    await Promise.resolve()

    h2.setComputerUseEnabled(false)
    h2.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: false,
      allowRemoteAgentAutomation: true,
    })
    const abortedHeld = await pendingHeld
    expect(abortedHeld.isError).toBe(true)
    expect(abortedHeld.structuredContent?.code).toBe('unavailable')
    await vi.waitFor(() => expect(h2.service.getStatus().viewerCount).toBe(0))

    h2.setComputerUseEnabled(true)
    h2.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: true,
    })

    // In-flight JPEG capture aborted by disabling remoteDesktop.enabled -> unavailable and resumes.
    const reopened = await h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(reopened.isError).toBeUndefined()

    stallNextKeyframe = true
    const pendingFrame = h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    await Promise.resolve()
    await Promise.resolve()

    h2.settings.enabled = false
    h2.service.onSettingsChanged(h2.settings)
    const abortedFrame = await pendingFrame
    expect(abortedFrame.isError).toBe(true)
    expect(abortedFrame.structuredContent?.code).toBe('unavailable')

    stallNextKeyframe = false
    h2.settings.enabled = true
    h2.service.onSettingsChanged(h2.settings)
    const resumedAfterFrame = await h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(resumedAfterFrame.isError).toBeUndefined()
    await h2.service.dispose()
  })

  it('preserves explicit user stop in stoppedAgentKeys across setting toggles until release (#8414)', async () => {
    const h = createAgentHarness({ computerUseEnabled: true, allowRemote: true })
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    let seq = 1
    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      h.emitJpegOnKeyframe(handle, seq++)
      return handle
    }

    const otherCaller = {
      ...AGENT_CALLER,
      sourceSessionId: 'sess-other-active',
    }

    // 1. Explicit per-turn user stop on AGENT_CALLER.
    const snapA = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(snapA.isError).toBeUndefined()

    h.service.handleAgentControl('dev-office', AGENT_CALLER.sourceSessionId, 'stop')
    await vi.waitFor(() => expect(h.service.getStatus().viewerCount).toBe(0))

    // Another session B starts and is active when settings toggle off and back on.
    const snapB = await h.service.handleAgentCall(
      'dev-office',
      otherCaller,
      'computer_screen_snapshot',
      {},
    )
    expect(snapB.isError).toBeUndefined()

    // Toggle Computer Use, allowRemoteAgentAutomation, and Remote Desktop off then back on.
    h.setComputerUseEnabled(false)
    h.setAllowRemote(false)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: false,
      allowRemoteAgentAutomation: false,
    })
    h.settings.enabled = false
    h.service.onSettingsChanged(h.settings)
    await vi.waitFor(() => expect(h.service.getStatus().viewerCount).toBe(0))

    h.settings.enabled = true
    h.service.onSettingsChanged(h.settings)
    h.setComputerUseEnabled(true)
    h.setAllowRemote(true)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: true,
    })

    // Explicitly stopped session A MUST still return stopped until release.
    const stoppedSnap = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(stoppedSnap.isError).toBe(true)
    expect(stoppedSnap.structuredContent?.code).toBe('stopped')

    const stoppedAct = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_act',
      { action: 'click', x: 0.5, y: 0.5 },
    )
    expect(stoppedAct.isError).toBe(true)
    expect(stoppedAct.structuredContent?.code).toBe('stopped')

    // Meanwhile session B (only interrupted by setting toggle) resumes immediately.
    const resumedB = await h.service.handleAgentCall(
      'dev-office',
      otherCaller,
      'computer_screen_snapshot',
      {},
    )
    expect(resumedB.isError).toBeUndefined()

    // Explicit host_disconnected (e.g. indicator Disconnect button) also keeps returning stopped until release.
    await h.service.disconnectAll('host_disconnected')
    h.setComputerUseEnabled(false)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: false,
      allowRemoteAgentAutomation: true,
    })
    h.setComputerUseEnabled(true)
    h.service.onComputerUseSettingsChanged({
      ...DEFAULT_SETTINGS.computerUse,
      enabled: true,
      allowRemoteAgentAutomation: true,
    })
    const hostDisconnectedB = await h.service.handleAgentCall(
      'dev-office',
      otherCaller,
      'computer_screen_snapshot',
      {},
    )
    expect(hostDisconnectedB.isError).toBe(true)
    expect(hostDisconnectedB.structuredContent?.code).toBe('stopped')

    // Once released (next turn), session A can call snapshot again.
    h.service.handleAgentControl('dev-office', AGENT_CALLER.sourceSessionId, 'release')
    const afterReleaseA = await h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER,
      'computer_screen_snapshot',
      {},
    )
    expect(afterReleaseA.isError).toBeUndefined()

    await h.service.dispose()
  })
})

describe('RemoteDesktopHostService macOS display wake, display-sleep blocker, and notice classification (#6147)', () => {
  function makeBlockerTracker() {
    let nextId = 1
    const active = new Set<number>()
    const started: number[] = []
    const stopped: number[] = []
    return {
      blocker: {
        start: () => {
          const id = nextId++
          active.add(id)
          started.push(id)
          return id
        },
        stop: (id: number) => {
          active.delete(id)
          stopped.push(id)
        },
        isStarted: (id: number) => active.has(id),
      },
      active,
      started,
      stopped,
    }
  }

  it('wakes a sleeping macOS display on remoteDesktop.open (even with stale cached state) and manages display-sleep blocker across open/pause/unpause/close', async () => {
    const bridge = new MockPluginBridge()
    // Simulate helper that started earlier while displays were awake (cached displays non-empty),
    // then the external display went to sleep before the remote viewer connected.
    bridge.runState = { state: 'running' }
    bridge.state = {
      version: '1.1.0',
      hardwareEncoder: true,
      permissions: { screenRecording: true, accessibility: true },
      displays: structuredClone(TEST_DISPLAYS),
    }

    let awake = false
    let wakeCalls = 0
    let probeCalls = 0
    bridge.probe = async () => {
      probeCalls++
      // Display wakes up on the second probe after wakeDisplay() runs.
      const displays = awake ? structuredClone(TEST_DISPLAYS) : []
      bridge.state = { ...bridge.state, displays }
      return structuredClone(bridge.state)
    }

    const wakeDisplay = vi.fn(async () => {
      wakeCalls++
      awake = true
      return true
    })
    const blockerTracker = makeBlockerTracker()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }

    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/rd-bin',
      bridge,
      wakeDisplay,
      inspectDisplayState: async () => (awake ? 'active' : 'asleep'),
      displaySleepBlocker: blockerTracker.blocker,
      wakeRetryDelaysMs: [0, 0, 0],
    })

    const port = createMemoryPortPair()
    service.connectRemotePort({ deviceId: 'dev-a', deviceName: 'iPad', via: 'direct' }, port.host)

    const opened = (await port.rpc('remoteDesktop.open', { mode: 'control' })) as {
      viewerId: string
      displays: RemoteDesktopDisplay[]
    }

    expect(wakeCalls).toBe(1)
    expect(probeCalls).toBeGreaterThanOrEqual(2)
    expect(opened.displays).toEqual(TEST_DISPLAYS)
    expect(blockerTracker.active.size).toBe(1)

    // Pausing the only viewer releases the display-sleep blocker.
    await port.rpc('remoteDesktop.pause', { viewerId: opened.viewerId, paused: true })
    expect(blockerTracker.active.size).toBe(0)
    expect(blockerTracker.stopped).toHaveLength(1)

    // Display sleeps again while paused; unpausing reacquires blocker and wakes display.
    awake = false
    await port.rpc('remoteDesktop.pause', { viewerId: opened.viewerId, paused: false })
    expect(wakeCalls).toBe(2)
    expect(blockerTracker.active.size).toBe(1)

    // Closing the viewer releases the display-sleep blocker cleanly.
    await port.rpc('remoteDesktop.close', { viewerId: opened.viewerId })
    expect(blockerTracker.active.size).toBe(0)

    await service.dispose()
  })

  it('wakes a sleeping macOS display on remoteDesktop.probePermissions when authorized, and does not wake when permissions are missing', async () => {
    const bridge = new MockPluginBridge()
    bridge.state = {
      version: '1.1.0',
      hardwareEncoder: true,
      permissions: { screenRecording: false, accessibility: true },
      displays: [],
    }

    let awake = false
    const wakeDisplay = vi.fn(async () => {
      awake = true
      return true
    })
    bridge.probe = async () => {
      bridge.state = {
        ...bridge.state,
        displays: awake ? structuredClone(TEST_DISPLAYS) : [],
      }
      return structuredClone(bridge.state)
    }

    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/rd-bin',
      bridge,
      wakeDisplay,
      wakeRetryDelaysMs: [0, 0],
    })

    const port = createMemoryPortPair()
    service.connectLocalPort(port.host)

    // Missing Screen Recording permission must NOT wake the display.
    const deniedStatus = (await port.rpc('remoteDesktop.probePermissions', {})) as {
      permissionsReady: boolean
      displays: RemoteDesktopDisplay[]
    }
    expect(deniedStatus.permissionsReady).toBe(false)
    expect(deniedStatus.displays).toEqual([])
    expect(wakeDisplay).not.toHaveBeenCalled()

    // Once authorized, probePermissions wakes the sleeping display and populates displays.
    bridge.state.permissions = { screenRecording: true, accessibility: true }
    const readyStatus = (await port.rpc('remoteDesktop.probePermissions', {})) as {
      permissionsReady: boolean
      displays: RemoteDesktopDisplay[]
    }
    expect(wakeDisplay).toHaveBeenCalledTimes(1)
    expect(readyStatus.permissionsReady).toBe(true)
    expect(readyStatus.displays).toEqual(TEST_DISPLAYS)

    await service.dispose()
  })

  describe('Windows host without an active display (#7940)', () => {
    async function openWindowsViewer(displays: RemoteDesktopDisplay[]) {
      const bridge = new MockPluginBridge()
      bridge.state = { ...bridge.state, displays: structuredClone(displays) }
      const service = new RemoteDesktopHostService({
        supported: true,
        platform: 'win32',
        getSettings: () => ({ ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }),
        program: '/fake/rd-bin',
        bridge,
      })
      const port = createMemoryPortPair()
      service.connectRemotePort(
        { deviceId: 'dev-b', deviceName: 'Laptop', via: 'direct' },
        port.host,
      )
      const opened = (await port.rpc('remoteDesktop.open', { mode: 'control' })) as {
        viewerId: string
      }
      return {
        service,
        viewerId: opened.viewerId,
        handle: bridge.viewerHandles.get(opened.viewerId)!,
        setDisplays: (next: RemoteDesktopDisplay[]) => {
          bridge.state = { ...bridge.state, displays: structuredClone(next) }
          bridge.events.emit('state', structuredClone(bridge.state))
        },
        events: (type: RemoteDesktopEvent['type']) =>
          port.clientEvents.filter((e) => e.type === type),
      }
    }

    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('sends no_active_display once and reports the displays when one is back', async () => {
      const h = await openWindowsViewer([])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h.events('remoteDesktop.notice')).toEqual([
        expect.objectContaining({ viewerId: h.viewerId, code: 'no_active_display' }),
      ])
      expect(h.events('remoteDesktop.displays')).toEqual([])

      h.setDisplays(TEST_DISPLAYS)
      expect(h.events('remoteDesktop.displays')).toEqual([
        expect.objectContaining({
          viewerId: h.viewerId,
          displays: TEST_DISPLAYS,
          activeDisplayIndex: 0,
        }),
      ])

      // Losing the display again mid-session notifies the viewer again.
      h.handle.emitControl({ type: 'displays.changed', displays: [], activeDisplayIndex: 0 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h.events('remoteDesktop.notice')).toHaveLength(2)
      await h.service.dispose()
    })

    it('stays silent while displays exist but capture fails, and across a brief empty list', async () => {
      const h = await openWindowsViewer(TEST_DISPLAYS)
      // The lock screen or a permission prompt: no frames, but the displays are still listed.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(h.events('remoteDesktop.notice')).toEqual([])

      // A display mode switch empties the list for a single report.
      h.setDisplays([])
      await vi.advanceTimersByTimeAsync(3_000)
      h.setDisplays(TEST_DISPLAYS)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h.events('remoteDesktop.notice')).toEqual([])
      await h.service.dispose()
    })
  })

  it('tells viewers that the computer is locked, at the start and as it changes (#5790)', async () => {
    const bridge = new MockPluginBridge()
    let locked = true
    let ask = async (): Promise<boolean> => locked
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'win32',
      getSettings: () => ({ ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }),
      program: '/fake/rd-bin',
      isScreenLocked: () => ask(),
      bridge,
    })
    const port = createMemoryPortPair()
    service.connectRemotePort({ deviceId: 'dev-b', deviceName: 'Phone', via: 'direct' }, port.host)
    const notices = () =>
      port.clientEvents.flatMap((e) => (e.type === 'remoteDesktop.notice' ? [e.code] : []))
    const ready = async (): Promise<void> => {
      const { viewerId } = (await port.rpc('remoteDesktop.open', { mode: 'control' })) as {
        viewerId: string
      }
      bridge.viewerHandles.get(viewerId)!.emitControl({
        type: 'session.ready',
        viewerId,
        displays: TEST_DISPLAYS,
        activeDisplayIndex: 0,
        codec: 'h264',
        hardware: true,
        width: 1920,
        height: 1080,
      })
      await Promise.resolve()
      await Promise.resolve()
    }

    await ready()
    expect(notices()).toEqual(['screen_locked'])
    locked = false
    service.onScreenLockChanged(false)
    expect(notices()).toEqual(['screen_locked', 'screen_unlocked'])

    // Nothing to say on a computer that is not locked, until it is.
    await ready()
    expect(notices()).toHaveLength(2)
    service.onScreenLockChanged(true)
    expect(notices().slice(2)).toEqual(['screen_locked', 'screen_locked'])

    // Unlocked while the system was still being asked.
    const before = notices().length
    ask = async () => {
      service.onScreenLockChanged(false)
      return true
    }
    await ready()
    expect(notices().slice(before)).not.toContain('screen_locked')
    expect(notices().length).toBeGreaterThan(before)
  })

  it('reclassifies macOS plugin permission_lost notices to display_asleep or no_active_display when TCC permissions are intact and 0 displays are active', async () => {
    const bridge = new MockPluginBridge()
    bridge.state = {
      version: '1.1.0',
      hardwareEncoder: true,
      permissions: { screenRecording: true, accessibility: true },
      displays: [],
    }
    let inspectedState: 'asleep' | 'none' = 'asleep'
    const wakeDisplay = vi.fn(async () => true)
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }

    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/rd-bin',
      bridge,
      wakeDisplay,
      inspectDisplayState: async () => inspectedState,
      wakeRetryDelaysMs: [0],
    })

    const port = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: 'dev-b', deviceName: 'MacBook', via: 'direct' },
      port.host,
    )

    const opened = (await port.rpc('remoteDesktop.open', { mode: 'control' })) as {
      viewerId: string
    }
    const handle = bridge.viewerHandles.get(opened.viewerId)!

    // 1. Online display still asleep with intact permissions -> display_asleep (NOT permission_lost).
    inspectedState = 'asleep'
    handle.emitControl({
      type: 'notice',
      code: 'permission_lost',
      message: 'Failed to start macOS ScreenCaptureKit capture stream',
    })
    await new Promise((r) => setTimeout(r, 15))
    const notices1 = port.clientEvents.filter((e) => e.type === 'remoteDesktop.notice')
    expect(notices1).toHaveLength(1)
    expect(notices1[0]).toMatchObject({
      type: 'remoteDesktop.notice',
      viewerId: opened.viewerId,
      code: 'display_asleep',
    })

    // 2. Headless host (no online display) with intact permissions -> no_active_display.
    inspectedState = 'none'
    handle.emitControl({
      type: 'notice',
      code: 'permission_lost',
      message: 'SCShareableContent returned 0 displays',
    })
    await new Promise((r) => setTimeout(r, 15))
    const notices2 = port.clientEvents.filter((e) => e.type === 'remoteDesktop.notice')
    expect(notices2).toHaveLength(2)
    expect(notices2[1]).toMatchObject({
      type: 'remoteDesktop.notice',
      viewerId: opened.viewerId,
      code: 'no_active_display',
    })

    // 3. Genuine revocation (permissions false) -> keeps permission_lost.
    bridge.state.permissions = { screenRecording: false, accessibility: true }
    handle.emitControl({
      type: 'notice',
      code: 'permission_lost',
      message: 'Screen Recording permission revoked',
    })
    await new Promise((r) => setTimeout(r, 15))
    const notices3 = port.clientEvents.filter((e) => e.type === 'remoteDesktop.notice')
    expect(notices3).toHaveLength(3)
    expect(notices3[2]).toMatchObject({
      type: 'remoteDesktop.notice',
      viewerId: opened.viewerId,
      code: 'permission_lost',
    })

    // 4. Cached TCC true while displays ARE active (>0) -> still keeps permission_lost so real
    // mid-session revocations are never masked.
    bridge.state.permissions = { screenRecording: true, accessibility: true }
    bridge.state.displays = structuredClone(TEST_DISPLAYS)
    handle.emitControl({
      type: 'notice',
      code: 'permission_lost',
      message: 'SCStreamErrorUserDeclined',
    })
    await new Promise((r) => setTimeout(r, 15))
    const notices4 = port.clientEvents.filter((e) => e.type === 'remoteDesktop.notice')
    expect(notices4).toHaveLength(4)
    expect(notices4[3]).toMatchObject({
      type: 'remoteDesktop.notice',
      viewerId: opened.viewerId,
      code: 'permission_lost',
    })

    await service.dispose()
  })

  it('wakes sleeping macOS displays on computer_screen_snapshot and returns a clear error when displays remain asleep', async () => {
    const bridge = new MockPluginBridge()
    bridge.state = {
      version: '1.1.0',
      hardwareEncoder: true,
      permissions: { screenRecording: true, accessibility: true },
      displays: [],
    }
    let awake = false
    const wakeDisplay = vi.fn(async () => {
      awake = true
      return true
    })
    bridge.probe = async () => {
      bridge.state = {
        ...bridge.state,
        displays: awake ? structuredClone(TEST_DISPLAYS) : [],
      }
      return structuredClone(bridge.state)
    }

    const origOpen = bridge.openViewerStreams.bind(bridge)
    bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      const origSend = handle.sendControl
      handle.sendControl = async (msg) => {
        await origSend(msg)
        if (msg.type === 'video.requestKeyframe') {
          const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])
          const packet = encodeRemoteDesktopVideoFrame({
            kind: 'jpeg',
            displayIndex: 0,
            cursorIncluded: true,
            hardwareEncoded: false,
            seq: 1,
            timestampUs: 16_000,
            width: 1280,
            height: 800,
            payload: jpeg,
          })
          queueMicrotask(() => handle.emitVideo(packet))
        }
      }
      return handle
    }

    const blockerTracker = makeBlockerTracker()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      getComputerUseEnabled: () => true,
      getAllowRemoteAgentAutomation: () => true,
      getHostName: () => 'Mac Mini',
      program: '/fake/rd-bin',
      bridge,
      wakeDisplay,
      inspectDisplayState: async () => 'asleep' as const,
      displaySleepBlocker: blockerTracker.blocker,
      wakeRetryDelaysMs: [0, 0],
      agentFrameTimeoutMs: 2_000,
    })

    const snap = await service.handleAgentCall(
      'local',
      {
        agentId: 'codex',
        agentName: 'Codex',
        sourceHostName: 'Mac Mini',
        sourceSessionId: 'sess-wake-1',
        sessionTitle: 'Wake test',
      },
      'computer_screen_snapshot',
      {},
    )
    expect(wakeDisplay).toHaveBeenCalledTimes(1)
    expect(snap.isError).toBeUndefined()
    // Blocker was acquired during capture and released once snapshot finished and paused.
    expect(blockerTracker.started).toHaveLength(1)
    expect(blockerTracker.active.size).toBe(0)

    // When wake fails to produce any active display, fail fast with display-asleep guidance.
    const stuckBridge = new MockPluginBridge()
    stuckBridge.state = {
      version: '1.1.0',
      hardwareEncoder: true,
      permissions: { screenRecording: true, accessibility: true },
      displays: [],
    }
    const stuckService = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      getComputerUseEnabled: () => true,
      getAllowRemoteAgentAutomation: () => true,
      getHostName: () => 'Mac Mini',
      program: '/fake/rd-bin',
      bridge: stuckBridge,
      wakeDisplay: async () => true,
      inspectDisplayState: async () => 'asleep' as const,
      wakeRetryDelaysMs: [0],
      agentFrameTimeoutMs: 2_000,
    })
    const asleepFail = await stuckService.handleAgentCall(
      'local',
      {
        agentId: 'codex',
        agentName: 'Codex',
        sourceHostName: 'Mac Mini',
        sourceSessionId: 'sess-wake-2',
        sessionTitle: 'Stuck asleep',
      },
      'computer_screen_snapshot',
      {},
    )
    expect(asleepFail.isError).toBe(true)
    expect(asleepFail.structuredContent?.code).toBe('unavailable')
    expect(asleepFail.content[0]?.type === 'text' && asleepFail.content[0].text).toContain('asleep')

    await service.dispose()
    await stuckService.dispose()
  })
})

describe('Remote Desktop Data Lane disconnect during async handleOpen handshake (#7591)', () => {
  function createDeferred() {
    let resolve!: () => void
    const promise = new Promise<void>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  function makeBlockerTracker() {
    let nextId = 1
    const active = new Set<number>()
    const started: number[] = []
    const stopped: number[] = []
    return {
      blocker: {
        start: () => {
          const id = nextId++
          active.add(id)
          started.push(id)
          return id
        },
        stop: (id: number) => {
          active.delete(id)
          stopped.push(id)
        },
        isStarted: (id: number) => active.has(id),
      },
      active,
      started,
      stopped,
    }
  }

  function createLanePortHarness(opts?: { alreadyClosed?: boolean }) {
    const sent: RemoteDesktopLanePortMessage[] = []
    let onMessageCb: ((msg: RemoteDesktopLanePortMessage) => void) | null = null
    let onCloseCb: (() => void) | null = null
    let closed = opts?.alreadyClosed === true

    const port: PortChannel<RemoteDesktopLanePortMessage> = {
      send: (msg) => {
        if (!closed) sent.push(msg)
      },
      onMessage: (cb) => {
        onMessageCb = cb
      },
      onClose: (cb) => {
        onCloseCb = cb
        if (closed) cb()
      },
      close: () => {
        if (closed) return
        closed = true
        onCloseCb?.()
      },
    }

    return {
      port,
      sent,
      deliverFromRemote: (msg: RemoteDesktopLanePortMessage) => {
        onMessageCb?.(msg)
      },
      disconnectFromRemote: () => {
        if (closed) return
        closed = true
        onCloseCb?.()
      },
    }
  }

  async function flushAsync(ticks = 6): Promise<void> {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve()
    }
    await new Promise((r) => setTimeout(r, 15))
  }

  it('cleans up controller, display-sleep blocker, indicator, and capture stream when connectDataLanePort closes during handleOpen', async () => {
    const bridge = new MockPluginBridge()
    const origEnsureStarted = bridge.ensureStarted.bind(bridge)
    const origOpenStreams = bridge.openViewerStreams.bind(bridge)

    let ensureGate: ReturnType<typeof createDeferred> | null = null
    let openStreamsGate: ReturnType<typeof createDeferred> | null = null
    let pauseGate: ReturnType<typeof createDeferred> | null = null

    bridge.ensureStarted = async () => {
      if (ensureGate) await ensureGate.promise
      return origEnsureStarted()
    }
    bridge.openViewerStreams = async (params) => {
      const handle = await origOpenStreams(params)
      if (openStreamsGate) await openStreamsGate.promise
      return handle
    }

    let computerHold: ComputerHold | null = null
    const settings: RemoteDesktopSettings = {
      ...DEFAULT_REMOTE_DESKTOP_SETTINGS,
      enabled: true,
      autoLockOnDisconnect: true,
    }
    const blockerTracker = makeBlockerTracker()
    const lockScreen = vi.fn(async () => true)
    let onIndicatorHook: ((indicator: RemoteDesktopIndicatorState | null) => void) | null = null
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      getComputerHold: () => computerHold,
      pauseComputerUse: async () => {
        if (pauseGate) await pauseGate.promise
      },
      onIndicatorChange: (ind) => onIndicatorHook?.(ind),
      displaySleepBlocker: blockerTracker.blocker,
      lockScreen,
      bridge,
    })

    // 1. Port closes while ensurePluginStarted is still in flight.
    ensureGate = createDeferred()
    const port1 = createLanePortHarness()
    service.connectDataLanePort(
      { deviceId: 'dev-drop-1', deviceName: 'Laptop 1', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_drop_ensure', mode: 'control' },
      port1.port,
    )
    port1.disconnectFromRemote()
    ensureGate.resolve()
    ensureGate = null
    await flushAsync()

    expect(port1.sent).toEqual([])
    expect(bridge.viewerHandles.has('rd_drop_ensure')).toBe(false)
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)
    expect(service.getIndicatorState()).toBeNull()
    expect(lockScreen).not.toHaveBeenCalled()

    // 2. Remote sends `lane.close` while bridge.openViewerStreams is in flight.
    openStreamsGate = createDeferred()
    const port2 = createLanePortHarness()
    service.connectDataLanePort(
      { deviceId: 'dev-drop-2', deviceName: 'Laptop 2', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_drop_streams', mode: 'control' },
      port2.port,
    )
    await flushAsync()
    expect(bridge.viewerHandles.has('rd_drop_streams')).toBe(true)
    port2.deliverFromRemote({ type: 'lane.close' })
    openStreamsGate.resolve()
    openStreamsGate = null
    await flushAsync()

    const droppedStreamHandle = bridge.viewerHandles.get('rd_drop_streams')!
    expect(droppedStreamHandle.closeCalls).toBe(1)
    expect(droppedStreamHandle.sentControls).toEqual([])
    expect(bridge.disconnectAllCalls).toBeGreaterThanOrEqual(1)
    expect(port2.sent).toEqual([])
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)
    expect(service.getIndicatorState()).toBeNull()
    expect(lockScreen).not.toHaveBeenCalled()

    // 3. Port closes AFTER handleOpen inserted ViewerRecord and acquired display-sleep blocker
    // (while awaiting pauseComputerUse).
    computerHold = {
      sessionId: 'sess-cu-1',
      agentId: 'claude-code',
      agentName: 'Claude Code',
      app: 'Terminal',
      appPath: null,
      window: null,
      control: 'agent',
      act: null,
    }
    pauseGate = createDeferred()
    const port3 = createLanePortHarness()
    service.connectDataLanePort(
      { deviceId: 'dev-drop-3', deviceName: 'Laptop 3', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_drop_pause', mode: 'control' },
      port3.port,
    )
    await flushAsync()
    // Blocker and activeController are temporarily held mid-handleOpen before pauseComputerUse resolves.
    expect(blockerTracker.active.size).toBe(1)
    expect(service.getStatus().activeController?.viewerId).toBe('rd_drop_pause')

    port3.disconnectFromRemote()
    pauseGate.resolve()
    pauseGate = null
    computerHold = null
    await flushAsync()

    const droppedPauseHandle = bridge.viewerHandles.get('rd_drop_pause')!
    expect(droppedPauseHandle.closeCalls).toBe(1)
    expect(droppedPauseHandle.sentControls).toEqual([])
    expect(port3.sent).toEqual([])
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)
    expect(service.getIndicatorState()).toBeNull()
    expect(lockScreen).not.toHaveBeenCalled()

    // 3b. Port closes right as handleOpen returns (inside syncIndicator), exercising
    // attachDataLane's post-handleOpen rollback path without sending session.start or lane.ack.
    const port3b = createLanePortHarness()
    onIndicatorHook = (ind) => {
      if (ind !== null) {
        onIndicatorHook = null
        port3b.disconnectFromRemote()
      }
    }
    service.connectDataLanePort(
      { deviceId: 'dev-drop-3b', deviceName: 'Laptop 3b', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_drop_after_open', mode: 'control' },
      port3b.port,
    )
    await flushAsync()

    const droppedAfterOpenHandle = bridge.viewerHandles.get('rd_drop_after_open')!
    expect(droppedAfterOpenHandle.closeCalls).toBe(1)
    expect(droppedAfterOpenHandle.sentControls).toEqual([])
    expect(port3b.sent).toEqual([])
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)
    expect(service.getIndicatorState()).toBeNull()
    expect(lockScreen).not.toHaveBeenCalled()

    // 4. Subsequent device connects cleanly without needing takeOver, acquires control + blocker,
    // and an aborted takeOver challenger mid-handshake does not demote or disrupt it.
    const port4 = createLanePortHarness()
    service.connectDataLanePort(
      { deviceId: 'dev-healthy', deviceName: 'Healthy Client', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_healthy', mode: 'control' },
      port4.port,
    )
    await flushAsync()

    expect(port4.sent.some((m) => m.type === 'lane.ack' && m.ok === true)).toBe(true)
    expect(service.getStatus().viewerCount).toBe(1)
    expect(service.getStatus().activeController?.viewerId).toBe('rd_healthy')
    expect(blockerTracker.active.size).toBe(1)
    expect(service.getIndicatorState()).not.toBeNull()

    const disconnectAllBeforeChallenger = bridge.disconnectAllCalls
    openStreamsGate = createDeferred()
    const challengerPort = createLanePortHarness()
    service.connectDataLanePort(
      { deviceId: 'dev-challenger', deviceName: 'Challenger', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_challenger', mode: 'control', takeOver: true },
      challengerPort.port,
    )
    await flushAsync()
    challengerPort.disconnectFromRemote()
    openStreamsGate.resolve()
    openStreamsGate = null
    await flushAsync()

    expect(bridge.viewerHandles.get('rd_challenger')!.closeCalls).toBe(1)
    expect(bridge.disconnectAllCalls).toBe(disconnectAllBeforeChallenger)
    expect(service.getStatus().viewerCount).toBe(1)
    expect(service.getStatus().activeController?.viewerId).toBe('rd_healthy')
    expect(blockerTracker.active.size).toBe(1)

    // Normal post-handshake disconnect of the active controller still triggers cleanup + autoLock.
    port4.disconnectFromRemote()
    await flushAsync()

    expect(bridge.viewerHandles.get('rd_healthy')!.closeCalls).toBe(1)
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)
    expect(service.getIndicatorState()).toBeNull()
    expect(lockScreen).toHaveBeenCalledTimes(1)

    await service.dispose()
  })

  it('aborts cleanly when connectDataLanePort receives lane.end during macOS display wake or arrives already closed', async () => {
    const bridge = new MockPluginBridge()
    bridge.state = {
      ...bridge.state,
      displays: [],
    }
    let awake = false
    const wakeGate = createDeferred()
    bridge.probe = async () => {
      bridge.state = {
        ...bridge.state,
        displays: awake ? structuredClone(TEST_DISPLAYS) : [],
      }
      return structuredClone(bridge.state)
    }

    const blockerTracker = makeBlockerTracker()
    const settings: RemoteDesktopSettings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      wakeDisplay: async () => {
        await wakeGate.promise
        awake = true
        return true
      },
      inspectDisplayState: async () => (awake ? 'active' : 'asleep'),
      displaySleepBlocker: blockerTracker.blocker,
      wakeRetryDelaysMs: [0],
      bridge,
    })

    // 1. Disconnect via `lane.end` while macOS display wake is in flight.
    const wakePort = createLanePortHarness()
    service.connectDataLanePort(
      { deviceId: 'dev-wake', deviceName: 'Wake Client', via: 'direct', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_drop_wake', mode: 'control' },
      wakePort.port,
    )
    await flushAsync()
    wakePort.deliverFromRemote({ type: 'lane.end' })
    wakeGate.resolve()
    await flushAsync()

    expect(wakePort.sent).toEqual([])
    expect(bridge.viewerHandles.has('rd_drop_wake')).toBe(false)
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)
    expect(service.getIndicatorState()).toBeNull()

    // 2. Port already closed when onClose is registered -> immediately triggers close guard.
    const closedPort = createLanePortHarness({ alreadyClosed: true })
    service.connectDataLanePort(
      { deviceId: 'dev-already-closed', deviceName: 'Closed Client', via: 'p2p', role: 'owner' },
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      { viewerId: 'rd_already_closed', mode: 'control' },
      closedPort.port,
    )
    await flushAsync()

    expect(closedPort.sent).toEqual([])
    expect(bridge.viewerHandles.has('rd_already_closed')).toBe(false)
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)

    await service.dispose()
  })

  it('rolls back viewer, controller, sleep blocker, and capture stream when DataLaneRouter stream cancels before accept', async () => {
    const bridge = new MockPluginBridge()
    const blockerTracker = makeBlockerTracker()
    const lockScreen = vi.fn(async () => true)
    const settings: RemoteDesktopSettings = {
      ...DEFAULT_REMOTE_DESKTOP_SETTINGS,
      enabled: true,
      autoLockOnDisconnect: true,
    }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      displaySleepBlocker: blockerTracker.blocker,
      lockScreen,
      bridge,
    })

    const router = new DataLaneRouter()
    const offLane = service.registerDataLane(router)
    const device: PairedDevice = {
      id: '99999999999999999999999999999999',
      publicKey: '',
      name: 'Cancelled Stream Client',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
      addedAt: 0,
      lastConnectedAt: Date.now(),
      account: null,
    }
    const ctrlTarget: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_ID,
      channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
    }

    // Simulate StreamMux returning an already-closed MuxStream because the peer cancelled
    // `lane.open` while `handleOpen` was awaiting.
    const alreadyClosedStream: MuxStream = {
      id: 1,
      target: ctrlTarget,
      sendCredit: 262_144,
      receiveWindow: 262_144,
      localEnded: false,
      remoteEnded: false,
      closed: true,
      done: Promise.resolve(),
      write: async () => {},
      end: async () => {},
      cancel: async () => {},
      consume: () => {},
      grantCredit: () => {},
      onData: () => () => {},
      onEnd: () => () => {},
      onClose: () => () => {},
    }

    await router.dispatch({
      streamId: 1,
      device,
      via: 'direct',
      acceptVia: 'p2p',
      viaMainRelay: false,
      viaOfficialRelay: false,
      target: ctrlTarget,
      meta: { viewerId: 'rd_mux_cancelled', mode: 'control' },
      initWindow: 262_144,
      accept: () => alreadyClosedStream,
      reject: (err) => {
        throw new Error(`Unexpected reject: ${err?.message ?? 'unknown'}`)
      },
    })
    await flushAsync()

    const handle = bridge.viewerHandles.get('rd_mux_cancelled')!
    expect(handle.closeCalls).toBe(1)
    expect(bridge.disconnectAllCalls).toBeGreaterThanOrEqual(1)
    expect(service.getStatus().viewerCount).toBe(0)
    expect(service.getStatus().activeController).toBeNull()
    expect(blockerTracker.active.size).toBe(0)
    expect(service.getIndicatorState()).toBeNull()
    expect(lockScreen).not.toHaveBeenCalled()

    // Another viewer can immediately acquire control without takeOver.
    const pair = createMemoryPortPair()
    service.connectRemotePort(
      { deviceId: 'dev-next', deviceName: 'Next Viewer', via: 'direct' },
      pair.host,
    )
    const opened = (await pair.rpc('remoteDesktop.open', { mode: 'control' })) as {
      viewerId: string
      mode: string
    }
    expect(opened.mode).toBe('control')
    expect(service.getStatus().activeController?.viewerId).toBe(opened.viewerId)

    offLane()
    await service.dispose()
  })
})

describe('Remote Desktop handleAgentCall concurrent open coalescing and TOCTOU mutex guards (#7592)', () => {
  const AGENT_CALLER_A = {
    sourceHostName: 'Office Mac',
    sourceSessionId: 'sess-concurrent-a',
    agentId: 'claude-code',
    agentName: 'Claude Code',
    sessionTitle: 'Parallel Screen Ops',
  }

  const AGENT_CALLER_B = {
    sourceHostName: 'Travel Mac',
    sourceSessionId: 'sess-concurrent-b',
    agentId: 'codex',
    agentName: 'Codex',
    sessionTitle: 'Competing Agent',
  }

  function createDeferred() {
    let resolve!: () => void
    const promise = new Promise<void>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  function attachAutoJpeg(handle: MockViewerHandle) {
    let seq = 1
    const origSend = handle.sendControl
    handle.sendControl = async (msg) => {
      await origSend(msg)
      if (msg.type === 'video.requestKeyframe') {
        const frameSeq = seq++
        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])
        const packet = encodeRemoteDesktopVideoFrame({
          kind: 'jpeg',
          displayIndex: 0,
          cursorIncluded: true,
          hardwareEncoded: false,
          seq: frameSeq,
          timestampUs: frameSeq * 16_000,
          width: 1280,
          height: 800,
          payload: jpeg,
        })
        queueMicrotask(() => handle.emitVideo(packet))
      }
    }
  }

  function createConcurrentAgentHarness(opts?: {
    idleMs?: number
    computerHold?: ComputerHold | null
  }) {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = {
      ...DEFAULT_REMOTE_DESKTOP_SETTINGS,
      enabled: true,
      autoLockOnDisconnect: true,
    }
    let computerHold: ComputerHold | null = opts?.computerHold ?? null
    const lockScreen = vi.fn(async () => true)
    let nextBlockerId = 1
    const activeBlockers = new Set<number>()

    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      getComputerUseEnabled: () => true,
      getAllowRemoteAgentAutomation: () => true,
      getHostName: () => 'Studio Mac',
      program: '/fake/rd-bin',
      getComputerHold: () => computerHold,
      displaySleepBlocker: {
        start: () => {
          const id = nextBlockerId++
          activeBlockers.add(id)
          return id
        },
        stop: (id: number) => {
          activeBlockers.delete(id)
        },
        isStarted: (id: number) => activeBlockers.has(id),
      },
      lockScreen,
      bridge,
      agentFrameTimeoutMs: 2_000,
      agentIdleReleaseMs: opts?.idleMs ?? 60_000,
    })

    return {
      bridge,
      service,
      settings,
      lockScreen,
      activeBlockers,
      setComputerHold: (hold: ComputerHold | null) => {
        computerHold = hold
      },
    }
  }

  it('coalesces parallel same-key handleAgentCall opens without leaking orphan viewers, streams, or timers', async () => {
    const h = createConcurrentAgentHarness({ idleMs: 60_000 })
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    const openGate = createDeferred()
    let openCalls = 0
    h.bridge.openViewerStreams = async (params) => {
      openCalls++
      const handle = (await origOpen(params)) as MockViewerHandle
      attachAutoJpeg(handle)
      await openGate.promise
      return handle
    }

    const snap1Promise = h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    const snap2Promise = h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )

    await vi.waitFor(() => expect(openCalls).toBe(1))
    openGate.resolve()

    const [snap1, snap2] = await Promise.all([snap1Promise, snap2Promise])
    expect(snap1.isError).toBeUndefined()
    expect(snap2.isError).toBeUndefined()
    expect(openCalls).toBe(1)
    expect(h.bridge.viewerHandles.size).toBe(1)
    expect(h.service.getStatus().viewerCount).toBe(1)
    expect(h.activeBlockers.size).toBe(0)

    const [onlyViewerId, onlyHandle] = [...h.bridge.viewerHandles.entries()][0]!
    expect(h.service.getStatus().activeController?.viewerId).toBe(onlyViewerId)
    expect(onlyHandle.sentControls.filter((c) => c.type === 'session.start')).toHaveLength(1)
    expect(onlyHandle.sentControls[0]?.type).toBe('session.start')
    const pauseEvents = onlyHandle.sentControls.filter(
      (c): c is Extract<RemoteDesktopHostToPluginControl, { type: 'video.pause' }> =>
        c.type === 'video.pause',
    )
    expect(pauseEvents.at(-1)?.paused).toBe(true)

    h.service.handleAgentControl('dev-office', AGENT_CALLER_A.sourceSessionId, 'release')
    await vi.waitFor(() => expect(onlyHandle.closeCalls).toBe(1))
    expect(h.service.getStatus().viewerCount).toBe(0)
    expect(h.service.getStatus().activeController).toBeNull()
    expect(h.lockScreen).not.toHaveBeenCalled()

    await h.service.dispose()

    // Also verify parallel snapshot + act on the same key waits for session.start and initial
    // video.pause(true) to finish before dispatching input or keyframe requests.
    const h2 = createConcurrentAgentHarness({ idleMs: 60_000 })
    const origOpen2 = h2.bridge.openViewerStreams.bind(h2.bridge)
    const startGate2 = createDeferred()
    let openCalls2 = 0
    let startEntered = false
    h2.bridge.openViewerStreams = async (params) => {
      openCalls2++
      const handle = (await origOpen2(params)) as MockViewerHandle
      attachAutoJpeg(handle)
      const wrappedSend = handle.sendControl
      handle.sendControl = async (msg) => {
        if (msg.type === 'session.start') {
          startEntered = true
          await startGate2.promise
        }
        await wrappedSend(msg)
      }
      return handle
    }

    const parallelSnap = h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    await vi.waitFor(() => expect(startEntered).toBe(true))

    const parallelAct = h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_act',
      { action: 'click', x: 0.25, y: 0.75 },
    )
    // Give parallelAct enough microtasks to reach ensureAgentVisionSession while session.start is pending.
    for (let i = 0; i < 6; i++) await Promise.resolve()
    const [singleId, singleHandle] = [...h2.bridge.viewerHandles.entries()][0]!
    expect(singleHandle.sentControls).toEqual([])

    startGate2.resolve()

    const [resSnap, resAct] = await Promise.all([parallelSnap, parallelAct])
    expect(resSnap.isError).toBeUndefined()
    expect(resAct.isError).toBeUndefined()
    expect(openCalls2).toBe(1)
    expect(h2.bridge.viewerHandles.size).toBe(1)
    expect(h2.service.getStatus().viewerCount).toBe(1)
    expect(h2.service.getStatus().activeController?.viewerId).toBe(singleId)
    expect(singleHandle.sentControls[0]?.type).toBe('session.start')
    expect(singleHandle.sentControls[1]).toEqual({ type: 'video.pause', paused: true })
    expect(singleHandle.sentControls).toContainEqual({
      type: 'input',
      event: { kind: 'mouseButton', button: 'left', action: 'click', x: 0.25, y: 0.75 },
    })

    await h2.service.dispose()
  })

  it('aborts and closes new Agent streams with busy when a human acquires control during openViewerStreams', async () => {
    const h = createConcurrentAgentHarness()
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    const agentOpenGate = createDeferred()
    let agentOpenCalls = 0
    let agentViewerId: string | null = null

    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      if (params.viewerId.startsWith('rd_agent_')) {
        agentOpenCalls++
        agentViewerId = params.viewerId
        attachAutoJpeg(handle)
        await agentOpenGate.promise
      }
      return handle
    }

    // Two coalesced Agent calls race with a human viewer acquiring control mid-open.
    const agentCall1 = h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    const agentCall2 = h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_act',
      { action: 'click', x: 0.5, y: 0.5 },
    )

    await vi.waitFor(() => expect(agentOpenCalls).toBe(1))

    const humanPort = createMemoryPortPair()
    h.service.connectRemotePort(
      { deviceId: 'dev-human', deviceName: 'iPad Pro', via: 'direct', role: 'owner' },
      humanPort.host,
    )
    const humanOpen = (await humanPort.rpc('remoteDesktop.open', {
      mode: 'control',
      codec: 'jpeg',
      quality: 'auto',
    })) as { viewerId: string; mode: string }
    expect(humanOpen.mode).toBe('control')
    expect(h.service.getStatus().activeController?.viewerId).toBe(humanOpen.viewerId)

    // Unblock Agent's in-flight openViewerStreams after the human already owns control.
    agentOpenGate.resolve()
    const [res1, res2] = await Promise.all([agentCall1, agentCall2])

    for (const res of [res1, res2]) {
      expect(res.isError).toBe(true)
      expect(res.structuredContent?.code).toBe('busy')
      expect(String(res.structuredContent?.message ?? '')).toContain('iPad Pro')
    }

    expect(agentOpenCalls).toBe(1)
    const agentHandle = h.bridge.viewerHandles.get(agentViewerId!)!
    expect(agentHandle.closeCalls).toBe(1)
    expect(agentHandle.sentControls).toEqual([])
    expect(h.bridge.disconnectAllCalls).toBe(0)

    // Human viewer stays the sole active controller and is never demoted.
    expect(h.service.getStatus().viewerCount).toBe(1)
    expect(h.service.getStatus().activeController?.viewerId).toBe(humanOpen.viewerId)
    expect(humanPort.clientEvents.filter((e) => e.type === 'remoteDesktop.modeChanged')).toEqual([])

    const humanHandle = h.bridge.viewerHandles.get(humanOpen.viewerId)!
    await humanPort.rpc('remoteDesktop.input', {
      viewerId: humanOpen.viewerId,
      event: { kind: 'mouseButton', button: 'left', action: 'click', x: 0.2, y: 0.3 },
    })
    expect(humanHandle.sentControls).toContainEqual({
      type: 'input',
      event: { kind: 'mouseButton', button: 'left', action: 'click', x: 0.2, y: 0.3 },
    })
    expect(h.lockScreen).not.toHaveBeenCalled()

    await h.service.dispose()
  })

  it('enforces single-controller mutex across competing Agents and concurrent local Computer Use holds', async () => {
    const h = createConcurrentAgentHarness()
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    const gatesByDevice = new Map<string, ReturnType<typeof createDeferred>>()
    const viewerByDevice = new Map<string, string>()

    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      attachAutoJpeg(handle)
      viewerByDevice.set(params.peerDeviceId, params.viewerId)
      const gate = createDeferred()
      gatesByDevice.set(params.peerDeviceId, gate)
      await gate.promise
      return handle
    }

    const callA = h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    const callB = h.service.handleAgentCall(
      'dev-travel',
      AGENT_CALLER_B,
      'computer_screen_snapshot',
      {},
    )

    await vi.waitFor(() => {
      expect(gatesByDevice.has('dev-office')).toBe(true)
      expect(gatesByDevice.has('dev-travel')).toBe(true)
    })

    // Agent A completes openViewerStreams first and claims activeControllerId.
    gatesByDevice.get('dev-office')!.resolve()
    const resA = await callA
    expect(resA.isError).toBeUndefined()
    const viewerAId = viewerByDevice.get('dev-office')!
    expect(h.service.getStatus().activeController?.viewerId).toBe(viewerAId)

    // Agent B completes second -> must immediately close its stream and return busy.
    gatesByDevice.get('dev-travel')!.resolve()
    const resB = await callB
    expect(resB.isError).toBe(true)
    expect(resB.structuredContent?.code).toBe('busy')
    expect(String(resB.structuredContent?.message ?? '')).toContain('Claude Code')

    const viewerBId = viewerByDevice.get('dev-travel')!
    const handleB = h.bridge.viewerHandles.get(viewerBId)!
    expect(handleB.closeCalls).toBe(1)
    expect(handleB.sentControls).toEqual([])
    expect(h.bridge.disconnectAllCalls).toBe(0)
    expect(h.service.getStatus().viewerCount).toBe(1)
    expect(h.service.getStatus().activeController?.viewerId).toBe(viewerAId)

    await h.service.dispose()

    // Local window-level Computer Use hold starting while Agent openViewerStreams is in flight.
    const h2 = createConcurrentAgentHarness()
    const origOpen2 = h2.bridge.openViewerStreams.bind(h2.bridge)
    const openGate = createDeferred()
    let orphanViewerId: string | null = null
    h2.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen2(params)) as MockViewerHandle
      orphanViewerId = params.viewerId
      await openGate.promise
      return handle
    }

    const pendingAgent = h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    await vi.waitFor(() => expect(orphanViewerId).not.toBeNull())

    h2.setComputerHold({
      sessionId: 'local-cu-session',
      agentId: 'codex',
      agentName: 'Codex',
      app: 'Xcode',
      appPath: null,
      control: 'agent',
      act: null,
      window: null,
    })
    openGate.resolve()

    const cuBlocked = await pendingAgent
    expect(cuBlocked.isError).toBe(true)
    expect(cuBlocked.structuredContent?.code).toBe('busy')
    expect(String(cuBlocked.structuredContent?.message ?? '')).toContain('Codex')
    expect(h2.bridge.viewerHandles.get(orphanViewerId!)!.closeCalls).toBe(1)
    expect(h2.bridge.disconnectAllCalls).toBe(1)
    expect(h2.service.getStatus().viewerCount).toBe(0)
    expect(h2.service.getStatus().activeController).toBeNull()

    await h2.service.dispose()
  })

  it('tracks openingViewers across human disconnects and cleans up cleanly on release or start error', async () => {
    // 1. Human read-only viewer disconnects while Agent openViewerStreams is in flight:
    //    openingViewers > 0 prevents premature bridge.disconnectAll() (#7591 compatibility).
    const h = createConcurrentAgentHarness()
    const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
    const agentGate = createDeferred()
    let agentViewerId: string | null = null
    h.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      if (params.viewerId.startsWith('rd_agent_')) {
        agentViewerId = params.viewerId
        attachAutoJpeg(handle)
        await agentGate.promise
      }
      return handle
    }

    const humanPort = createMemoryPortPair()
    h.service.connectRemotePort(
      { deviceId: 'dev-human-view', deviceName: 'iPad View', via: 'direct', role: 'owner' },
      humanPort.host,
    )
    const viewOpen = (await humanPort.rpc('remoteDesktop.open', {
      mode: 'view',
      codec: 'jpeg',
      quality: 'auto',
    })) as { viewerId: string; mode: string }
    expect(viewOpen.mode).toBe('view')

    const agentSnap = h.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    await vi.waitFor(() => expect(agentViewerId).not.toBeNull())

    await humanPort.rpc('remoteDesktop.close', { viewerId: viewOpen.viewerId })
    expect(h.bridge.disconnectAllCalls).toBe(0)

    agentGate.resolve()
    const snapRes = await agentSnap
    expect(snapRes.isError).toBeUndefined()
    expect(h.service.getStatus().viewerCount).toBe(1)
    expect(h.service.getStatus().activeController?.viewerId).toBe(agentViewerId)
    await h.service.dispose()

    // 2. Peer disconnect (releaseAgentDevice) during in-flight openViewerStreams aborts cleanly.
    const h2 = createConcurrentAgentHarness()
    const origOpen2 = h2.bridge.openViewerStreams.bind(h2.bridge)
    const releaseGate = createDeferred()
    let releasedViewerId: string | null = null
    h2.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen2(params)) as MockViewerHandle
      releasedViewerId = params.viewerId
      await releaseGate.promise
      return handle
    }

    const callDuringDisconnect = h2.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    await vi.waitFor(() => expect(releasedViewerId).not.toBeNull())
    h2.service.releaseAgentDevice('dev-office')
    releaseGate.resolve()

    const releasedRes = await callDuringDisconnect
    expect(releasedRes.isError).toBe(true)
    expect(releasedRes.structuredContent?.code).toBe('unavailable')
    expect(h2.bridge.viewerHandles.get(releasedViewerId!)!.closeCalls).toBe(1)
    expect(h2.bridge.disconnectAllCalls).toBe(1)
    expect(h2.service.getStatus().viewerCount).toBe(0)
    expect(h2.service.getStatus().activeController).toBeNull()
    expect(h2.service.getIndicatorState()).toBeNull()
    await h2.service.dispose()

    // 3. Failure during session.start rolls back viewer, controller mutex, and plugin stream.
    const h3 = createConcurrentAgentHarness()
    const origOpen3 = h3.bridge.openViewerStreams.bind(h3.bridge)
    let failedStartViewerId: string | null = null
    h3.bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen3(params)) as MockViewerHandle
      failedStartViewerId = params.viewerId
      handle.sendControl = async (msg) => {
        if (msg.type === 'session.start') {
          throw new Error('session.start write failed')
        }
      }
      return handle
    }

    const failedStartRes = await h3.service.handleAgentCall(
      'dev-office',
      AGENT_CALLER_A,
      'computer_screen_snapshot',
      {},
    )
    expect(failedStartRes.isError).toBe(true)
    expect(failedStartRes.structuredContent?.code).toBe('failed')
    expect(h3.bridge.viewerHandles.get(failedStartViewerId!)!.closeCalls).toBe(1)
    expect(h3.bridge.disconnectAllCalls).toBe(1)
    expect(h3.service.getStatus().viewerCount).toBe(0)
    expect(h3.service.getStatus().activeController).toBeNull()
    await h3.service.dispose()
  })

  it('never allows a released session finally-block idle timer to kill a newly reopened session', async () => {
    vi.useFakeTimers()
    try {
      const h = createConcurrentAgentHarness({ idleMs: 5_000 })
      const origOpen = h.bridge.openViewerStreams.bind(h.bridge)
      const firstFrameGate = createDeferred()
      let openIndex = 0
      h.bridge.openViewerStreams = async (params) => {
        const idx = ++openIndex
        const handle = (await origOpen(params)) as MockViewerHandle
        if (idx === 1) {
          const origSend = handle.sendControl
          handle.sendControl = async (msg) => {
            await origSend(msg)
            if (msg.type === 'video.requestKeyframe') {
              await firstFrameGate.promise
            }
          }
        } else {
          attachAutoJpeg(handle)
        }
        return handle
      }

      const firstSnap = h.service.handleAgentCall(
        'dev-office',
        AGENT_CALLER_A,
        'computer_screen_snapshot',
        {},
      )
      for (let i = 0; i < 8; i++) await Promise.resolve()
      expect(h.bridge.viewerHandles.size).toBe(1)

      // Release session 1 while its snapshot is still waiting, then reopen session 2.
      h.service.handleAgentControl('dev-office', AGENT_CALLER_A.sourceSessionId, 'release')
      const secondSnap = await h.service.handleAgentCall(
        'dev-office',
        AGENT_CALLER_A,
        'computer_screen_snapshot',
        {},
      )
      expect(secondSnap.isError).toBeUndefined()
      const secondViewerId = h.service.getStatus().activeController?.viewerId
      expect(secondViewerId).toBeTruthy()

      // Let firstSnap's finally run while session 2 is live.
      firstFrameGate.resolve()
      const firstRes = await firstSnap
      expect(firstRes.isError).toBe(true)

      // Advance halfway, refresh session 2's idle timer, then advance past session 1's window.
      await vi.advanceTimersByTimeAsync(3_000)
      const refreshSnap = await h.service.handleAgentCall(
        'dev-office',
        AGENT_CALLER_A,
        'computer_screen_snapshot',
        {},
      )
      expect(refreshSnap.isError).toBeUndefined()

      await vi.advanceTimersByTimeAsync(3_000)
      expect(h.service.getStatus().viewerCount).toBe(1)
      expect(h.service.getStatus().activeController?.viewerId).toBe(secondViewerId)

      await h.service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('controller-state change notifications across transports', () => {
  function createControlLaneViewer() {
    const sent: RemoteDesktopLanePortMessage[] = []
    const decoder = new RemoteDesktopControlDecoder()
    const controlMessages: RemoteDesktopHostToViewerControl[] = []
    let onMessageCb: ((msg: unknown) => void) | null = null
    let onCloseCb: (() => void) | null = null
    let closed = false

    const port: PortChannel<RemoteDesktopLanePortMessage> = {
      send: (msg) => {
        sent.push(msg)
        if (msg.type === 'lane.data') {
          const decoded = decoder.push(msg.data)
          expect(decoded.ok).toBe(true)
          if (decoded.ok) {
            controlMessages.push(...(decoded.messages as RemoteDesktopHostToViewerControl[]))
          }
        }
      },
      onMessage: (cb) => {
        onMessageCb = cb
      },
      onClose: (cb) => {
        onCloseCb = cb
        if (closed) cb()
      },
      close: () => {
        if (closed) return
        closed = true
        onCloseCb?.()
      },
    }

    return {
      port,
      sent,
      controlMessages,
      modeChanges: () =>
        controlMessages.filter(
          (m): m is Extract<RemoteDesktopHostToViewerControl, { type: 'mode.changed' }> =>
            m.type === 'mode.changed',
        ),
      sendControl: (msg: Record<string, unknown>) => {
        onMessageCb?.({
          type: 'lane.data',
          data: encodeRemoteDesktopControlMessage(msg as never),
        })
      },
      sendLaneClose: () => {
        onMessageCb?.({ type: 'lane.close' })
      },
      dropAbnormally: () => {
        if (closed) return
        closed = true
        onCloseCb?.()
      },
    }
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 15))
  }

  async function createMultiViewerHarness() {
    const bridge = new MockPluginBridge()
    const settings: RemoteDesktopSettings = {
      ...DEFAULT_REMOTE_DESKTOP_SETTINGS,
      enabled: true,
    }
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => settings,
      program: '/fake/bin',
      bridge,
    })

    const connectDataLane = async (
      viewerId: string,
      deviceId: string,
      deviceName: string,
      mode: 'control' | 'view',
      takeOver = false,
    ) => {
      const harness = createControlLaneViewer()
      service.connectDataLanePort(
        { deviceId, deviceName, via: 'direct', role: 'owner' },
        REMOTE_DESKTOP_CONTROL_CHANNEL,
        { viewerId, mode, takeOver },
        harness.port,
      )
      await settle()
      return harness
    }

    const connectRpc = async (deviceId: string, deviceName: string, mode: 'control' | 'view') => {
      const pair = createMemoryPortPair()
      service.connectRemotePort({ deviceId, deviceName, via: 'direct', role: 'owner' }, pair.host)
      const opened = (await pair.rpc('remoteDesktop.open', { mode })) as {
        viewerId: string
        mode: 'control' | 'view'
        activeController: { viewerId: string } | null
      }
      return {
        pair,
        viewerId: opened.viewerId,
        opened,
        modeChanges: () =>
          pair.clientEvents.filter(
            (e): e is Extract<RemoteDesktopEvent, { type: 'remoteDesktop.modeChanged' }> =>
              e.type === 'remoteDesktop.modeChanged',
          ),
      }
    }

    return { bridge, service, connectDataLane, connectRpc }
  }

  it('notifies all connected viewers across Data Lane and RPC on takeOver without granting extra control', async () => {
    const h = await createMultiViewerHarness()
    try {
      const a = await h.connectDataLane('rd_a', 'dev-a', 'Mac A', 'control')
      const b = await h.connectDataLane('rd_b', 'dev-b', 'Mac B', 'control')
      const c = await h.connectDataLane('rd_c', 'dev-c', 'Mac C', 'view')
      const rpc = await h.connectRpc('dev-rpc', 'iPad RPC', 'view')

      // Initial session.ready / open carries rd_a as activeController, with zero modeChanged yet.
      expect(a.controlMessages.find((m) => m.type === 'session.ready')).toMatchObject({
        mode: 'control',
        activeController: { viewerId: 'rd_a' },
      })
      expect(b.controlMessages.find((m) => m.type === 'session.ready')).toMatchObject({
        mode: 'view',
        activeController: { viewerId: 'rd_a' },
      })
      expect(c.controlMessages.find((m) => m.type === 'session.ready')).toMatchObject({
        mode: 'view',
        activeController: { viewerId: 'rd_a' },
      })
      expect(rpc.opened.activeController?.viewerId).toBe('rd_a')
      expect(a.modeChanges()).toEqual([])
      expect(b.modeChanges()).toEqual([])
      expect(c.modeChanges()).toEqual([])
      expect(rpc.modeChanges()).toEqual([])

      // Table case 1: rd_b takes over while three viewers + RPC viewer are connected.
      b.sendControl({ type: 'session.takeOver' })
      await settle()

      expect(a.modeChanges()).toEqual([
        expect.objectContaining({
          viewerId: 'rd_a',
          mode: 'view',
          activeController: expect.objectContaining({ viewerId: 'rd_b', deviceName: 'Mac B' }),
        }),
      ])
      expect(b.modeChanges()).toEqual([
        expect.objectContaining({
          viewerId: 'rd_b',
          mode: 'control',
          activeController: expect.objectContaining({ viewerId: 'rd_b', deviceName: 'Mac B' }),
        }),
      ])
      expect(c.modeChanges()).toEqual([
        expect.objectContaining({
          viewerId: 'rd_c',
          mode: 'view',
          activeController: expect.objectContaining({ viewerId: 'rd_b', deviceName: 'Mac B' }),
        }),
      ])
      expect(rpc.modeChanges()).toEqual([
        expect.objectContaining({
          viewerId: rpc.viewerId,
          mode: 'view',
          activeController: expect.objectContaining({ viewerId: 'rd_b', deviceName: 'Mac B' }),
        }),
      ])

      // Permission check: passive viewer rd_c requesting setMode control while rd_b holds control
      // must be denied without changing controller or emitting notifications.
      c.sendControl({ type: 'session.setMode', mode: 'control' })
      await settle()
      expect(h.service.getStatus().activeController?.viewerId).toBe('rd_b')
      expect(a.modeChanges()).toHaveLength(1)
      expect(b.modeChanges()).toHaveLength(1)
      expect(c.modeChanges()).toHaveLength(1)
      expect(rpc.modeChanges()).toHaveLength(1)

      // Permission check: only rd_b's input reaches the plugin; rd_a and rd_c inputs are dropped.
      const keyEvent = { kind: 'key', code: 'KeyX', action: 'press' } as const
      a.sendControl({ type: 'input', event: keyEvent })
      c.sendControl({ type: 'input', event: keyEvent })
      b.sendControl({ type: 'input', event: keyEvent })
      await settle()
      expect(
        h.bridge.viewerHandles.get('rd_a')!.sentControls.filter((m) => m.type === 'input'),
      ).toHaveLength(0)
      expect(
        h.bridge.viewerHandles.get('rd_c')!.sentControls.filter((m) => m.type === 'input'),
      ).toHaveLength(0)
      expect(
        h.bridge.viewerHandles.get('rd_b')!.sentControls.filter((m) => m.type === 'input'),
      ).toHaveLength(1)
    } finally {
      await h.service.dispose()
    }
  })

  it('notifies all connected viewers on release and on a new control grant when no controller exists', async () => {
    const h = await createMultiViewerHarness()
    try {
      const a = await h.connectDataLane('rd_a', 'dev-a', 'Mac A', 'control')
      const b = await h.connectDataLane('rd_b', 'dev-b', 'Mac B', 'control')
      const c = await h.connectDataLane('rd_c', 'dev-c', 'Mac C', 'view')
      const rpc = await h.connectRpc('dev-rpc', 'iPad RPC', 'view')

      // Table case 2a: rd_a releases control via setMode view.
      a.sendControl({ type: 'session.setMode', mode: 'view' })
      await settle()

      expect(a.modeChanges()).toEqual([
        expect.objectContaining({ viewerId: 'rd_a', mode: 'view', activeController: null }),
      ])
      expect(b.modeChanges()).toEqual([
        expect.objectContaining({ viewerId: 'rd_b', mode: 'view', activeController: null }),
      ])
      expect(c.modeChanges()).toEqual([
        expect.objectContaining({ viewerId: 'rd_c', mode: 'view', activeController: null }),
      ])
      expect(rpc.modeChanges()).toEqual([
        expect.objectContaining({ viewerId: rpc.viewerId, mode: 'view', activeController: null }),
      ])

      // Redundant release from a view-only viewer sends no duplicate notifications, and input from
      // the released viewer is strictly dropped.
      a.sendControl({ type: 'session.setMode', mode: 'view' })
      a.sendControl({
        type: 'input',
        event: { kind: 'key', code: 'KeyR', action: 'press' },
      })
      await settle()
      expect(
        h.bridge.viewerHandles.get('rd_a')!.sentControls.filter((m) => m.type === 'input'),
      ).toHaveLength(0)
      expect(a.modeChanges()).toHaveLength(1)
      expect(b.modeChanges()).toHaveLength(1)
      expect(c.modeChanges()).toHaveLength(1)
      expect(rpc.modeChanges()).toHaveLength(1)

      // Table case 2b: with no controller, rd_b requests control via setMode control.
      b.sendControl({ type: 'session.setMode', mode: 'control' })
      await settle()

      expect(a.modeChanges()).toHaveLength(2)
      expect(a.modeChanges()[1]).toMatchObject({
        viewerId: 'rd_a',
        mode: 'view',
        activeController: { viewerId: 'rd_b', deviceName: 'Mac B' },
      })
      expect(b.modeChanges()).toHaveLength(2)
      expect(b.modeChanges()[1]).toMatchObject({
        viewerId: 'rd_b',
        mode: 'control',
        activeController: { viewerId: 'rd_b', deviceName: 'Mac B' },
      })
      expect(c.modeChanges()).toHaveLength(2)
      expect(c.modeChanges()[1]).toMatchObject({
        viewerId: 'rd_c',
        mode: 'view',
        activeController: { viewerId: 'rd_b', deviceName: 'Mac B' },
      })
      expect(rpc.modeChanges()).toHaveLength(2)
      expect(rpc.modeChanges()[1]).toMatchObject({
        viewerId: rpc.viewerId,
        mode: 'view',
        activeController: { viewerId: 'rd_b', deviceName: 'Mac B' },
      })

      // Host-side read-only demotion notifies everyone, then a brand-new viewer opening with
      // mode: 'control' when no controller exists notifies existing viewers without duplicating
      // mode.changed to the newly opened viewer.
      await h.service.demoteActiveControllerToReadOnly()
      await settle()
      expect(a.modeChanges()).toHaveLength(3)
      expect(a.modeChanges()[2]).toMatchObject({ mode: 'view', activeController: null })
      expect(b.modeChanges()).toHaveLength(3)
      expect(b.modeChanges()[2]).toMatchObject({ mode: 'view', activeController: null })
      expect(c.modeChanges()).toHaveLength(3)
      expect(c.modeChanges()[2]).toMatchObject({ mode: 'view', activeController: null })
      expect(rpc.modeChanges()).toHaveLength(3)
      expect(rpc.modeChanges()[2]).toMatchObject({ mode: 'view', activeController: null })

      const d = await h.connectDataLane('rd_d', 'dev-d', 'Mac D', 'control')
      expect(d.controlMessages.find((m) => m.type === 'session.ready')).toMatchObject({
        viewerId: 'rd_d',
        mode: 'control',
        activeController: { viewerId: 'rd_d' },
      })
      expect(d.modeChanges()).toEqual([])
      expect(a.modeChanges()).toHaveLength(4)
      expect(a.modeChanges()[3]).toMatchObject({
        viewerId: 'rd_a',
        mode: 'view',
        activeController: { viewerId: 'rd_d' },
      })
      expect(b.modeChanges()).toHaveLength(4)
      expect(b.modeChanges()[3]).toMatchObject({
        viewerId: 'rd_b',
        mode: 'view',
        activeController: { viewerId: 'rd_d' },
      })
      expect(c.modeChanges()).toHaveLength(4)
      expect(c.modeChanges()[3]).toMatchObject({
        viewerId: 'rd_c',
        mode: 'view',
        activeController: { viewerId: 'rd_d' },
      })
      expect(rpc.modeChanges()).toHaveLength(4)
      expect(rpc.modeChanges()[3]).toMatchObject({
        viewerId: rpc.viewerId,
        mode: 'view',
        activeController: { viewerId: 'rd_d' },
      })
    } finally {
      await h.service.dispose()
    }
  })

  it('notifies remaining viewers on clean lane.close and abnormal controller disconnect, never the closed viewer', async () => {
    const h = await createMultiViewerHarness()
    try {
      const a = await h.connectDataLane('rd_a', 'dev-a', 'Mac A', 'control')
      const b = await h.connectDataLane('rd_b', 'dev-b', 'Mac B', 'control')
      const c = await h.connectDataLane('rd_c', 'dev-c', 'Mac C', 'view')
      const rpc = await h.connectRpc('dev-rpc', 'iPad RPC', 'view')

      // Table case 3: active controller rd_a disconnects cleanly via lane.close.
      a.sendLaneClose()
      await settle()

      expect(h.service.getStatus().activeController).toBeNull()
      expect(a.modeChanges()).toEqual([])
      expect(b.modeChanges()).toEqual([
        expect.objectContaining({ viewerId: 'rd_b', mode: 'view', activeController: null }),
      ])
      expect(c.modeChanges()).toEqual([
        expect.objectContaining({ viewerId: 'rd_c', mode: 'view', activeController: null }),
      ])
      expect(rpc.modeChanges()).toEqual([
        expect.objectContaining({ viewerId: rpc.viewerId, mode: 'view', activeController: null }),
      ])

      // Grant control to rd_b, then drop rd_b's transport abnormally (no lane.close).
      b.sendControl({ type: 'session.setMode', mode: 'control' })
      await settle()
      expect(a.modeChanges()).toEqual([])
      expect(b.modeChanges()).toHaveLength(2)
      expect(c.modeChanges()).toHaveLength(2)
      expect(rpc.modeChanges()).toHaveLength(2)

      const bChangesBeforeDrop = b.modeChanges().length
      b.dropAbnormally()
      await settle()

      expect(h.service.getStatus().activeController).toBeNull()
      expect(b.modeChanges()).toHaveLength(bChangesBeforeDrop)
      expect(a.modeChanges()).toEqual([])
      expect(c.modeChanges()).toHaveLength(3)
      expect(c.modeChanges()[2]).toMatchObject({
        viewerId: 'rd_c',
        mode: 'view',
        activeController: null,
      })
      expect(rpc.modeChanges()).toHaveLength(3)
      expect(rpc.modeChanges()[2]).toMatchObject({
        viewerId: rpc.viewerId,
        mode: 'view',
        activeController: null,
      })

      // Also verify abnormal disconnect of an RPC controller notifies remaining Data Lane viewers.
      await rpc.pair.rpc('remoteDesktop.setMode', { viewerId: rpc.viewerId, mode: 'control' })
      await settle()
      expect(c.modeChanges()).toHaveLength(4)
      expect(c.modeChanges()[3]).toMatchObject({
        viewerId: 'rd_c',
        mode: 'view',
        activeController: { viewerId: rpc.viewerId },
      })

      const rpcChangesBeforeDrop = rpc.modeChanges().length
      rpc.pair.client.close()
      await settle()

      expect(h.service.getStatus().activeController).toBeNull()
      expect(rpc.modeChanges()).toHaveLength(rpcChangesBeforeDrop)
      expect(b.modeChanges()).toHaveLength(bChangesBeforeDrop)
      expect(a.modeChanges()).toEqual([])
      expect(c.modeChanges()).toHaveLength(5)
      expect(c.modeChanges()[4]).toMatchObject({
        viewerId: 'rd_c',
        mode: 'view',
        activeController: null,
      })
    } finally {
      await h.service.dispose()
    }
  })
})

describe('Data Lane initial packet ordering (#11615)', () => {
  function createMockMuxStream(id: number, target: LaneTarget) {
    const dataListeners = new Set<(chunk: Uint8Array) => void>()
    const endListeners = new Set<() => void>()
    const closeListeners = new Set<(err?: PortError) => void>()
    const written: Uint8Array[] = []
    let resolveDone!: () => void
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    const stream: MuxStream = {
      id,
      target,
      sendCredit: 262_144,
      receiveWindow: 262_144,
      localEnded: false,
      remoteEnded: false,
      closed: false,
      done,
      write: async (data: Uint8Array) => {
        written.push(new Uint8Array(data))
      },
      end: async () => {
        for (const l of [...endListeners]) l()
      },
      cancel: async () => {
        ;(stream as { closed: boolean }).closed = true
        resolveDone()
        for (const l of [...closeListeners]) l()
      },
      consume: () => {},
      grantCredit: () => {},
      onData: (l) => {
        dataListeners.add(l)
        return () => dataListeners.delete(l)
      },
      onEnd: (l) => {
        endListeners.add(l)
        return () => endListeners.delete(l)
      },
      onClose: (l) => {
        closeListeners.add(l)
        return () => closeListeners.delete(l)
      },
    }
    return { stream, written }
  }

  it('delivers initial session.ready on rd/control and cached avcC before first video frame on rd/video via handleIncomingLaneRequest', async () => {
    const bridge = new MockPluginBridge()
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => ({ ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }),
      program: '/mock/bin',
      bridge,
    })

    const router = new DataLaneRouter()
    const offLane = service.registerDataLane(router)
    const device: PairedDevice = {
      id: '99999999999999999999999999999999',
      publicKey: '',
      name: 'Direct Viewer',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
      addedAt: 0,
      lastConnectedAt: Date.now(),
      account: null,
    }

    const ctrlTarget: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_ID,
      channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
    }
    const vidTarget: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_ID,
      channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
    }
    const ctrlMock = createMockMuxStream(10, ctrlTarget)
    const vidMock = createMockMuxStream(11, vidTarget)

    try {
      await router.dispatch({
        streamId: 10,
        device,
        via: 'direct',
        acceptVia: 'p2p',
        viaMainRelay: false,
        viaOfficialRelay: false,
        bufferedBytes: () => 0,
        target: ctrlTarget,
        meta: { viewerId: 'rd_init_1', mode: 'control', codec: 'h264' },
        initWindow: 262_144,
        accept: () => ctrlMock.stream,
        reject: (err) => {
          throw new Error(`Unexpected rd/control reject: ${err?.message ?? 'unknown'}`)
        },
      })
      await Promise.resolve()

      // Even without the plugin emitting a separate session.ready, the initial session.ready must
      // arrive on acceptedStream as the very first control message.
      const ctrlDecoder = new RemoteDesktopControlDecoder()
      const controls: RemoteDesktopHostToViewerControl[] = []
      for (const chunk of ctrlMock.written) {
        const dec = ctrlDecoder.push(chunk)
        expect(dec.ok).toBe(true)
        if (dec.ok) controls.push(...(dec.messages as RemoteDesktopHostToViewerControl[]))
      }
      expect(controls.length).toBeGreaterThanOrEqual(1)
      expect(controls[0]).toMatchObject({
        type: 'session.ready',
        viewerId: 'rd_init_1',
        mode: 'control',
      })

      // Cache an avcC decoder config packet before rd/video attaches.
      const handle = bridge.viewerHandles.get('rd_init_1')!
      handle.emitVideo(
        encodeRemoteDesktopVideoFrame({
          kind: 'config',
          displayIndex: 0,
          cursorIncluded: false,
          hardwareEncoded: true,
          seq: 1,
          timestampUs: 0,
          width: 2560,
          height: 1440,
          payload: new Uint8Array([0x01, 0x64, 0x00, 0x33]),
        }),
      )

      await router.dispatch({
        streamId: 11,
        device,
        via: 'direct',
        acceptVia: 'p2p',
        viaMainRelay: false,
        viaOfficialRelay: false,
        bufferedBytes: () => 0,
        target: vidTarget,
        meta: { viewerId: 'rd_init_1' },
        initWindow: 1_048_576,
        accept: () => vidMock.stream,
        reject: (err) => {
          throw new Error(`Unexpected rd/video reject: ${err?.message ?? 'unknown'}`)
        },
      })

      // Emit the first live frame immediately after rd/video is accepted.
      handle.emitVideo(
        encodeRemoteDesktopVideoFrame({
          kind: 'key',
          displayIndex: 0,
          cursorIncluded: false,
          hardwareEncoded: true,
          seq: 2,
          timestampUs: 16_667,
          width: 2560,
          height: 1440,
          payload: new Uint8Array([0x65, 0x88, 0x80]),
        }),
      )
      await Promise.resolve()

      const vidDecoder = new RemoteDesktopVideoStreamDecoder()
      const packets: RemoteDesktopVideoPacket[] = []
      for (const chunk of vidMock.written) {
        const dec = vidDecoder.push(chunk)
        expect(dec.ok).toBe(true)
        if (dec.ok) packets.push(...dec.packets)
      }
      expect(packets.map((p) => [p.kind, p.seq])).toEqual([
        ['config', 1],
        ['key', 2],
      ])
    } finally {
      offLane()
      await service.dispose()
    }
  })

  it('sends lane.ack before initial session.ready and cached avcC on connectDataLanePort', async () => {
    const bridge = new MockPluginBridge()
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => ({ ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }),
      program: '/mock/bin',
      bridge,
    })

    const makePort = () => {
      const sent: RemoteDesktopLanePortMessage[] = []
      let closed = false
      const closeListeners = new Set<() => void>()
      const port: PortChannel<RemoteDesktopLanePortMessage> = {
        send: (msg) => {
          if (!closed) sent.push(msg)
        },
        onMessage: () => {},
        onClose: (l) => {
          closeListeners.add(l)
        },
        close: () => {
          if (closed) return
          closed = true
          for (const l of closeListeners) l()
        },
      }
      return { port, sent }
    }

    try {
      const ctrl = makePort()
      service.connectDataLanePort(
        { deviceId: 'dev-port-1', deviceName: 'Port Viewer', via: 'p2p', role: 'owner' },
        REMOTE_DESKTOP_CONTROL_CHANNEL,
        { viewerId: 'rd_port_order', mode: 'control', codec: 'h264' },
        ctrl.port,
      )
      await new Promise((r) => setTimeout(r, 15))

      expect(ctrl.sent.length).toBeGreaterThanOrEqual(2)
      expect(ctrl.sent[0]).toEqual({ type: 'lane.ack', ok: true })
      expect(ctrl.sent[1]?.type).toBe('lane.data')
      const ctrlDecoder = new RemoteDesktopControlDecoder()
      const firstData = ctrl.sent[1] as Extract<RemoteDesktopLanePortMessage, { type: 'lane.data' }>
      const decoded = ctrlDecoder.push(firstData.data)
      expect(decoded.ok).toBe(true)
      if (decoded.ok) {
        expect((decoded.messages[0] as RemoteDesktopHostToViewerControl).type).toBe('session.ready')
      }

      const handle = bridge.viewerHandles.get('rd_port_order')!
      handle.emitVideo(
        encodeRemoteDesktopVideoFrame({
          kind: 'config',
          displayIndex: 0,
          cursorIncluded: false,
          hardwareEncoded: true,
          seq: 1,
          timestampUs: 0,
          width: 2560,
          height: 1440,
          payload: new Uint8Array([0x01, 0x64, 0x00, 0x33]),
        }),
      )

      const vid = makePort()
      service.connectDataLanePort(
        { deviceId: 'dev-port-1', deviceName: 'Port Viewer', via: 'p2p', role: 'owner' },
        REMOTE_DESKTOP_VIDEO_CHANNEL,
        { viewerId: 'rd_port_order' },
        vid.port,
      )
      await new Promise((r) => setTimeout(r, 15))

      expect(vid.sent.length).toBeGreaterThanOrEqual(2)
      expect(vid.sent[0]).toEqual({ type: 'lane.ack', ok: true })
      expect(vid.sent[1]?.type).toBe('lane.data')
    } finally {
      await service.dispose()
    }
  })
})

describe('promoteToController ownership re-checks (#11617)', () => {
  it('does not send control mode or broadcast when superseded by another viewer during demotion', async () => {
    const bridge = new MockPluginBridge()
    let releaseADemotion!: () => void
    let aDemotionReached!: () => void
    const aDemotionGate = new Promise<void>((r) => {
      releaseADemotion = r
    })
    const aDemotionStarted = new Promise<void>((r) => {
      aDemotionReached = r
    })

    const origOpen = bridge.openViewerStreams.bind(bridge)
    bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      const origSend = handle.sendControl
      handle.sendControl = async (msg) => {
        if (params.viewerId === openAId && msg.type === 'session.setMode' && msg.mode === 'view') {
          aDemotionReached()
          await aDemotionGate
        }
        return origSend(msg)
      }
      return handle
    }

    let openAId = ''
    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => ({ ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }),
      program: '/mock/bin',
      bridge,
    })

    try {
      const pA = createMemoryPortPair()
      const pB = createMemoryPortPair()
      const pC = createMemoryPortPair()
      service.connectRemotePort(
        { deviceId: 'dev-a', deviceName: 'Mac A', via: 'direct', role: 'owner' },
        pA.host,
      )
      service.connectRemotePort(
        { deviceId: 'dev-b', deviceName: 'Mac B', via: 'direct', role: 'owner' },
        pB.host,
      )
      service.connectRemotePort(
        { deviceId: 'dev-c', deviceName: 'Mac C', via: 'direct', role: 'owner' },
        pC.host,
      )

      const openA = (await pA.rpc('remoteDesktop.open', { mode: 'control' })) as {
        viewerId: string
      }
      openAId = openA.viewerId
      const openB = (await pB.rpc('remoteDesktop.open', { mode: 'view' })) as { viewerId: string }
      const openC = (await pC.rpc('remoteDesktop.open', { mode: 'view' })) as { viewerId: string }

      // B starts takeOver and suspends while demoting A.
      const takeOverB = pB.rpc('remoteDesktop.takeOver', { viewerId: openB.viewerId })
      await aDemotionStarted

      // While B is waiting on A's demotion, C takes over cleanly.
      const takeOverC = (await pC.rpc('remoteDesktop.takeOver', { viewerId: openC.viewerId })) as {
        mode: string
        activeController: { viewerId: string } | null
      }
      expect(takeOverC).toMatchObject({
        mode: 'control',
        activeController: { viewerId: openC.viewerId },
      })

      const cModeEventsBeforeResume = pC.clientEvents.filter(
        (e) => e.type === 'remoteDesktop.modeChanged',
      ).length
      const cStatusEventsBeforeResume = pC.clientEvents.filter(
        (e) => e.type === 'remoteDesktop.status',
      ).length

      // Resume B's suspended promotion: B lost control to C and must not send control or broadcast.
      releaseADemotion()
      const resultB = (await takeOverB) as {
        mode: string
        activeController: { viewerId: string } | null
      }
      expect(resultB).toMatchObject({
        mode: 'view',
        activeController: { viewerId: openC.viewerId },
      })

      const handleB = bridge.viewerHandles.get(openB.viewerId)!
      expect(
        handleB.sentControls.some((m) => m.type === 'session.setMode' && m.mode === 'control'),
      ).toBe(false)
      expect(service.getStatus().activeController?.viewerId).toBe(openC.viewerId)
      expect(pC.clientEvents.filter((e) => e.type === 'remoteDesktop.modeChanged').length).toBe(
        cModeEventsBeforeResume,
      )
      expect(pC.clientEvents.filter((e) => e.type === 'remoteDesktop.status').length).toBe(
        cStatusEventsBeforeResume,
      )
    } finally {
      await service.dispose()
    }
  })

  it('does not send control mode or broadcast when the promoting viewer closes or loses control after an await', async () => {
    const bridge = new MockPluginBridge()
    let releaseADemotion!: () => void
    let aDemotionReached!: () => void
    const aDemotionGate = new Promise<void>((r) => {
      releaseADemotion = r
    })
    const aDemotionStarted = new Promise<void>((r) => {
      aDemotionReached = r
    })
    let releasePause!: () => void
    let pauseReached!: () => void
    let holdPause = false
    const pauseGate = new Promise<void>((r) => {
      releasePause = r
    })
    const pauseStarted = new Promise<void>((r) => {
      pauseReached = r
    })

    let openAId = ''
    const origOpen = bridge.openViewerStreams.bind(bridge)
    bridge.openViewerStreams = async (params) => {
      const handle = (await origOpen(params)) as MockViewerHandle
      const origSend = handle.sendControl
      handle.sendControl = async (msg) => {
        if (params.viewerId === openAId && msg.type === 'session.setMode' && msg.mode === 'view') {
          aDemotionReached()
          await aDemotionGate
        }
        return origSend(msg)
      }
      return handle
    }

    const service = new RemoteDesktopHostService({
      supported: true,
      platform: 'darwin',
      getSettings: () => ({ ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: true }),
      program: '/mock/bin',
      getComputerHold: () =>
        holdPause
          ? {
              sessionId: 'sess-1',
              agentId: 'claude-code',
              agentName: 'Agent',
              app: 'Terminal',
              appPath: null,
              window: null,
              control: 'agent',
              act: null,
            }
          : null,
      pauseComputerUse: async () => {
        if (!holdPause) return
        pauseReached()
        await pauseGate
      },
      bridge,
    })

    try {
      const pA = createMemoryPortPair()
      const pB = createMemoryPortPair()
      const pC = createMemoryPortPair()
      service.connectRemotePort(
        { deviceId: 'dev-a', deviceName: 'Mac A', via: 'direct', role: 'owner' },
        pA.host,
      )
      service.connectRemotePort(
        { deviceId: 'dev-b', deviceName: 'Mac B', via: 'direct', role: 'owner' },
        pB.host,
      )
      service.connectRemotePort(
        { deviceId: 'dev-c', deviceName: 'Mac C', via: 'direct', role: 'owner' },
        pC.host,
      )

      const openA = (await pA.rpc('remoteDesktop.open', { mode: 'control' })) as {
        viewerId: string
      }
      openAId = openA.viewerId
      const openB = (await pB.rpc('remoteDesktop.open', { mode: 'view' })) as { viewerId: string }
      const openC = (await pC.rpc('remoteDesktop.open', { mode: 'view' })) as { viewerId: string }

      // Case 1: B closes while awaiting A's demotion.
      const takeOverB = pB.rpc('remoteDesktop.takeOver', { viewerId: openB.viewerId })
      await aDemotionStarted
      await pB.rpc('remoteDesktop.close', { viewerId: openB.viewerId })
      const aStatusBeforeResume = pA.clientEvents.filter(
        (e) => e.type === 'remoteDesktop.status',
      ).length

      releaseADemotion()
      await takeOverB

      const handleB = bridge.viewerHandles.get(openB.viewerId)!
      expect(
        handleB.sentControls.some((m) => m.type === 'session.setMode' && m.mode === 'control'),
      ).toBe(false)
      expect(service.getStatus().activeController).toBeNull()
      expect(pA.clientEvents.filter((e) => e.type === 'remoteDesktop.status').length).toBe(
        aStatusBeforeResume,
      )

      // Case 2: C starts promotion and suspends inside pauseComputerUse while A takes over.
      holdPause = true
      const takeOverC = pC.rpc('remoteDesktop.takeOver', { viewerId: openC.viewerId })
      await pauseStarted
      holdPause = false
      await pA.rpc('remoteDesktop.takeOver', { viewerId: openA.viewerId })

      const aStatusAfterTakeOver = pA.clientEvents.filter(
        (e) => e.type === 'remoteDesktop.status',
      ).length
      releasePause()
      const resultC = (await takeOverC) as {
        mode: string
        activeController: { viewerId: string } | null
      }
      expect(resultC).toMatchObject({
        mode: 'view',
        activeController: { viewerId: openA.viewerId },
      })
      expect(service.getStatus().activeController?.viewerId).toBe(openA.viewerId)
      expect(pA.clientEvents.filter((e) => e.type === 'remoteDesktop.status').length).toBe(
        aStatusAfterTakeOver,
      )
    } finally {
      await service.dispose()
    }
  })
})
