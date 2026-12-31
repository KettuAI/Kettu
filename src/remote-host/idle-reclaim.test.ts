import { Socket } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { DeviceRemoteDesktop } from './device-remote-desktop'
import { bytesSource } from './downloads'
import { LinkRequests } from './link-requests'
import {
  ControlDownloads,
  ControlUploadCounts,
  DeviceControlActivity,
  RemoteHostIdleReclaimer,
} from './idle-reclaim'

function fixture(gc: (() => void) | null = vi.fn(), isBusy?: () => boolean) {
  const clock = { now: 0, busy: false }
  const warn = vi.fn()
  let pending: { at: number; run: () => void } | null = null
  const refresh = vi.fn()
  const createTimer = vi.fn((run: () => void, delay: number) => {
    pending = { at: clock.now + delay, run }
    return {
      refresh,
      cancel: (): void => {
        pending = null
      },
    }
  })
  const idle = new RemoteHostIdleReclaimer({
    isBusy: () => clock.busy || isBusy?.() === true,
    now: () => clock.now,
    createTimer,
    gc,
    warn,
  })
  const advance = (ms: number): void => {
    clock.now += ms
    if (!pending || pending.at > clock.now) return
    const { run } = pending
    pending = null
    run()
  }
  return { idle, clock, advance, gc, warn, refresh, createTimer, armed: () => pending !== null }
}

describe('background control lane', () => {
  function background() {
    const socket = new Socket()
    const isBusy = (): boolean => activity.isBusy(false, uploads.of('device'))
    const timer = fixture(vi.fn(), isBusy)
    const activity = new DeviceControlActivity(timer.idle.noteActivity, () => socket)
    const uploads = new ControlUploadCounts(2, undefined, timer.idle.noteActivity)
    const downloads = new ControlDownloads(activity, {
      channel: { send: async () => {} },
      transport: { buffered: () => 0, drained: async () => {} },
      send: vi.fn(),
      failed: vi.fn(),
    })
    const begin = {
      request: () => {
        activity.startRequest(1, { method: 'media.read', decryptedAt: 0 })
        return () => activity.finishRequest(1)
      },
      download: () => {
        const { stream, finished } = downloads.open(bytesSource(new Uint8Array(1)))
        return () => {
          downloads.start(stream)
          return finished
        }
      },
      forward: () => {
        activity.connect('127.0.0.1', 8080)
        return () => socket.emit('close')
      },
      upload: () => {
        uploads.take('device')
        return () => uploads.release('device')
      },
    }
    return { ...timer, begin, socket, isBusy }
  }

  it.each(['request', 'download', 'forward', 'upload'] as const)(
    'defers GC until %s ends',
    async (kind) => {
      const { idle, advance, gc, begin, isBusy } = background()
      const finish = begin[kind]()
      expect(isBusy()).toBe(true)
      idle.schedule()
      advance(60_000)
      expect(gc).not.toHaveBeenCalled()
      advance(15_000)
      await finish()
      expect(isBusy()).toBe(false)
      advance(59_999)
      expect(gc).not.toHaveBeenCalled()
      advance(1)
      expect(gc).toHaveBeenCalledOnce()
    },
  )

  it('keeps a streamed response busy after its header and a forward until full close', async () => {
    const { begin, socket, isBusy, advance, gc, armed } = background()
    const answer = begin.request()
    const finish = begin.download()
    answer()
    expect(isBusy()).toBe(true)
    const close = begin.forward()
    socket.emit('end')
    await finish()
    expect(isBusy()).toBe(true)
    expect(armed()).toBe(false)
    close()
    expect(isBusy()).toBe(false)
    advance(60_000)
    expect(gc).toHaveBeenCalledOnce()
  })
})

