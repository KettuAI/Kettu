import { describe, expect, it, vi } from 'vitest'
import { ExternalScreenshotHelper, type ExternalScreenshotTimings } from './external-screenshot'
import type { CdpMessageListener, CdpTarget } from './transport'

const FAST_TIMINGS: ExternalScreenshotTimings = {
  stallMs: 40,
  postClickStallMs: 20,
  wakeWaitMs: 30,
  retryMs: 35,
  fallbackMs: 35,
  cmdTimeoutMs: 25,
  postClickWindowMs: 5_000,
  occludedHintTtlMs: 5_000,
}

class FakeExternalTarget implements CdpTarget {
  readonly sent: Array<{ method: string; params: Record<string, unknown> }> = []
  private readonly listeners = new Set<CdpMessageListener>()
  destroyed = false
  crashed = false
  handler?: (
    method: string,
    params: Record<string, unknown>,
    target: FakeExternalTarget,
  ) => Promise<unknown> | unknown

  getURL(): string {
    return 'http://127.0.0.1:4173/test'
  }

  getTitle(): string {
    return 'Test Page'
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isCrashed(): boolean {
    return this.crashed
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit(method: string, params: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener(method, params)
  }

  async sendCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    if (this.handler) {
      return (await this.handler(method, params, this)) as T
    }
    return {} as T
  }
}

describe('ExternalScreenshotHelper (#11672)', () => {
  it('returns immediately with zero recovery CDP commands on a healthy screenshot', async () => {
    const target = new FakeExternalTarget()
    const helper = new ExternalScreenshotHelper(FAST_TIMINGS)
    const observed = helper.observeTarget('ext:edge:1', target)

    const result = await helper.steady('ext:edge:1', target, () =>
      observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 85,
        fromSurface: true,
        captureBeyondViewport: false,
      }),
    )

    expect(result).toEqual({})
    expect(target.sent.map((entry) => entry.method)).toEqual(['Page.captureScreenshot'])
  })

  it('wakes an occluded compositor after browser_click stall so the original capture finishes without focusing the window', async () => {
    const target = new FakeExternalTarget()
    const helper = new ExternalScreenshotHelper(FAST_TIMINGS)
    const observed = helper.observeTarget('ext:edge:2', target)

    let resolveStalledShot!: (value: { data: string }) => void
    target.handler = (method) => {
      if (method === 'Page.captureScreenshot') {
        return new Promise<{ data: string }>((resolve) => {
          resolveStalledShot = resolve
        })
      }
      if (method === 'Page.startScreencast') {
        // Waking Chromium's capturer ref pumps the missing compositor frame and unblocks capture.
        setTimeout(() => resolveStalledShot({ data: 'WAKE_JPEG_DATA' }), 5)
      }
      return {}
    }

    await observed.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 100,
      y: 80,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })

