import { afterEach, describe, expect, it, vi } from 'vitest'
import { SshIdleMonitor, isActiveRemoteSession, isBusyRemoteTerminal } from './ssh-idle'

afterEach(() => {
  vi.useRealTimers()
})

describe('SshIdleMonitor', () => {
  it('ignores passive telemetry polls and disconnects once idle timeout elapses with clean probe', async () => {
    vi.useFakeTimers()
    let now = 1_000
    const disconnected = vi.fn()
    const probe = vi.fn(async () => ({ sessions: [{ id: 's1', status: 'ready' }], terminals: [] }))

    const monitor = new SshIdleMonitor({
      timeoutMs: () => 10_000,
      isOnline: () => true,
      hasExternalWork: () => false,
      probeRemoteBusy: probe,
      onIdleDisconnect: disconnected,
      now: () => now,
    })

    monitor.onConnected(false)

    // Passive host.load polls and events at t=5s and t=8s must not reset the idle clock.
    now = 5_000
    monitor.observeRequest({ type: 'request', id: 1, method: 'host.load.watch', params: {} })
    monitor.observeIncoming({ type: 'event', event: { type: 'host.load', cpu: 0.1 } })
    await vi.advanceTimersByTimeAsync(4_000)
    expect(disconnected).not.toHaveBeenCalled()

    now = 11_000
    await vi.advanceTimersByTimeAsync(6_000)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(disconnected).toHaveBeenCalledTimes(1)
    monitor.stop()
  })

  it('defers idle disconnect while an Agent session or terminal is active and disconnects after it completes', async () => {
    vi.useFakeTimers()
    let now = 0
    const disconnected = vi.fn()
    const probe = vi.fn(async () => ({ sessions: [], terminals: [] }))

    const monitor = new SshIdleMonitor({
      timeoutMs: () => 5_000,
      isOnline: () => true,
      hasExternalWork: () => false,
      probeRemoteBusy: probe,
      onIdleDisconnect: disconnected,
      now: () => now,
    })

    monitor.onConnected(false)
    monitor.observeIncoming({
      type: 'event',
      event: { type: 'session.summary', summary: { id: 's1', status: 'running' } },
    })
    expect(monitor.hasActiveWork()).toBe(true)

    now = 12_000
    await vi.advanceTimersByTimeAsync(12_000)
    expect(disconnected).not.toHaveBeenCalled()

    // Session finishes at t=12s; idle timer now counts 5s from completion.
    monitor.observeIncoming({
      type: 'event',
      event: { type: 'session.summary', summary: { id: 's1', status: 'ready' } },
    })
    expect(monitor.hasActiveWork()).toBe(false)

    now = 15_000
    await vi.advanceTimersByTimeAsync(3_000)
    expect(disconnected).not.toHaveBeenCalled()

    now = 17_000
    await vi.advanceTimersByTimeAsync(2_000)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(disconnected).toHaveBeenCalledTimes(1)
    monitor.stop()
  })

  it('aborts idle disconnect when the pre-disconnect live probe discovers a running session or busy terminal', async () => {
    vi.useFakeTimers()
    let now = 0
    const disconnected = vi.fn()
    let remoteBusy = true
    const probe = vi.fn(async () => ({
      sessions: [],
      terminals: remoteBusy ? [{ id: 't1', busy: true, exitCode: null }] : [],
    }))

    const monitor = new SshIdleMonitor({
      timeoutMs: () => 5_000,
      isOnline: () => true,
      hasExternalWork: () => false,
      probeRemoteBusy: probe,
      onIdleDisconnect: disconnected,
      now: () => now,
    })

    monitor.onConnected(false)
    now = 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(disconnected).not.toHaveBeenCalled()
    expect(monitor.hasActiveWork()).toBe(true)

    // Terminal finishes -> next idle window disconnects cleanly.
    remoteBusy = false
    monitor.observeIncoming({
      type: 'event',
      event: {
        type: 'terminal.info',
        info: { id: 't1', busy: false, exitCode: null, waiting: null, control: { kind: 'idle' } },
      },
    })
    expect(monitor.hasActiveWork()).toBe(false)
    now = 10_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(disconnected).toHaveBeenCalledTimes(1)
    monitor.stop()
  })

  it('classifies active sessions and busy terminals accurately', () => {
    expect(isActiveRemoteSession({ status: 'running' })).toBe(true)
    expect(isActiveRemoteSession({ status: 'awaiting_permission' })).toBe(true)
    expect(isActiveRemoteSession({ status: 'ready', permissionCount: 1 })).toBe(true)
    expect(isActiveRemoteSession({ status: 'ready', permissionCount: 0 })).toBe(false)

    expect(isBusyRemoteTerminal({ busy: true, exitCode: null })).toBe(true)
    expect(isBusyRemoteTerminal({ busy: true, exitCode: 0 })).toBe(false)
    expect(isBusyRemoteTerminal({ busy: false, waiting: 'password', exitCode: null })).toBe(true)
    expect(
      isBusyRemoteTerminal({
        busy: false,
        waiting: null,
        control: { kind: 'agent' },
        exitCode: null,
      }),
    ).toBe(true)
    expect(
      isBusyRemoteTerminal({
        busy: false,
        waiting: null,
        control: { kind: 'idle' },
        exitCode: null,
      }),
    ).toBe(false)
  })
})
