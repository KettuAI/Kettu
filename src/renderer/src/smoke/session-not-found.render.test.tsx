import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotDispatchEntry } from '@renderer/features/session/entries/bot-dispatch-entry'
import { SessionView } from '@renderer/features/session/session-view'
import { allPanes } from '@renderer/features/split/layout'
import {
  followPairedRemoteHosts,
  followRemoteHosts,
  forgetHostSessions,
  forgetSessionHost,
  host,
  learnLocalSessions,
  learnSessionHosts,
} from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession, useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)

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
        {
          id: HOST_B,
          name: 'Box B',
          platform: 'darwin',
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
  followRemoteHosts(() => true)
  forgetHostSessions(HOST_A)
  forgetHostSessions(HOST_B)
  forgetSessionHost('shared-work-uuid')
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

  it('shows live remote worker status on a local Bot dispatch card, opens one scoped pane, and routes replies to the target host even with colliding UUIDs (#11158)', async () => {
    followPairedRemoteHosts(() => true)
    followRemoteHosts((id) => id === HOST_A || id === HOST_B)

    const rawId = 'shared-work-uuid'
    const scopedA = `kettu-host:${HOST_A}:${rawId}`
    const scopedB = `kettu-host:${HOST_B}:${rawId}`
    const botMainId = 'bot-main-1'
    const baseSummary = Object.values(useSessionsStore.getState().byId)[0]!

    learnLocalSessions([rawId, botMainId])
    learnSessionHosts(HOST_A, [scopedA])
    learnSessionHosts(HOST_B, [scopedB])

    useSessionsStore.getState().upsert({
      ...baseSummary,
      id: rawId,
      title: 'Local colliding session',
      agentId: 'claude-code',
      model: 'local-only-model',
      effort: 'low',
      projectPath: '/local/project',
      status: 'ready',
    })
    useSessionsStore.getState().upsert({
      ...baseSummary,
      id: scopedA,
      title: 'Remote Box A worker',
      agentId: 'codex',
      model: 'remote-a-live-model',
      effort: 'high',
      projectPath: onHost(HOST_A, '/srv/app'),
      status: 'running',
    })
    useSessionsStore.getState().upsert({
      ...baseSummary,
      id: scopedB,
      title: 'Remote Box B worker',
      agentId: 'codex',
      model: 'remote-b-live-model',
      effort: 'medium',
      projectPath: onHost(HOST_B, '/srv/app'),
      status: 'ready',
    })

    useBotsStore.setState((s) => ({
      byId: {
        ...s.byId,
        'bot-local': {
          id: 'bot-local',
          name: 'Local Bot',
          handle: 'local-bot',
          mainSessionId: botMainId,
        } as never,
      },
      homes: { ...s.homes, 'bot-local': null },
    }))

    useThreadsStore.setState((s) => ({
      replicas: {
        ...s.replicas,
        [botMainId]: {
          status: 'ready',
          error: null,
          clockOffset: 0,
          gap: null,
          state: {
            session: { id: botMainId, projectPath: '/local/bot' } as never,
            order: ['disp-1'],
            byId: {
              'disp-1': {
                kind: 'bot_dispatch',
                id: 'disp-1',
                requestId: 'req-1',
                botId: 'bot-local',
                title: 'Fix deploy script',
                targetHostId: HOST_A,
                targetHostName: 'Box A',
                targetPlatform: 'linux',
                projectPath: '/srv/app',
                projectName: 'app',
                agentId: 'codex',
                model: null,
                branch: null,
                scope: 'default',
                // Local host stores the raw work sessionId in BotDispatchEntry.
                sessionId: rawId,
                status: 'running',
                summary: null,
                error: null,
                after: null,
              },
            },
          },
        } as never,
      },
    }))

    render(
      <TooltipProvider>
        <BotDispatchEntry sessionId={botMainId} entryId="disp-1" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    // Card must resolve HOST_A's live worker session (NOT local's colliding bare session).
    expect(document.body.textContent).toContain('remote-a-live-model')
    expect(document.body.textContent).not.toContain('local-only-model')
    expect(document.body.textContent).not.toContain('remote-b-live-model')

    // Click Open session -> opens ONE pane under kettu-host:<HOST_A>:<rawId>.
    const openBtn = screen.getByRole('button', { name: /Open session/i })
    act(() => void fireEvent.click(openBtn))
    await settle()

    const panes = allPanes(useViewStore.getState().layout)
    expect(panes).toHaveLength(1)
    expect(panes[0]?.view).toEqual({
      kind: 'session',
      sessionId: scopedA,
      projectPath: onHost(HOST_A, '/srv/app'),
    })

    // Calling openSession with bare ID + remote path normalizes to the same single scoped pane.
    act(() => openSession(rawId, onHost(HOST_A, '/srv/app')))
    await settle()
    const panesAfter = allPanes(useViewStore.getState().layout)
    expect(panesAfter).toHaveLength(1)
    expect(panesAfter[0]?.view).toEqual({
      kind: 'session',
      sessionId: scopedA,
      projectPath: onHost(HOST_A, '/srv/app'),
    })

    // Sending a message to the opened session routes to HOST_A with raw wire sessionId (never local or HOST_B).
    remoteRequest.mockClear()
    localRequest.mockClear()
    await host('sessions.prompt', {
      sessionId: scopedA,
      content: [{ type: 'text', text: 'continue' }],
    })
    expect(remoteRequest).toHaveBeenCalledTimes(1)
    expect(remoteRequest).toHaveBeenCalledWith(HOST_A, 'sessions.prompt', {
      sessionId: rawId,
      content: [{ type: 'text', text: 'continue' }],
    })
    expect(localRequest).not.toHaveBeenCalled()

    // Colliding sessions on local and HOST_B stay completely isolated.
    remoteRequest.mockClear()
    await host('sessions.prompt', {
      sessionId: rawId,
      content: [{ type: 'text', text: 'local msg' }],
    })
    expect(localRequest).toHaveBeenCalledWith('sessions.prompt', {
      sessionId: rawId,
      content: [{ type: 'text', text: 'local msg' }],
    })
    expect(remoteRequest).not.toHaveBeenCalled()

    localRequest.mockClear()
    await host('sessions.prompt', {
      sessionId: scopedB,
      content: [{ type: 'text', text: 'box b msg' }],
    })
    expect(remoteRequest).toHaveBeenCalledWith(HOST_B, 'sessions.prompt', {
      sessionId: rawId,
      content: [{ type: 'text', text: 'box b msg' }],
    })
    expect(localRequest).not.toHaveBeenCalled()
  })
})
