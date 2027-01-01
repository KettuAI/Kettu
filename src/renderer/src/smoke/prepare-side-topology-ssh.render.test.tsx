// Regression smoke tests covering #12487, #12857, #12654, and #12870.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { HostStatus } from '@shared/remote/hosts'
import type { AgentId } from '@shared/thread'
import { withAutomaticNavigation } from '@renderer/app/navigation-context'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { readDraft } from '@renderer/features/session/composer/drafts'
import {
  discardPrepared,
  prepareFor,
  retryPrepare,
  usePrepareFor,
  type PrepareTarget,
} from '@renderer/features/session/new-session/prepared'
import { connectionText } from '@renderer/features/settings/host-text'
import {
  openInFloat,
  openNewSide,
  toggleAllFloats,
} from '@renderer/features/side-window/side-actions'
import { sumUpSide, switchFloatSide } from '@renderer/features/side-window/side-window-actions'
import SideFloats from '@renderer/features/side-window/side-floats'
import { TopologyCard } from '@renderer/features/topology/topology-card'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
import { useAccountStore } from '@renderer/stores/account'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSessionsStore } from '@renderer/stores/sessions'
import { clearSideWindow, setSideWindow, sideWindowOf, useSidesStore } from '@renderer/stores/sides'
import {
  chooseNewSessionProject,
  closeSettings,
  openNewSession,
  openSettings,
  restoreLayout,
} from '@renderer/stores/view'
import { createLayout } from '@renderer/features/split/layout'
import { mountGuard, seedStores, seedTopology, settle } from './fixtures'

const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'

function makeOnDemandHost(connection: HostStatus['connection']): HostStatus {
  return {
    id: REMOTE_HOST_ID,
    publicKey: 'pk-ssh-sandbox',
    name: 'Cloud Sandbox',
    platform: 'linux',
    version: '0.1.110',
    addresses: [],
    deviceName: 'MacBook',
    addedAt: 1_770_000_000_000,
    lastOnlineAt: 1_770_000_000_000,
    removed: false,
    ssh: { target: 'dev@sandbox', port: 47821, startup: 'on_demand' },
    connection,
  }
}

function makeSideSummary(id: string, parentId: string, asked: boolean): SessionSummary {
  return {
    id,
    agentId: 'claude-code' as AgentId,
    projectPath: '/Users/me/code/app',
    scratch: false,
    title: asked ? 'Previous side question' : '',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1_770_000_000_000,
    updatedAt: 1_770_000_000_000,
    parentId,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'main',
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: `acp-${id}`,
    side: { of: parentId, access: 'read', readAt: asked ? 1_770_000_000_000 : null },
  }
}

