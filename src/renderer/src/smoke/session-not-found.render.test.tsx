import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { SessionView } from '@renderer/features/session/session-view'
import { followPairedRemoteHosts } from '@renderer/lib/host'
import { applyLanguage } from '@renderer/lib/i18n'
import { useHostsStore } from '@renderer/stores/hosts'
import { mountGuard, seedStores, settle } from './fixtures'

const HOST_A = 'a'.repeat(32)

let guard: ReturnType<typeof mountGuard>
let localRequest: ReturnType<typeof vi.fn>
let remoteRequest: ReturnType<typeof vi.fn>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  localRequest = vi.fn(async () => ({ summary: null }))
  remoteRequest = vi.fn(async () => ({ summary: null }))
  Object.assign(window.kettu, {
    agents: {
      ...window.kettu.agents,
      request: localRequest,
      onEvent: () => () => {},
    },
    hosts: {
      ...window.kettu.hosts,
      request: remoteRequest,
      onSession: () => () => {},
    },
  })
  useHostsStore.setState({
    status: {
      self: {
        name: 'Local Mac',
        hostId: 'self-host',
        platform: 'darwin',
        version: '0.1.0',
        model: '',
      },
      hosts: [
        {
          id: HOST_A,
          name: 'Box A',
          platform: 'linux',
          connection: {
            state: 'online',
            relay: 'self',
            features: ['archived-sessions-lazy'],
          },
          lastOnlineAt: Date.now(),
        } as never,
      ],
      plainTextKey: false,
      keyFailed: false,
    },
  })
  guard = mountGuard()
})

afterEach(() => {
  followPairedRemoteHosts(() => false)
  cleanup()
  guard.restore()
})

describe('SessionView missing and unknown-host recovery (#11158)', () => {
  it('shows a clear alert with Retry instead of a blank screen on not_found and never blocks immediate retry', async () => {
    const scopedId = `kettu-host:${HOST_A}:missing-sess-1`
    render(
      <TooltipProvider>
        <SessionView sessionId={scopedId} embedded />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(remoteRequest).toHaveBeenCalledTimes(1)
    expect(remoteRequest).toHaveBeenCalledWith(HOST_A, 'sessions.summary', {
      sessionId: 'missing-sess-1',
      includeFamily: true,
    })
    expect(localRequest).not.toHaveBeenCalled()

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Session not found')
    expect(alert.textContent).toContain('Box A')

    // Immediate Retry must bypass the 15s negative cache and query the remote host again.
    const retryButton = screen.getByRole('button', { name: 'Retry' })
    act(() => void fireEvent.click(retryButton))
    await settle()
    expect(remoteRequest).toHaveBeenCalledTimes(2)
    expect(localRequest).not.toHaveBeenCalled()
  })

  it('probes local read-only once and shows host-unknown guidance with Retry when absent everywhere', async () => {
    followPairedRemoteHosts(() => true)
    render(
      <TooltipProvider>
        <SessionView sessionId="unknown-bare-sess" embedded />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(localRequest).toHaveBeenCalledTimes(1)
    expect(localRequest).toHaveBeenCalledWith('sessions.summary', {
      sessionId: 'unknown-bare-sess',
    })
    expect(remoteRequest).not.toHaveBeenCalled()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain("Couldn't tell which computer owns this session")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })
})
