import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnownExpiry } from '@shared/prompt-cache'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { useCacheLeft, useCachePhase } from '@renderer/features/prompt-cache/cache-phase'
import { CacheButton } from '@renderer/features/session/composer/usage'
import { DiscoveryRequestDialog } from '@renderer/features/settings/discovery-request'
import { applyLanguage } from '@renderer/lib/i18n'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  guard.restore()
})

function CacheHookProbe({ expiry }: { expiry: KnownExpiry }) {
  const phase = useCachePhase(expiry)
  const rawSeconds = useCacheLeft(expiry.expiresAt, (ms) => ms, true)
  const rawMinutes = useCacheLeft(expiry.expiresAt, (ms) => ms, false)
  return (
    <div data-testid="probe">
      <span data-testid="phase">{phase ?? 'none'}</span>
      <span data-testid="raw-seconds">{rawSeconds ?? 'none'}</span>
      <span data-testid="raw-minutes">{rawMinutes ?? 'none'}</span>
    </div>
  )
}

describe('Clock snapshot stability under advancing clocks', () => {
  it('opens CacheButton popover without throwing when Date.now() advances 1 ms per call', async () => {
    let now = 1_770_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => ++now)

    const cache = {
      lastRequestAt: now - 30_000,
      ttl: 300_000,
      expiresAt: now + 270_000,
      estimate: false,
    }
    const { container } = render(
      <TooltipProvider>
        <CacheButton cache={cache} running={false} used={40_000} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const trigger = container.querySelector<HTMLButtonElement>('.kettu-tray-link--cache')
    expect(trigger).not.toBeNull()
    fireEvent.click(trigger!)

    await vi.waitFor(() => {
      expect(document.querySelector('.kettu-cache')).not.toBeNull()
    })
    guard.expectNoCrash('CacheButton popover under advancing Date.now()')
  })

  it('keeps unquantized useCacheLeft and useCachePhase snapshots stable when Date.now() advances 1 ms per call', async () => {
    let now = 1_770_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => ++now)

    const expiry: KnownExpiry = {
      lastRequestAt: now - 30_000,
      ttl: 300_000,
      expiresAt: now + 270_000,
      estimate: false,
    }
    const { getByTestId } = render(<CacheHookProbe expiry={expiry} />, guard.rootOptions)
    await settle()

    expect(getByTestId('phase').textContent).toBe('warm')
    expect(Number(getByTestId('raw-seconds').textContent)).toBeGreaterThan(0)
    expect(Number(getByTestId('raw-minutes').textContent)).toBeGreaterThan(0)
    guard.expectNoCrash('useCacheLeft and useCachePhase under advancing Date.now()')
  })

  it('updates useCachePhase and useCacheLeft as time advances through ending and expired', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)

    const start = Date.now()
    const expiry: KnownExpiry = {
      lastRequestAt: start,
      ttl: 300_000,
      expiresAt: start + 300_000,
      estimate: false,
    }
    const { getByTestId } = render(<CacheHookProbe expiry={expiry} />, guard.rootOptions)

    expect(getByTestId('phase').textContent).toBe('warm')
    expect(Number(getByTestId('raw-seconds').textContent)).toBe(300_000)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(241_000)
    })
    expect(getByTestId('phase').textContent).toBe('ending')
    expect(Number(getByTestId('raw-seconds').textContent)).toBeLessThanOrEqual(60_000)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(getByTestId('phase').textContent).toBe('expired')
    expect(Number(getByTestId('raw-seconds').textContent)).toBe(0)
    guard.expectNoCrash('useCachePhase and useCacheLeft transitions')
  })

  it('keeps discovery request countdown stable when performance.now() crosses a second per call', async () => {
    let perf = 10_000
    vi.spyOn(performance, 'now').mockImplementation(() => {
      perf += 1_001
      return perf
    })

    let emitDiscovery: ((event: DiscoveryRequestEvent) => void) | null = null
    const remote = window.kettu.remote
    Object.assign(window.kettu, {
      remote: new Proxy(remote, {
        get: (known, key) => {
          if (key === 'onDiscovery') {
            return (listener: (event: DiscoveryRequestEvent) => void) => {
              emitDiscovery = listener
              return () => {}
            }
          }
          if (key === 'pendingDiscovery') return async () => null
          return Reflect.get(known, key)
        },
      }),
    })

    render(<DiscoveryRequestDialog />, guard.rootOptions)
    await settle()

    const startedAt = Date.now()
    const part = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc'
    await act(async () => {
      emitDiscovery?.({
        requestId: 1,
        request: {
          state: 'confirm',
          device: {
            name: 'Laptop',
            model: '',
            kind: 'desktop',
            platform: 'macOS 26',
            known: false,
          },
          code: '123456',
          startedAt,
          expiresAt: startedAt + 3_600_000,
          remainingMs: 3_600_000,
          deviceConfirmed: false,
          transcript: { hash: part, hostNonce: part, deviceNonce: part },
        },
      })
    })
    await settle()

    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    guard.expectNoCrash('DiscoveryRequestDialog ExpiresIn under advancing performance.now()')
  })
})