describe('client control lane', () => {
  function client() {
    const forwards = { hasActive: vi.fn(() => false) }
    const isBusy = (): boolean => requests.hasExternalWork(forwards)
    const timer = fixture(vi.fn(), isBusy)
    const requests = new LinkRequests({
      toMain: timer.idle.noteActivity,
      nextStream: () => 1,
      log: vi.fn(),
    })
    requests.attach(
      {
        send: vi.fn(),
        sendBytes: async () => {},
        buffered: () => 0,
        drained: async () => {},
        bytes: true,
      },
      0,
    )
    timer.idle.schedule()
    return { ...timer, requests, forwards, isBusy }
  }

  it('keeps MainPort requests busy across the handoff to a streamed answer', () => {
    const { requests, isBusy, advance, gc } = client()
    requests.request({ type: 'request', id: 31, method: 'sessions.list', params: {} })
    expect(isBusy()).toBe(true)
    advance(60_000)
    requests.received({ type: 'response.stream', id: 1, stream: 2, size: 2 })
    expect(requests.waiting).toBe(0)
    expect(isBusy()).toBe(true)
    advance(60_000)
    expect(gc).not.toHaveBeenCalled()
    requests.bytes(2, new TextEncoder().encode('[]'))
    requests.received({ type: 'stream.end', stream: 2 })
    expect(isBusy()).toBe(false)
    advance(60_000)
    expect(gc).toHaveBeenCalledOnce()
  })

  it('guards binary field downloads until cancellation and ignores internal probes', async () => {
    const { requests, isBusy } = client()
    const probe = requests.call('sessions.list', {})
    expect(isBusy()).toBe(false)
    requests.received({ type: 'response', id: 1, result: [] })
    await probe
    requests.request({ type: 'request', id: 5, method: 'file.read', params: {} })
    requests.received({ type: 'response', id: 2, result: { bytes: { $stream: 2, size: 10 } } })
    expect(isBusy()).toBe(true)
    requests.received({
      type: 'stream.cancel',
      stream: 2,
      error: { code: 'cancelled', message: 'cancelled' },
    })
    expect(isBusy()).toBe(false)
  })

  it('defers a sweep while a browser forward is active', () => {
    const { forwards, advance, gc } = client()
    forwards.hasActive.mockReturnValue(true)
    advance(60_000)
    expect(gc).not.toHaveBeenCalled()
    forwards.hasActive.mockReturnValue(false)
    advance(60_000)
    expect(gc).toHaveBeenCalledOnce()
  })
})

describe('reusable desktop RPC port', () => {
  function desktopHost() {
    const ports: DeviceRemoteDesktop[] = []
    const timer = fixture(vi.fn(), () => ports.some((port) => port.isBusy()))
    return { ports, timer }
  }

  async function desktopPort({ ports, timer } = desktopHost()) {
    const receive = Promise.withResolvers<(message: unknown) => void>()
    const port = { send: vi.fn(), onMessage: receive.resolve, onClose: vi.fn(), close: vi.fn() }
    const desktop = new DeviceRemoteDesktop({
      device: { id: 'device', name: 'Device' },
      via: () => 'direct',
      open: async () => port,
      send: vi.fn(),
      log: vi.fn(),
      noteActivity: timer.idle.noteActivity,
    })
    ports.push(desktop)
    desktop.request({ type: 'request', id: 1, method: 'remoteDesktop.status' })
    return { ...timer, desktop, port, reply: await receive.promise }
  }

  it('reclaims after status returns without closing the reusable port', async () => {
    const { idle, desktop, port, reply, advance, gc } = await desktopPort()
    idle.schedule()
    advance(60_000)
    expect(gc).not.toHaveBeenCalled()
    advance(10_000)
    reply({ type: 'response', id: 1, result: { viewerCount: 2 } })
    expect(desktop.isBusy()).toBe(false)
    advance(59_999)
    expect(gc).not.toHaveBeenCalled()
    advance(1)
    expect(gc).toHaveBeenCalledOnce()
    expect(port.close).not.toHaveBeenCalled()
  })

  it('reclaims when another port of the same device closes the viewer without a closed event', async () => {
    const host = desktopHost()
    const a = await desktopPort(host)
    const b = await desktopPort(host)
    for (const port of [a, b]) port.reply({ type: 'response', id: 1, result: {} })
    a.desktop.request({ type: 'request', id: 2, method: 'remoteDesktop.open' })
    a.reply({ type: 'response', id: 2, result: { viewerId: 'shared' } })
    expect(a.desktop.isBusy()).toBe(true)
    host.timer.advance(60_000)
    expect(host.timer.gc).not.toHaveBeenCalled()
    host.timer.advance(10_000)
    b.desktop.request({
      type: 'request',
      id: 2,
      method: 'remoteDesktop.close',
      params: { viewerId: 'shared' },
    })
    b.reply({ type: 'response', id: 2, result: { ok: true } })
    expect(a.desktop.isBusy()).toBe(false)
    expect(b.desktop.isBusy()).toBe(false)
    host.timer.advance(59_999)
    expect(host.timer.gc).not.toHaveBeenCalled()
    host.timer.advance(1)
    expect(host.timer.gc).toHaveBeenCalledOnce()
  })

  it('tracks viewers until explicit close, host closure or port loss', async () => {
    const { desktop, port, reply, advance, gc } = await desktopPort()
    reply({ type: 'response', id: 1, result: {} })
    for (const id of [2, 3, 4]) {
      desktop.request({ type: 'request', id, method: 'remoteDesktop.open' })
      reply({ type: 'response', id, result: { viewerId: String(id) } })
    }
    advance(60_000)
    expect(gc).not.toHaveBeenCalled()
    desktop.request({
      type: 'request',
      id: 5,
      method: 'remoteDesktop.close',
      params: { viewerId: '2' },
    })
    reply({ type: 'response', id: 5, result: { ok: true } })
    reply({ type: 'event', event: { type: 'remoteDesktop.closed', viewerId: '3' } })
    expect(desktop.isBusy()).toBe(true)
    reply({ type: 'event', event: { type: 'remoteDesktop.closed', viewerId: '4' } })
    expect(desktop.isBusy()).toBe(false)
    desktop.request({ type: 'request', id: 6, method: 'remoteDesktop.open' })
    reply({ type: 'response', id: 6, result: { viewerId: '6' } })
    port.onClose.mock.calls[0]![0]()
    expect(desktop.isBusy()).toBe(false)
    advance(60_000)
    expect(gc).toHaveBeenCalledOnce()
  })
})

