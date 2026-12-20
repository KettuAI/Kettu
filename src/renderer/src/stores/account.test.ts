import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountStatus } from '@shared/account'

const signedIn = (
  overrides: Partial<Extract<AccountStatus, { state: 'signed-in' }>> = {},
): AccountStatus => ({
  state: 'signed-in',
  account: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatar: null },
  subscription: 'active',
  plan: null,
  usage: null,
  points: null,
  manageUrl: 'https://www.kettu.sh/account',
  pointsUrl: 'https://www.kettu.sh/points',
  plainText: false,
  ...overrides,
})

describe('account store focus cooldown', () => {
  let listeners: Record<string, Array<() => void>>
  let onChangedCallback: ((status: AccountStatus) => void) | null
  let checkMock: ReturnType<typeof vi.fn<() => Promise<AccountStatus>>>
  let statusMock: ReturnType<typeof vi.fn<() => Promise<AccountStatus>>>
  let signOutMock: ReturnType<typeof vi.fn<() => Promise<AccountStatus>>>

  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T09:00:00Z'))
    listeners = {}
    onChangedCallback = null
    checkMock = vi.fn(async () => signedIn())
    statusMock = vi.fn(async () => signedIn())
    signOutMock = vi.fn(async () => ({ state: 'signed-out', reason: null, failure: null }))
    vi.stubGlobal('window', {
      addEventListener: (event: string, fn: () => void) => {
        ;(listeners[event] ??= []).push(fn)
      },
      kettu: {
        account: {
          onChanged: (cb: (status: AccountStatus) => void) => {
            onChangedCallback = cb
            return () => {}
          },
          status: statusMock,
          check: checkMock,
          signIn: vi.fn(async () => ({ state: 'signing-in' as const })),
          cancelSignIn: vi.fn(async () => ({
            state: 'signed-out' as const,
            reason: null,
            failure: null,
          })),
          signOut: signOutMock,
        },
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const emit = async (event: string) => {
    for (const fn of listeners[event] ?? []) fn()
    await Promise.resolve()
    await Promise.resolve()
  }

  it('throttles focus checks within FOCUS_CHECK_COOLDOWN_MS while keeping online and explicit checks immediate', async () => {
    const mod = await import('./account')
    await mod.initAccount()
    expect(checkMock).toHaveBeenCalledTimes(1)

    // Rapid focus events inside the cooldown window do not call account.check() again.
    vi.advanceTimersByTime(mod.FOCUS_CHECK_COOLDOWN_MS - 1_000)
    await emit('focus')
    await emit('focus')
    expect(checkMock).toHaveBeenCalledTimes(1)

    // Once the cooldown elapses, focus triggers a refresh.
    vi.advanceTimersByTime(1_000)
    await emit('focus')
    expect(checkMock).toHaveBeenCalledTimes(2)

    // Network recovery and explicit checks bypass the focus cooldown.
    await emit('online')
    expect(checkMock).toHaveBeenCalledTimes(3)
    await mod.checkAccount()
    expect(checkMock).toHaveBeenCalledTimes(4)
  })

  it('retries on focus when the previous check reported a refreshProblem or failed, and resets on account switch', async () => {
    const mod = await import('./account')
    checkMock.mockResolvedValueOnce(signedIn({ refreshProblem: 'proxy' }))
    await mod.initAccount()
    expect(checkMock).toHaveBeenCalledTimes(1)

    // Unhealthy refreshProblem does not arm cooldown, so focusing back retries immediately.
    checkMock.mockResolvedValueOnce(signedIn())
    await emit('focus')
    expect(checkMock).toHaveBeenCalledTimes(2)

    // Healthy check arms cooldown; switching accounts clears it.
    await emit('focus')
    expect(checkMock).toHaveBeenCalledTimes(2)
    onChangedCallback?.(
      signedIn({ account: { id: 'acct-2', email: 'b@example.com', name: 'B', avatar: null } }),
    )
    await emit('focus')
    expect(checkMock).toHaveBeenCalledTimes(3)
  })

  it('coalesces concurrent checkAccount() calls into one request', async () => {
    const mod = await import('./account')
    let resolve!: (status: AccountStatus) => void
    checkMock.mockImplementationOnce(
      () =>
        new Promise<AccountStatus>((r) => {
          resolve = r
        }),
    )
    const p1 = mod.checkAccount()
    const p2 = mod.checkAccount()
    expect(checkMock).toHaveBeenCalledTimes(1)
    resolve(signedIn())
    await Promise.all([p1, p2])
  })
})
