import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type MockContextState = AudioContextState | 'interrupted'

interface MockSource {
  buffer: AudioBuffer | null
  onended: (() => void) | null
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
}

class FakeAudioContext {
  state: MockContextState = 'running'
  destination = {} as AudioDestinationNode
  sources: MockSource[] = []
  stateListeners = new Set<() => void>()
  resumeImpl: () => Promise<void> = async () => {
    this.state = 'running'
  }
  decodeImpl: (buf: ArrayBuffer) => Promise<AudioBuffer> = async () =>
    ({ duration: 0.2, sampleRate: 44_100 }) as AudioBuffer

  resume = vi.fn(() => this.resumeImpl())
  decodeAudioData = vi.fn((buf: ArrayBuffer) => this.decodeImpl(buf))

  createBuffer(_channels: number, length: number, sampleRate: number): AudioBuffer {
    return {
      duration: length / sampleRate,
      sampleRate,
      copyToChannel: vi.fn(),
    } as unknown as AudioBuffer
  }

  createBufferSource(): AudioBufferSourceNode {
    const source: MockSource = {
      buffer: null,
      onended: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }
    this.sources.push(source)
    return source as unknown as AudioBufferSourceNode
  }

  addEventListener = vi.fn((type: string, listener: () => void) => {
    if (type === 'statechange') this.stateListeners.add(listener)
  })

  removeEventListener = vi.fn((type: string, listener: () => void) => {
    if (type === 'statechange') this.stateListeners.delete(listener)
  })

  emitStateChange(next: MockContextState): void {
    this.state = next
    for (const listener of [...this.stateListeners]) listener()
  }
}

describe('web notification sound interruption handling', () => {
  let ctx: FakeAudioContext

  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    ctx = new FakeAudioContext()
    vi.stubGlobal('window', {
      AudioContext: vi.fn(function AudioContextCtor() {
        return ctx
      }),
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('skips playback when an interrupted AudioContext does not resume promptly, then recovers once running', async () => {
    let finishResume: (() => void) | null = null
    ctx.state = 'interrupted'
    ctx.resumeImpl = () =>
      new Promise<void>((resolve) => {
        finishResume = () => {
          ctx.state = 'running'
          resolve()
        }
      })

    const { playWebNotificationSound } = await import('@renderer/lib/notification-sound')

    const first = playWebNotificationSound('glass')
    await vi.advanceTimersByTimeAsync(150)
    await expect(first).resolves.toBe(false)
    expect(ctx.resume).toHaveBeenCalledTimes(1)
    expect(ctx.sources).toHaveLength(0)

    // Resuming later after the interruption ends must NOT play the skipped notification.
    finishResume!()
    await vi.advanceTimersByTimeAsync(100)
    expect(ctx.sources).toHaveLength(0)

    // Subsequent notifications play normally once the context can run again.
    const second = playWebNotificationSound('pop')
    await vi.advanceTimersByTimeAsync(0)
    expect(ctx.sources).toHaveLength(1)
    expect(ctx.sources[0]!.start).toHaveBeenCalledTimes(1)
    ctx.sources[0]!.onended?.()
    await expect(second).resolves.toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(ctx.stateListeners.size).toBe(0)
  })

  it('settles playWebAudioBytes false when interrupted so theme-to-builtin fallback never hangs', async () => {
    ctx.state = 'interrupted'
    ctx.resumeImpl = () => new Promise<void>(() => {})

    const { playWebAudioBytes, playWebNotificationSound } = await import(
      '@renderer/lib/notification-sound'
    )

    const fallbackChain = (async () => {
      const custom = await playWebAudioBytes(new Uint8Array([1, 2, 3]))
      return custom ? true : playWebNotificationSound('glass')
    })()

    await vi.advanceTimersByTimeAsync(300)
    await expect(fallbackChain).resolves.toBe(false)
    expect(ctx.decodeAudioData).not.toHaveBeenCalled()
    expect(ctx.sources).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('falls back from failed theme audio to built-in sound when context is running', async () => {
    ctx.decodeImpl = async () => {
      throw new Error('decode failed')
    }
    const { playWebAudioBytes, playWebNotificationSound } = await import(
      '@renderer/lib/notification-sound'
    )

    const playedCustom = await playWebAudioBytes(new Uint8Array([1, 2, 3]))
    expect(playedCustom).toBe(false)

    const fallback = playWebNotificationSound('pop')
    await vi.advanceTimersByTimeAsync(0)
    expect(ctx.sources).toHaveLength(1)
    ctx.sources[0]!.onended?.()
    await expect(fallback).resolves.toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(ctx.stateListeners.size).toBe(0)
  })

  it('stops remaining audio and settles via timer when onended never arrives after interruption', async () => {
    const { playWebNotificationSound } = await import('@renderer/lib/notification-sound')

    const play = playWebNotificationSound('pop') // 155ms duration
    await vi.advanceTimersByTimeAsync(0)
    expect(ctx.sources).toHaveLength(1)
    const source = ctx.sources[0]!
    expect(source.start).toHaveBeenCalledTimes(1)

    // Still playing shortly after start.
    await vi.advanceTimersByTimeAsync(100)
    expect(source.stop).not.toHaveBeenCalled()

    // Once past duration + margin without onended, stop the source and settle false.
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(play).resolves.toBe(false)
    expect(source.stop).toHaveBeenCalledTimes(1)
    expect(source.disconnect).toHaveBeenCalledTimes(1)
    expect(source.onended).toBeNull()
    expect(ctx.stateListeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops remaining audio immediately when AudioContext state leaves running mid-playback', async () => {
    const { playWebAudioBytes } = await import('@renderer/lib/notification-sound')

    const play = playWebAudioBytes(new Uint8Array([1, 2, 3]))
    await vi.advanceTimersByTimeAsync(0)
    expect(ctx.sources).toHaveLength(1)
    const source = ctx.sources[0]!

    ctx.emitStateChange('interrupted')
    await expect(play).resolves.toBe(false)
    expect(source.stop).toHaveBeenCalledTimes(1)
    expect(source.disconnect).toHaveBeenCalledTimes(1)
    expect(source.onended).toBeNull()
    expect(ctx.stateListeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cleans up timers and listeners when superseded by a newer sound or explicit stop', async () => {
    const { playWebNotificationSound, stopWebNotificationSound } = await import(
      '@renderer/lib/notification-sound'
    )

    const first = playWebNotificationSound('glass')
    await vi.advanceTimersByTimeAsync(0)
    const firstSource = ctx.sources[0]!

    const second = playWebNotificationSound('tink')
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toBe(true)
    expect(firstSource.stop).toHaveBeenCalledTimes(1)
    expect(firstSource.disconnect).toHaveBeenCalledTimes(1)

    const secondSource = ctx.sources[1]!
    stopWebNotificationSound()
    await expect(second).resolves.toBe(true)
    expect(secondSource.stop).toHaveBeenCalledTimes(1)
    expect(secondSource.disconnect).toHaveBeenCalledTimes(1)
    expect(ctx.stateListeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