describe('RemoteHostIdleReclaimer', () => {
  it('only rearms at expiry for the remaining quiet time, never per event', () => {
    const { idle, advance, gc, createTimer, refresh, armed } = fixture()
    idle.noteActivity()
    for (let i = 0; i < 10_000; i++) {
      advance(1)
      idle.noteActivity()
    }
    expect(refresh.mock.calls.length).toBe(0)
    expect(createTimer).toHaveBeenCalledTimes(1)
    advance(50_000)
    expect(createTimer).toHaveBeenLastCalledWith(expect.any(Function), 10_000)
    advance(9_999)
    expect(gc).not.toHaveBeenCalled()
    advance(1)
    expect(gc).toHaveBeenCalledTimes(1)
    expect(armed()).toBe(false)
  })

  it('retries while busy even without another activity notification', () => {
    const { idle, advance, clock, gc } = fixture()
    idle.schedule()
    clock.busy = true
    advance(60_000)
    advance(60_000)
    expect(gc).not.toHaveBeenCalled()
    clock.busy = false
    advance(60_000)
    expect(gc).toHaveBeenCalledTimes(1)
  })

  it('waits for all concurrent work, including rejection, before starting the idle window', async () => {
    const { idle, advance, gc } = fixture()
    const work = Promise.withResolvers<void>()
    const tracked = idle.track(work.promise)
    await expect(idle.track(Promise.reject(new Error('aborted')))).rejects.toThrow('aborted')
    advance(60_000)
    expect(gc).not.toHaveBeenCalled()
    advance(1)
    work.resolve()
    await tracked
    advance(59_999)
    expect(gc).not.toHaveBeenCalled()
    advance(1)
    expect(gc).toHaveBeenCalledTimes(1)
  })

  it('counts each desktop port once even when peer closure triggers local cleanup', () => {
    const { idle, advance, gc } = fixture()
    const onClose = vi.fn<(listener: () => void) => void>()
    const port = { send: vi.fn(), onMessage: vi.fn(), close: vi.fn(), onClose }
    const viewer = idle.trackBinaryViewer(port)
    const other = idle.trackBinaryViewer(port)
    viewer.onClose(() => viewer.close())
    onClose.mock.calls[0]![0]()
    idle.schedule()
    advance(60_000)
    expect(gc).not.toHaveBeenCalled()
    other.close()
    advance(60_000)
    expect(gc).toHaveBeenCalledTimes(1)
  })

  it('allows 100 ms but permanently disables GC after a longer pause', () => {
    const gc = vi.fn(() => {
      clock.now += pause
    })
    let pause = 100
    const { idle, clock, advance, warn, armed } = fixture(gc)
    idle.schedule()
    advance(60_000)
    expect(warn).not.toHaveBeenCalled()
    pause = 101
    idle.noteActivity()
    advance(60_000)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('101 ms'))
    idle.noteActivity()
    expect(armed()).toBe(false)
    expect(gc).toHaveBeenCalledTimes(2)
  })

  it('warns once and disables further sweeps if GC throws', () => {
    const { idle, advance, warn, armed } = fixture(() => {
      throw new Error('sweep failed')
    })
    idle.schedule()
    advance(60_000)
    idle.schedule()
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('sweep failed'))
    expect(armed()).toBe(false)
  })

  it('cancels the timer and ignores late completions after stop', async () => {
    const { idle, armed } = fixture()
    idle.schedule()
    const work = idle.track(Promise.resolve())
    idle.stop()
    expect(armed()).toBe(false)
    await work
    idle.noteActivity()
    expect(armed()).toBe(false)
  })

  it('does not arm a timer without exposed GC', () => {
    const { idle, createTimer } = fixture(null)
    idle.schedule()
    idle.noteActivity()
    expect(createTimer).not.toHaveBeenCalled()
  })
})