describe('Prepare suppression, SideWindow fresh open, TopologyCard live sync, and On-Demand SSH wake', () => {
  const originalAgents = window.kettu.agents
  const originalHosts = window.kettu.hosts
  let guard: ReturnType<typeof mountGuard>

  beforeEach(async () => {
    applyLanguage('en')
    seedStores()
    closeSettings()
    discardPrepared()
    useAgentOptionsStore.setState({ prepared: null })
    await settle()
    guard = mountGuard()
  })

  afterEach(() => {
    cleanup()
    closeSettings()
    discardPrepared()
    prepareFor(null)
    clearSideWindow('running')
    useSidesStore.setState({ bySession: {}, active: null, arriving: null, leaving: [] })
    Object.assign(window.kettu, { agents: originalAgents, hosts: originalHosts })
    guard.restore()
  })

  it('suppresses usePrepareFor prewarming while Settings cover is open and resumes on close (#12487)', async () => {
    const prepareCalls: unknown[] = []
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn((method: string, params: unknown) => {
          if (method === 'sessions.prepare') {
            prepareCalls.push(params)
            return Promise.resolve({
              id: `prep-${prepareCalls.length}`,
              agentId: 'claude-code',
              projectPath: (params as { projectPath: string }).projectPath,
              status: 'ready',
              prepared: { openedAt: Date.now(), config: [] },
            })
          }
          return Promise.resolve(undefined)
        }),
      },
    })

    function Harness({ target }: { target: PrepareTarget | null }) {
      usePrepareFor(target)
      return null
    }

    // Open Settings before mounting/changing project targets (simulating bulk migration behind Settings).
    act(() => openSettings('migration'))
    const view = render(
      <Harness
        target={{
          hostId: null,
          agentId: 'claude-code' as AgentId,
          projectPath: '/Users/me/code/proj-1',
          parentId: null,
        }}
      />,
      guard.rootOptions,
    )
    for (let i = 2; i <= 6; i++) {
      view.rerender(
        <Harness
          target={{
            hostId: null,
            agentId: 'claude-code' as AgentId,
            projectPath: `/Users/me/code/proj-${i}`,
            parentId: null,
          }}
        />,
      )
    }
    await settle()
    expect(prepareCalls).toHaveLength(0)

    // Closing Settings triggers a single prepare for the latest project target.
    act(() => closeSettings())
    await vi.waitFor(() => expect(prepareCalls).toHaveLength(1))
    expect((prepareCalls[0] as { projectPath: string }).projectPath).toBe('/Users/me/code/proj-6')
    guard.expectNoCrash('usePrepareFor Settings cover suppression')
  })

  it('shows a loading placeholder while opening a fresh Side Chat and writes quote before mounting (#12857)', async () => {
    const mainId = 'running'
    const oldSide = makeSideSummary('side-old', mainId, true)
    const newSideSummary = makeSideSummary('side-new', mainId, false)
    useSessionsStore.getState().upsert(oldSide)
    setSideWindow(mainId, {
      floats: [],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [],
      setup: { way: 'cached', readOnly: false, rereads: null },
      cannotAskHome: null,
      digesting: [],
    })

    let resolveSideOpen!: (summary: SessionSummary) => void
    const sideOpenPending = new Promise<SessionSummary>((resolve) => {
      resolveSideOpen = resolve
    })
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn((method: string) => {
          if (method === 'sessions.sideOpen') return sideOpenPending
          if (method === 'sessions.sideMark') return Promise.resolve(undefined)
          // What the new side chat's composer asks for besides.
          return new Promise(() => {})
        }),
      },
    })

    // Resolving sessions.sideOpen must write the quote draft BEFORE inserting side-new into floats.
    const seenDraftOnFloatAdd: string[] = []
    const unsub = useSidesStore.subscribe((state, prev) => {
      const nextWin = state.bySession[mainId]
      const prevWin = prev.bySession[mainId]
      if (
        nextWin?.floats.includes(newSideSummary.id) &&
        !prevWin?.floats.includes(newSideSummary.id)
      ) {
        seenDraftOnFloatAdd.push(readDraft(newSideSummary.id))
      }
    })

    act(() => {
      openNewSide(mainId, {
        home: 'float',
        passage: { text: 'Selected excerpt', entryId: 'e-1', start: 0, end: 16 },
      })
    })
    expect(sideWindowOf(mainId).pending).toHaveLength(1)
    expect(sideWindowOf(mainId).floats).toEqual([])

    const view = render(
      <TooltipProvider>
        <SideFloats sessionId={mainId} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    // Stale side chat must NOT mount while awaiting sessions.sideOpen; spinner placeholder shows.
    expect(view.container.querySelector('.ks-side__note')).not.toBeNull()
    expect(view.container.textContent).not.toContain('Previous side question')

    // Resolving sessions.sideOpen writes quote draft BEFORE adding side-new to floats.
    await act(async () => {
      resolveSideOpen(newSideSummary)
      await sideOpenPending
    })
    unsub()
    expect(sideWindowOf(mainId).pending).toHaveLength(0)
    expect(sideWindowOf(mainId).floats).toContain(newSideSummary.id)
    expect(seenDraftOnFloatAdd).toHaveLength(1)
    expect(seenDraftOnFloatAdd[0]).not.toBe('')

    toggleAllFloats(mainId)
    guard.expectNoCrash('SideFloats fresh open')
  })

  it('ignores late sideOpen and keeps focus on switched side chat during late sideDigest (#12451)', async () => {
    const mainId = 'running'
    const sideA = makeSideSummary('side-a', mainId, true)
    const sideB = makeSideSummary('side-b', mainId, true)
    const lateSide = makeSideSummary('side-late', mainId, false)
    useSessionsStore.getState().upsertMany([sideA, sideB])
    setSideWindow(mainId, {
      floats: [],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [],
      setup: { way: 'cached', readOnly: false, rereads: null },
      cannotAskHome: null,
      digesting: [],
    })

    let resolveSideOpen!: (summary: SessionSummary) => void
    const sideOpenPending = new Promise<SessionSummary>((resolve) => {
      resolveSideOpen = resolve
    })
    let resolveDigest!: (res: { text: string }) => void
    const digestPending = new Promise<{ text: string }>((resolve) => {
      resolveDigest = resolve
    })
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn((method: string) => {
          if (method === 'sessions.sideOpen') return sideOpenPending
          if (method === 'sessions.sideDigest') return digestPending
          return Promise.resolve(undefined)
        }),
      },
    })

    // 1. Start opening a fresh float, then switch that pending slot to sideB before sideOpen finishes.
    act(() => {
      openNewSide(mainId, { home: 'float' })
    })
    const pendingToken = sideWindowOf(mainId).pending[0]!.token
    act(() => {
      switchFloatSide(mainId, pendingToken, sideB.id)
    })
    await act(async () => {
      resolveSideOpen(lateSide)
      await sideOpenPending
    })
    // Late sideOpen must not overwrite or duplicate over sideB.
    expect(sideWindowOf(mainId).floats).toEqual([sideB.id])
    expect(sideWindowOf(mainId).pending).toEqual([])

    // 2. Start digesting sideA, then focus sideB before sideDigest resolves.
    act(() => {
      openInFloat(mainId, sideA.id)
    })
    let digestPromise!: Promise<void>
    act(() => {
      digestPromise = sumUpSide(mainId, sideA.id, 'float')
      useSidesStore.setState({ active: sideB.id })
    })
    await act(async () => {
      resolveDigest({ text: 'Summary from A' })
      await digestPromise
    })
    // Summary is written to the main draft, yet floats stay open and focus stays on sideB.
    expect(readDraft(mainId)).not.toBe('')
    expect(sideWindowOf(mainId).floats).toContain(sideB.id)
    expect(useSidesStore.getState().active).toBe(sideB.id)

    toggleAllFloats(mainId)
    guard.expectNoCrash('late sideOpen and sideDigest race guards')
  })

  it('keeps TopologyCard live with shared discovery and updates collapsed offline counts immediately (#12654)', async () => {
    seedTopology()
    useAccountStore.setState({
      status: {
        state: 'signed-in',
        account: { id: 'acc-1', email: 'dev@example.com', name: 'Dev' },
      } as never,
    })
    const discover = vi.fn().mockResolvedValue({ state: 'ok', hosts: [], computers: [] })
    Object.assign(window.kettu, {
      hosts: {
        ...originalHosts,
        discover,
      },
    })

    const view = render(<TopologyCard />, guard.rootOptions)
    await settle()

    // Compact TopologyCard must run discovery on mount just like expanded TopologyOverlay.
    expect(discover).toHaveBeenCalledTimes(1)
    // Initially 'old-tablet' is offline -> collapsed chip says "1 offline".
    expect(view.container.textContent).toContain('1 offline')

    // Bringing the paired device online immediately clears the collapsed "1 offline" count.
    act(() => {
      const current = useRemoteStore.getState().status!
      useRemoteStore.setState({
        status: {
          ...current,
          online: [...current.online, 'old-tablet'],
          sessions: [
            ...(current.sessions ?? []),
            {
              device: 'old-tablet',
              via: 'direct',
              address: '100.84.12.9',
              rtt: 12,
              since: 1_770_000_000_000,
              bytesIn: 1_000,
              bytesOut: 1_000,
            },
          ],
        },
      })
    })
    expect(view.container.textContent).not.toContain('1 offline')

    // Transitioning a paired host from offline -> online re-reads live discovery immediately.
    act(() => {
      const prev = useHostsStore.getState().status!
      useHostsStore.setState({
        status: {
          ...prev,
          hosts: prev.hosts!.map((entry) =>
            entry.id === 'build'
              ? { ...entry, connection: { state: 'online', peer: true } }
              : entry,
          ),
        },
      })
    })
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2))
    guard.expectNoCrash('TopologyCard live sync')
  })

  it('wakes on_demand SSH hosts from explicit New session opens and retryPrepare, not passive layout restores, and surfaces SSH failures (#12870)', async () => {
    const reconnect = vi.fn().mockResolvedValue({
      ok: false,
      reason: 'ssh_auth',
      detail: 'Permission denied (publickey).',
    })
    Object.assign(window.kettu, {
      hosts: {
        ...originalHosts,
        reconnect,
      },
    })
    useHostsStore.setState({
      status: {
        self: { name: 'This Mac', platform: 'darwin', version: '0.1.110', model: 'Mac' },
        hosts: [makeOnDemandHost({ state: 'offline', sshPaused: 'idle' })],
        plainTextKey: false,
        keyFailed: false,
      },
    })

    const remoteProject = onHost(REMOTE_HOST_ID, '/srv/app')

    // 1. Passive layout restore and automatic navigation must NOT wake the standby host.
    act(() => {
      restoreLayout(
        createLayout({
          kind: 'new',
          agentId: 'claude-code' as AgentId,
          projectPath: remoteProject,
          noProject: false,
        }),
      )
      withAutomaticNavigation(() => openNewSession(remoteProject, null))
    })
    expect(reconnect).not.toHaveBeenCalled()

    // 2. Explicit New session open wakes the standby on_demand host.
    act(() => openNewSession(remoteProject, null))
    expect(reconnect).toHaveBeenCalledTimes(1)
    expect(reconnect).toHaveBeenLastCalledWith(REMOTE_HOST_ID)
    await settle()

    // 3. Explicit project pick on that host wakes it too once settled.
    act(() => chooseNewSessionProject(remoteProject))
    expect(reconnect).toHaveBeenCalledTimes(2)
    await settle()

    // 4. retryPrepare wakes the on_demand host (including after sshFailure) and surfaces SSH failure.
    const failedHost = makeOnDemandHost({
      state: 'offline',
      sshFailure: { problem: 'auth', detail: 'Permission denied (publickey).' },
    })
    useHostsStore.setState((s) => ({
      status: s.status ? { ...s.status, hosts: [failedHost] } : null,
    }))
    expect(connectionText(i18n.getFixedT('en', 'settings'), failedHost)).toContain(
      'SSH authentication failed',
    )

    // Seed target in prepared.ts via prepareFor while rejecting sessions.prepare, then call retryPrepare.
    const prepareRpc = vi.fn().mockRejectedValue({
      name: 'PortRequestError',
      code: 'host_offline',
      message: 'This computer is not connected',
    })
    Object.assign(window.kettu, {
      agents: { ...originalAgents, request: prepareRpc },
      hosts: { ...originalHosts, reconnect, request: prepareRpc },
    })
    prepareFor({
      hostId: REMOTE_HOST_ID,
      agentId: 'claude-code' as AgentId,
      projectPath: remoteProject,
      parentId: null,
    })
    await settle()

    const beforeRetry = reconnect.mock.calls.length
    act(() => retryPrepare())
    await vi.waitFor(() => expect(reconnect.mock.calls.length).toBe(beforeRetry + 1))
    await vi.waitFor(() => {
      expect(useAgentOptionsStore.getState().prepared?.opening).toBe(false)
      expect(useAgentOptionsStore.getState().prepared?.error).toContain('SSH authentication failed')
    })
    guard.expectNoCrash('On-demand SSH wake and failure surfacing')
  })
})