    const warnings: string[] = []
    const shot = await helper.steady(
      'ext:edge:2',
      target,
      () =>
        observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 85,
          fromSurface: true,
          captureBeyondViewport: false,
        }),
      { log: (_level, msg) => warnings.push(msg) },
    )

    expect(shot).toEqual({ data: 'WAKE_JPEG_DATA' })
    expect(warnings).toHaveLength(1)
    const methods = target.sent.map((entry) => entry.method)
    expect(methods).toContain('Emulation.setFocusEmulationEnabled')
    expect(methods).toContain('Page.startScreencast')
    expect(methods).toContain('Page.stopScreencast')
    // Must stay in the background without stealing window focus.
    expect(methods).not.toContain('Page.bringToFront')
    expect(methods).not.toContain('Target.activateTarget')
  })

  it('retries capture while the compositor capturer hold is active when the first call stays wedged', async () => {
    const target = new FakeExternalTarget()
    const helper = new ExternalScreenshotHelper(FAST_TIMINGS)
    const observed = helper.observeTarget('direct-tab-1', target)

    let attempts = 0
    target.handler = (method) => {
      if (method === 'Page.captureScreenshot') {
        attempts += 1
        if (attempts === 1) {
          // Simulates a permanently wedged first `Page.captureScreenshot`.
          return new Promise(() => {})
        }
        return { data: 'RETRY_JPEG_DATA' }
      }
      return {}
    }

    const shot = await helper.steady('direct-tab-1', target, () =>
      observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 85,
        fromSurface: true,
        captureBeyondViewport: false,
      }),
    )

    expect(shot).toEqual({ data: 'RETRY_JPEG_DATA' })
    expect(attempts).toBe(2)
    expect(target.sent.some((entry) => entry.method === 'Page.stopScreencast')).toBe(true)
  })

  it('falls back to a live screencast frame for viewport screenshots when fromSurface captures hang', async () => {
    const target = new FakeExternalTarget()
    const helper = new ExternalScreenshotHelper(FAST_TIMINGS)
    const observed = helper.observeTarget('ext:edge:3', target)

    target.handler = (method) => {
      if (method === 'Page.captureScreenshot') {
        return new Promise(() => {})
      }
      if (method === 'Page.startScreencast') {
        setTimeout(() => {
          target.emit('Page.screencastFrame', {
            data: 'SCREENCAST_JPEG_DATA',
            sessionId: 42,
          })
        }, 5)
      }
      return {}
    }

    const shot = await helper.steady('ext:edge:3', target, () =>
      observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 85,
        fromSurface: true,
        captureBeyondViewport: false,
      }),
    )

    expect(shot).toEqual({ data: 'SCREENCAST_JPEG_DATA' })
    expect(target.sent).toContainEqual({
      method: 'Page.screencastFrameAck',
      params: { sessionId: 42 },
    })
    expect(target.sent.some((entry) => entry.method === 'Page.stopScreencast')).toBe(true)
  })

  it('never substitutes an uncropped screencast frame for clipped/element shots and falls back to fromSurface: false with clip preserved', async () => {
    const target = new FakeExternalTarget()
    const helper = new ExternalScreenshotHelper(FAST_TIMINGS)
    const observed = helper.observeTarget('ext:edge:4', target)

    target.handler = (method, params) => {
      if (method === 'Page.startScreencast') {
        setTimeout(() => {
          target.emit('Page.screencastFrame', {
            data: 'WRONG_FULL_VIEWPORT_FRAME',
            sessionId: 7,
          })
        }, 5)
        return {}
      }
      if (method === 'Page.captureScreenshot') {
        if (params.fromSurface === false) {
          return { data: 'CLIPPED_VIEW_FALLBACK' }
        }
        return new Promise(() => {})
      }
      return {}
    }

    const clip = { x: 10, y: 20, width: 120, height: 40, scale: 1 }
    const shot = await helper.steady('ext:edge:4', target, () =>
      observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 85,
        fromSurface: true,
        clip,
        captureBeyondViewport: true,
      }),
    )

    expect(shot).toEqual({ data: 'CLIPPED_VIEW_FALLBACK' })
    const fallbackCall = target.sent.find(
      (entry) => entry.method === 'Page.captureScreenshot' && entry.params.fromSurface === false,
    )
    expect(fallbackCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: false,
      clip,
    })
  })

  it('recovers when a minimized window returns an empty screenshot payload', async () => {
    const target = new FakeExternalTarget()
    const helper = new ExternalScreenshotHelper(FAST_TIMINGS)
    const observed = helper.observeTarget('ext:edge:5', target)

    let calls = 0
    target.handler = (method) => {
      if (method === 'Page.captureScreenshot') {
        calls += 1
        return calls === 1 ? { data: '' } : { data: 'NON_EMPTY_AFTER_WAKE' }
      }
      return {}
    }

    const shot = await helper.steady('ext:edge:5', target, () =>
      observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 85,
        fromSurface: true,
        captureBeyondViewport: false,
      }),
    )

    expect(shot).toEqual({ data: 'NON_EMPTY_AFTER_WAKE' })
    expect(calls).toBe(2)
  })

  it('proactively holds a capturer ref on subsequent shots after a tab stalls, and cleans up on abort', async () => {
    const target = new FakeExternalTarget()
    const helper = new ExternalScreenshotHelper(FAST_TIMINGS)
    const observed = helper.observeTarget('ext:edge:6', target)

    let attempt = 0
    target.handler = (method) => {
      if (method === 'Page.captureScreenshot') {
        attempt += 1
        if (attempt === 1) return new Promise(() => {})
        return { data: `SHOT_${attempt}` }
      }
      return {}
    }

    // First shot stalls and marks the tab as recently occluded.
    await expect(
      helper.steady('ext:edge:6', target, () =>
        observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 85,
          fromSurface: true,
        }),
      ),
    ).resolves.toEqual({ data: 'SHOT_2' })

    // Second shot wakes the compositor up front before calling Page.captureScreenshot.
    target.sent.length = 0
    await expect(
      helper.steady('ext:edge:6', target, () =>
        observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 85,
          fromSurface: true,
        }),
      ),
    ).resolves.toEqual({ data: 'SHOT_3' })
    const secondMethods = target.sent.map((entry) => entry.method)
    expect(secondMethods.indexOf('Page.startScreencast')).toBeGreaterThanOrEqual(0)
    expect(secondMethods.indexOf('Page.startScreencast')).toBeLessThan(
      secondMethods.indexOf('Page.captureScreenshot'),
    )
    expect(secondMethods.at(-1)).toBe('Page.stopScreencast')

    // Aborting mid-recovery cleans up screencast and propagates the abort reason.
    target.sent.length = 0
    target.handler = (method) => {
      if (method === 'Page.captureScreenshot') return new Promise(() => {})
      return {}
    }
    const controller = new AbortController()
    const aborted = helper.steady(
      'ext:edge:6',
      target,
      () =>
        observed.sendCommand<{ data: string }>('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 85,
          fromSurface: true,
        }),
      { signal: controller.signal },
    )
    setTimeout(() => controller.abort(new Error('user took over')), 15)
    await expect(aborted).rejects.toThrow('user took over')
    expect(target.sent.some((entry) => entry.method === 'Page.stopScreencast')).toBe(true)

    // Genuine non-timeout CDP errors rethrow without masking.
    helper.forgetTab('ext:edge:6')
    target.handler = (method) => {
      if (method === 'Page.captureScreenshot') {
        return Promise.reject(new Error('Tab was closed'))
      }
      return {}
    }
    const freshObserved = helper.observeTarget('ext:edge:6', target)
    await expect(
      helper.steady('ext:edge:6', target, () =>
        freshObserved.sendCommand<{ data: string }>('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 85,
          fromSurface: true,
        }),
      ),
    ).rejects.toThrow('Tab was closed')
    expect(vi.isFakeTimers()).toBe(false)
  })
})
