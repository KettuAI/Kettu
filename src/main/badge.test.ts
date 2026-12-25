import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  windows: [] as Array<{
    destroyed: boolean
    overlays: Array<{ icon: unknown; description: string }>
    isDestroyed(): boolean
    setOverlayIcon(icon: unknown, description: string): void
  }>,
  encodePngImpl: vi.fn<(rgba: Buffer, width: number, height: number) => Promise<Buffer>>(),
  createFromBuffer: vi.fn(),
  logErrors: [] as Array<{ message: string; error: unknown }>,
}))

function createFakeWindow() {
  const win = {
    destroyed: false,
    overlays: [] as Array<{ icon: unknown; description: string }>,
    isDestroyed() {
      return this.destroyed
    },
    setOverlayIcon(icon: unknown, description: string) {
      this.overlays.push({ icon, description })
    },
  }
  return win
}

vi.mock('electron', () => ({
  app: {
    setBadgeCount: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => state.windows,
  },
  nativeImage: {
    createFromBuffer: (...args: unknown[]) => state.createFromBuffer(...args),
  },
}))

vi.mock('./badge-image', async () => {
  const actual = await vi.importActual<typeof import('./badge-image')>('./badge-image')
  return {
    ...actual,
    encodePng: (rgba: Buffer, width: number, height: number) =>
      state.encodePngImpl(rgba, width, height),
  }
})

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: (message: string, error?: unknown) => {
      state.logErrors.push({ message, error })
    },
  }),
}))

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

describe('Windows taskbar badge overlay cache (#11932)', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    vi.resetModules()
    state.windows.length = 0
    state.logErrors.length = 0
    state.encodePngImpl.mockReset()
    state.createFromBuffer.mockReset()
    state.createFromBuffer.mockImplementation((buffer: Buffer) => ({
      buffer,
      representations: [] as unknown[],
      addRepresentation(rep: unknown) {
        this.representations.push(rep)
      },
    }))
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })

  it('evicts failed overlay generation, clears stale badge, and retries when returning to or repeating the label', async () => {
    const win = createFakeWindow()
    state.windows.push(win)

    let failCountOne = true
    state.encodePngImpl.mockImplementation(async (_rgba, width) => {
      if (failCountOne) throw new Error('transient deflate error')
      return Buffer.from(`png-${width}`)
    })

    const { setBadgeCount } = await import('./badge')

    // First display count=2 successfully.
    failCountOne = false
    setBadgeCount(2)
    await flushMicrotasks()
    expect(win.overlays).toHaveLength(1)
    expect(win.overlays[0]?.description).toBe('2 requests waiting for approval')
    expect(win.overlays[0]?.icon).not.toBeNull()

    // Now count=1 fails once: stale badge '2' must be cleared rather than left behind.
    failCountOne = true
    setBadgeCount(1)
    await flushMicrotasks()
    expect(state.logErrors).toHaveLength(1)
    expect(win.overlays.at(-1)).toEqual({ icon: null, description: '' })

    // Repeating count=1 after failure retries and succeeds once encodePng recovers.
    failCountOne = false
    setBadgeCount(1)
    await flushMicrotasks()
    expect(win.overlays.at(-1)?.description).toBe('1 request waiting for approval')
    expect(win.overlays.at(-1)?.icon).not.toBeNull()
  })

  it('retries failed label after switching to another count and coming back', async () => {
    const win = createFakeWindow()
    state.windows.push(win)

    let attempt = 0
    state.encodePngImpl.mockImplementation(async (_rgba, width) => {
      attempt++
      if (attempt === 1) throw new Error('first attempt failed')
      return Buffer.from(`png-${attempt}-${width}`)
    })

    const { setBadgeCount } = await import('./badge')

    setBadgeCount(1)
    await flushMicrotasks()
    expect(win.overlays.at(-1)).toEqual({ icon: null, description: '' })

    setBadgeCount(2)
    await flushMicrotasks()
    expect(win.overlays.at(-1)?.description).toBe('2 requests waiting for approval')

    setBadgeCount(1)
    await flushMicrotasks()
    expect(win.overlays.at(-1)?.description).toBe('1 request waiting for approval')
    expect(win.overlays.at(-1)?.icon).not.toBeNull()
  })

  it('deduplicates concurrent overlay generation for the same label across windows', async () => {
    const winA = createFakeWindow()
    const winB = createFakeWindow()
    state.windows.push(winA, winB)

    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let encodeCalls = 0
    state.encodePngImpl.mockImplementation(async (_rgba, width) => {
      encodeCalls++
      await gate
      return Buffer.from(`png-${width}`)
    })

    const { applyBadgeTo, setBadgeCount } = await import('./badge')

    setBadgeCount(3)
    const winC = createFakeWindow()
    applyBadgeTo(winC as unknown as Electron.BrowserWindow)

    releaseFirst()
    await flushMicrotasks()

    // One 16px encode + one 32px encode total across all three windows.
    expect(encodeCalls).toBe(2)
    expect(state.createFromBuffer).toHaveBeenCalledTimes(1)
    expect(winA.overlays.at(-1)?.icon).toBe(winB.overlays.at(-1)?.icon)
    expect(winA.overlays.at(-1)?.icon).toBe(winC.overlays.at(-1)?.icon)
  })

  it('does not clear a newer badge when an older in-flight label fails later', async () => {
    const win = createFakeWindow()
    state.windows.push(win)

    let rejectFirst!: (error: Error) => void
    let call = 0
    state.encodePngImpl.mockImplementation(async (_rgba, width) => {
      call++
      if (call === 1) {
        return new Promise<Buffer>((_resolve, reject) => {
          rejectFirst = reject
        })
      }
      return Buffer.from(`png-${width}`)
    })

    const { setBadgeCount } = await import('./badge')

    setBadgeCount(1)
    setBadgeCount(3)
    await flushMicrotasks()
    expect(win.overlays.at(-1)?.description).toBe('3 requests waiting for approval')
    const overlaysBeforeStaleReject = win.overlays.length

    rejectFirst(new Error('stale label 1 failed'))
    await flushMicrotasks()
    expect(win.overlays).toHaveLength(overlaysBeforeStaleReject)
  })
})
