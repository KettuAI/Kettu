import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { browserExtensionDismissId } from './browser-extension-updates'
import { skippedAgentVersion, updateAgents, updateOffer } from './agent-update-offer'
import {
  collectCancellableHarnessTargets,
  collectFleetProgramCommands,
  deriveFleetCardGroups,
  deriveFleetCombinedView,
  deriveFleetHarnessSummary,
  deriveFleetPopoverSections,
  FLEET_UPDATE_ROW,
  fleetClientDismissId,
  fleetHarnessDismissId,
  fleetHarnessRowId,
  fleetHarnessKey,
  fleetHarnessNowTargetOf,
  fleetNodeRowId,
  fleetTaskRowId,
  isLocalUpdateDismissed,
  MultiHostHarnessQueue,
  parseFleetHarnessKey,
  resolveActiveWaitingHarnessTarget,
  resolveFleetUpdatesNavigation,
  resolveHarnessListUpdateAction,
  shouldMountFleetSidebarSurface,
  type FleetHarnessBatchEntry,
  type FleetHarnessHostInput,
  type FleetHarnessTarget,
  type MultiHostHarnessRunControl,
} from './fleet-harness-updates'
import { deriveFleetNode, deriveFleetSummary } from './fleet-updates'
import type { HostInfo } from './remote/host-admin'
import { settingsPlace } from './settings-catalog'
import type { AgentId, HarnessId } from './thread'

function makeAgent(id: AgentId, overrides: Partial<AgentStatus> = {}): AgentStatus {
  const harnessId = (overrides.harnessId ?? id.split('~')[0]) as HarnessId
  return {
    id,
    harnessId,
    harnessName: overrides.harnessName ?? id,
    name: overrides.name ?? id,
    isDefault: overrides.isDefault ?? !id.includes('~'),
    registered: overrides.registered ?? true,
    disabled: false,
    hidden: false,
    uninstalled: false,
    state: 'ready',
    version: '1.0.0',
    package: null,
    release: null,
    cli: null,
    update: null,
    updateCheckedAt: 1_700_000_000_000,
    updateSkipped: false,
    task: null,
    ...overrides,
  } as unknown as AgentStatus
}

function makeHostInput(
  overrides: Partial<FleetHarnessHostInput> & { hostId: string | null; hostName: string },
): FleetHarnessHostInput {
  return {
    platform: overrides.isSelf ? 'darwin' : 'linux',
    isSelf: overrides.hostId === null,
    online: true,
    statuses: [],
    ...overrides,
  }
}

describe('fleetHarnessKey & parseFleetHarnessKey', () => {
  it('round-trips local and remote host keys cleanly', () => {
    const localKey = fleetHarnessKey(null, 'claude-code')
    const remoteKey = fleetHarnessKey('host-1', 'codex')
    expect(localKey).not.toBe(remoteKey)
    expect(parseFleetHarnessKey(localKey)).toEqual({ hostId: null, agentId: 'claude-code' })
    expect(parseFleetHarnessKey(remoteKey)).toEqual({ hostId: 'host-1', agentId: 'codex' })
    expect(parseFleetHarnessKey('invalid')).toBeNull()
  })
})

describe('deriveFleetHarnessSummary', () => {
  it('aggregates local and multiple online remote hosts while excluding offline and unauthenticated hosts', () => {
    const localClaude = makeAgent('claude-code', {
      harnessName: 'Claude Code',
      version: '2.4.0',
      package: {
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.2.1',
        installed: true,
        isSdk: true,
      },
      update: { adapterVersion: '0.2.2', cliVersion: '2.5.0' },
    })
    const localClaudeWork = makeAgent('claude-code~work' as AgentId, {
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      isDefault: false,
      version: '2.4.0',
      package: {
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.2.1',
        installed: true,
        isSdk: true,
      },
      update: { adapterVersion: '0.2.2', cliVersion: '2.5.0' },
    })
    const remoteACodex = makeAgent('codex', {
      harnessName: 'Codex',
      version: '0.30.0',
      cli: {
        command: 'codex',
        installed: {
          path: '/usr/local/bin/codex',
          version: '0.30.0',
          variable: null,
          problem: null,
        },
        method: 'npm',
        update: { version: '0.31.0', command: 'npm install -g @openai/codex@latest' },
      },
    })
    const remoteBClaude = makeAgent('claude-code', {
      harnessName: 'Claude Code',
      version: '2.3.0',
      cli: {
        command: 'claude',
        installed: { path: '/opt/bin/claude', version: '2.3.0', variable: null, problem: null },
        method: null,
        update: null,
        newerVersion: '2.5.0',
      },
    })
    const offlineCodex = makeAgent('codex', {
      harnessName: 'Codex',
      version: '0.29.0',
      cli: {
        command: 'codex',
        installed: { path: '/usr/bin/codex', version: '0.29.0', variable: null, problem: null },
        method: 'npm',
        update: { version: '0.31.0', command: 'npm install -g @openai/codex@latest' },
      },
    })

    const summary = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({
          hostId: 'host-b',
          hostName: 'GPU Box',
          online: true,
          statuses: [remoteBClaude],
        }),
        makeHostInput({
          hostId: 'host-offline',
          hostName: 'Offline Server',
          online: false,
          statuses: [offlineCodex],
        }),
        makeHostInput({
          hostId: null,
          hostName: 'Mac Studio',
          isSelf: true,
          online: true,
          // Duplicate default entry should be deduplicated cleanly.
          statuses: [localClaude, localClaude, localClaudeWork],
          runningByHarness: { 'claude-code': 1 },
        }),
        makeHostInput({
          hostId: 'host-a',
          hostName: 'Build Linux',
          online: true,
          statuses: [remoteACodex],
          runningByHarness: { codex: 2 },
        }),
        // Duplicate host entry should be deduplicated cleanly.
        makeHostInput({
          hostId: 'host-a',
          hostName: 'Build Linux',
          online: true,
          statuses: [remoteACodex],
        }),
      ],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })

    // Self comes first, then online remote hosts sorted by display name; offline host excluded.
    expect(summary.groups.map((g) => g.hostId)).toEqual([null, 'host-a', 'host-b'])
    expect(summary.items).toHaveLength(3)

    // Local Claude Code deduplicated (only 1 item), counts 2 visible agents, package route, no confirm.
    const selfItem = summary.items[0]!
    expect(selfItem).toMatchObject({
      hostId: null,
      agentId: 'claude-code',
      phase: 'available',
      canTrigger: true,
      requiresConfirm: false,
      route: 'package',
      agents: 2,
      running: 1,
    })

    // Remote A Codex is a self-managed CLI with runnable command -> confirm required & triggerable.
    const remoteAItem = summary.items[1]!
    expect(remoteAItem).toMatchObject({
      hostId: 'host-a',
      hostName: 'Build Linux',
      agentId: 'codex',
      phase: 'available',
      canTrigger: true,
      requiresConfirm: true,
      route: 'cli',
      command: 'npm install -g @openai/codex@latest',
      running: 2,
    })

    // Remote B Claude has newerVersion but no runnable command -> manual only, not triggerable.
    const remoteBItem = summary.items[2]!
    expect(remoteBItem).toMatchObject({
      hostId: 'host-b',
      hostName: 'GPU Box',
      agentId: 'claude-code',
      phase: 'manual',
      canTrigger: false,
      requiresConfirm: false,
      from: '2.3.0',
      to: '2.5.0',
    })

    // Cross-host version skew detected for claude-code (2.4.0 local vs 2.3.0 on GPU Box).
    expect(summary.versionSkewHarnesses).toEqual(['claude-code'])
    expect(summary.counts).toMatchObject({
      total: 3,
      triggerable: 2,
      remoteTriggerable: 1,
      confirmRequired: 1,
      manual: 1,
    })
    expect(summary.hasRemoteItems).toBe(true)
    expect(summary.hasRemoteActionable).toBe(true)
    expect(summary.fingerprint).toBeTruthy()
  })

  it('tracks active, waiting, failed (task and request error), skipped, and completed batch items', () => {
    const hostA = makeHostInput({
      hostId: 'host-a',
      hostName: 'Linux A',
      online: true,
      statuses: [
        makeAgent('claude-code', {
          harnessName: 'Claude Code',
          version: '2.4.0',
          package: { name: 'sdk', version: '0.1.0', installed: true, isSdk: true },
          update: { adapterVersion: '0.2.0', cliVersion: '2.5.0' },
          task: {
            kind: 'update',
            state: 'running',
            command: 'npm i sdk@0.2.0',
            method: null,
            progress: ['downloading...'],
            error: null,
          },
        }),
        makeAgent('codex', {
          harnessName: 'Codex',
          version: '0.30.0',
          cli: {
            command: 'codex',
            installed: { path: '/usr/bin/codex', version: '0.30.0', variable: null, problem: null },
            method: 'npm',
            update: { version: '0.31.0', command: 'npm i -g @openai/codex' },
          },
        }),
        makeAgent('pi', {
          harnessName: 'Pi',
          version: '1.0.0',
          package: { name: '@mariozechner/pi-coding-agent', version: '1.0.0', installed: true },
          update: { adapterVersion: '1.1.0', cliVersion: '1.1.0' },
          updateSkipped: true,
        }),
        makeAgent('opencode', {
          harnessName: 'OpenCode',
          version: '0.5.0',
          package: { name: 'opencode-ai', version: '0.5.0', installed: true },
          update: { adapterVersion: '0.6.0', cliVersion: '0.6.0' },
        }),
      ],
      taskErrors: {
        opencode: { kind: 'update', message: 'Host disconnected' },
      },
      runningByHarness: { codex: 1 },
    })

    const doneBatchEntry: FleetHarnessBatchEntry = {
      key: fleetHarnessKey('host-a', 'gemini'),
      hostId: 'host-a',
      hostName: 'Linux A',
      agentId: 'gemini',
      harnessId: 'gemini',
      name: 'Gemini CLI',
      from: '0.1.0',
      to: '0.2.0',
      command: null,
      ended: 'updated',
    }

    const summary = deriveFleetHarnessSummary({
      hosts: [hostA],
      waiting: [fleetHarnessKey('host-a', 'codex')],
      queued: [],
      installing: [fleetHarnessKey('host-a', 'claude-code')],
      batch: [doneBatchEntry],
    })

    const byAgent = new Map(summary.items.map((item) => [item.agentId, item]))
    expect(byAgent.get('claude-code')?.phase).toBe('installing')
    expect(byAgent.get('claude-code')?.output).toEqual(['downloading...'])
    expect(byAgent.get('codex')?.phase).toBe('waiting')
    expect(byAgent.get('codex')?.running).toBe(1)
    expect(byAgent.get('pi')?.phase).toBe('skipped')
    expect(byAgent.get('pi')?.canTrigger).toBe(false)
    expect(byAgent.get('opencode')?.phase).toBe('failed')
    expect(byAgent.get('opencode')?.failure?.error).toBe('Host disconnected')
    expect(byAgent.get('gemini')?.phase).toBe('updated')
    expect(summary.hasInstallingOrQueued).toBe(true)
    expect(summary.installingHosts).toEqual(['host-a'])
  })
})

describe('collectFleetProgramCommands', () => {
  it('deduplicates commands per host while preserving identical commands across different hosts', () => {
    const commands = collectFleetProgramCommands([
      {
        hostId: null,
        hostName: 'Mac Studio',
        agentId: 'codex',
        name: 'Codex',
        command: 'npm install -g @openai/codex@latest',
      },
      {
        hostId: 'host-a',
        hostName: 'Linux A',
        agentId: 'codex',
        name: 'Codex',
        command: 'npm install -g @openai/codex@latest',
      },
      {
        hostId: 'host-a',
        hostName: 'Linux A',
        agentId: 'codex',
        name: 'Codex',
        command: 'npm install -g @openai/codex@latest',
      },
      {
        hostId: 'host-b',
        hostName: 'Linux B',
        agentId: 'codex',
        name: 'Codex',
        command: 'npm install -g @openai/codex@latest',
      },
      {
        hostId: 'host-b',
        hostName: 'Linux B',
        agentId: 'claude-code',
        name: 'Claude Code',
        command: null,
      },
    ])

    expect(commands).toHaveLength(3)
    expect(commands.map((c) => c.hostId)).toEqual([null, 'host-a', 'host-b'])
  })
})

describe('MultiHostHarnessQueue', () => {
  it('serializes updates within the same host while running different hosts in parallel', async () => {
    const resolvers = new Map<string, () => void>()
    const started: string[] = []
    const finished: string[] = []
    let watchCb: (() => void) | null = null

    const queue = new MultiHostHarnessQueue({
      run: async ({ hostId, agentId }) => {
        const key = fleetHarnessKey(hostId, agentId)
        started.push(key)
        await new Promise<void>((resolve) => {
          resolvers.set(key, resolve)
        })
        finished.push(key)
      },
      busy: () => 0,
      watch: (cb) => {
        watchCb = cb
        return () => {
          watchCb = null
        }
      },
      changed: () => {},
    })

    queue.request([
      { hostId: null, agentId: 'claude-code' },
      { hostId: null, agentId: 'codex' },
      { hostId: 'host-a', agentId: 'claude-code' },
      { hostId: 'host-a', agentId: 'codex' },
      { hostId: 'host-b', agentId: 'claude-code' },
    ])

    // First item on each of the 3 hosts starts concurrently; second items on local & host-a stay queued.
    expect(started).toEqual([
      fleetHarnessKey(null, 'claude-code'),
      fleetHarnessKey('host-a', 'claude-code'),
      fleetHarnessKey('host-b', 'claude-code'),
    ])
    expect(queue.state().queued).toEqual([
      fleetHarnessKey(null, 'codex'),
      fleetHarnessKey('host-a', 'codex'),
    ])
    expect(watchCb).toBeNull()

    // Completing host-a's first update immediately launches host-a's second without waiting for local.
    resolvers.get(fleetHarnessKey('host-a', 'claude-code'))!()
    await Promise.resolve()
    await Promise.resolve()

    expect(started).toContain(fleetHarnessKey('host-a', 'codex'))
    expect(started).not.toContain(fleetHarnessKey(null, 'codex'))

    // Finish remaining tasks cleanly.
    for (const resolve of resolvers.values()) resolve()
    await Promise.resolve()
    await Promise.resolve()
    resolvers.get(fleetHarnessKey(null, 'codex'))?.()
    resolvers.get(fleetHarnessKey('host-a', 'codex'))?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(finished).toHaveLength(5)
  })

  it('scopes idle-wait protection strictly to (hostId, harnessId) and resumes when sessions finish', async () => {
    const busyCounts = new Map<string, number>([[fleetHarnessKey('host-a', 'claude-code'), 2]])
    const started: string[] = []
    let onSessionsChanged: (() => void) | null = null
    const states: ReturnType<MultiHostHarnessQueue['state']>[] = []

    const queue = new MultiHostHarnessQueue({
      run: async ({ hostId, agentId }) => {
        started.push(fleetHarnessKey(hostId, agentId))
      },
      busy: (hostId, agentId) => busyCounts.get(fleetHarnessKey(hostId, agentId)) ?? 0,
      watch: (cb) => {
        onSessionsChanged = cb
        return () => {
          onSessionsChanged = null
        }
      },
      changed: (s) => states.push(s),
    })

    queue.request([
      { hostId: null, agentId: 'claude-code' },
      { hostId: 'host-a', agentId: 'claude-code' },
      { hostId: 'host-a', agentId: 'codex' },
    ])

    // Local claude-code and host-a codex run immediately; host-a claude-code waits!
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toEqual([
      fleetHarnessKey(null, 'claude-code'),
      fleetHarnessKey('host-a', 'codex'),
    ])
    expect(queue.state().waiting).toEqual([fleetHarnessKey('host-a', 'claude-code')])
    expect(onSessionsChanged).not.toBeNull()

    // Sessions end on host-a claude-code -> triggers automatically and unwatches sessions.
    busyCounts.set(fleetHarnessKey('host-a', 'claude-code'), 0)
    onSessionsChanged!()
    await Promise.resolve()
    await Promise.resolve()

    expect(started).toContain(fleetHarnessKey('host-a', 'claude-code'))
    expect(queue.state()).toEqual({ waiting: [], queued: [], installing: [] })
    expect(onSessionsChanged).toBeNull()
    expect(states.length).toBeGreaterThan(0)
  })

  it('re-checks busy before starting a queued update and supports force-now and offline host drop', async () => {
    const busyCounts = new Map<string, number>()
    const online = new Map<string, boolean>([
      ['host-a', true],
      ['host-b', true],
    ])
    const resolvers = new Map<string, () => void>()
    const started: string[] = []

    const queue = new MultiHostHarnessQueue({
      run: async ({ hostId, agentId }) => {
        const key = fleetHarnessKey(hostId, agentId)
        started.push(key)
        await new Promise<void>((resolve) => {
          resolvers.set(key, resolve)
        })
      },
      busy: (hostId, agentId) => busyCounts.get(fleetHarnessKey(hostId, agentId)) ?? 0,
      isOnline: (hostId) => (hostId === null ? true : online.get(hostId) === true),
      watch: () => () => {},
      changed: () => {},
    })

    // Queue two harnesses on host-a and one on host-b (which is busy).
    busyCounts.set(fleetHarnessKey('host-b', 'codex'), 1)
    queue.request([
      { hostId: 'host-a', agentId: 'claude-code' },
      { hostId: 'host-a', agentId: 'codex' },
      { hostId: 'host-b', agentId: 'codex' },
      // Offline host request is ignored cleanly.
      { hostId: 'host-offline', agentId: 'codex' },
    ])

    expect(started).toEqual([fleetHarnessKey('host-a', 'claude-code')])
    expect(queue.state().waiting).toEqual([fleetHarnessKey('host-b', 'codex')])

    // While host-a claude-code installs, a new codex session starts on host-a!
    busyCounts.set(fleetHarnessKey('host-a', 'codex'), 1)
    resolvers.get(fleetHarnessKey('host-a', 'claude-code'))!()
    await Promise.resolve()
    await Promise.resolve()

    // host-a codex MUST move to waiting instead of interrupting the new session!
    expect(started).toEqual([fleetHarnessKey('host-a', 'claude-code')])
    expect(queue.state().waiting).toContain(fleetHarnessKey('host-a', 'codex'))

    // host-b disconnects -> dropHost clears its waiting entry without touching host-a.
    online.set('host-b', false)
    queue.dropHost('host-b')
    expect(queue.state().waiting).toEqual([fleetHarnessKey('host-a', 'codex')])

    // Explicit `now: true` overrides busy wait for host-a codex.
    queue.request([{ hostId: 'host-a', agentId: 'codex' }], { now: true })
    expect(started).toContain(fleetHarnessKey('host-a', 'codex'))
    resolvers.get(fleetHarnessKey('host-a', 'codex'))!()
    await Promise.resolve()
    await Promise.resolve()
    expect(queue.state()).toEqual({ waiting: [], queued: [], installing: [] })
  })

  it('supports holdWaiting when pre-flight remote probe discovers running sessions', async () => {
    let busy = 0
    const runSpy = vi.fn(async (target: FleetHarnessTarget) => {
      if (target.hostId === 'host-a' && runSpy.mock.calls.length === 1) {
        busy = 1
        queue.holdWaiting(target.hostId, target.agentId)
      }
    })
    let onWatch: (() => void) | null = null
    const queue = new MultiHostHarnessQueue({
      run: runSpy,
      busy: () => busy,
      watch: (cb) => {
        onWatch = cb
        return () => {
          onWatch = null
        }
      },
      changed: () => {},
    })

    queue.request([{ hostId: 'host-a', agentId: 'claude-code' }])
    await Promise.resolve()
    await Promise.resolve()
    expect(queue.state().waiting).toEqual([fleetHarnessKey('host-a', 'claude-code')])
    expect(onWatch).not.toBeNull()
    onWatch!()
    await Promise.resolve()
    expect(runSpy).toHaveBeenCalledTimes(1)

    busy = 0
    onWatch!()
    await Promise.resolve()
    await Promise.resolve()
    expect(runSpy).toHaveBeenCalledTimes(2)
  })

  it('invalidates the active run token on stop and isolates superseded runs from newer ones', async () => {
    const runs: Array<{
      target: FleetHarnessTarget
      control: MultiHostHarnessRunControl
      resolve: () => void
    }> = []
    let busyCodex = 0
    let busyPi = 1

    const queue = new MultiHostHarnessQueue({
      run: async (target, control) => {
        await new Promise<void>((resolve) => {
          runs.push({ target, control, resolve })
        })
      },
      busy: (hostId, agentId) => {
        if (hostId === 'host-a' && agentId === 'pi') return busyPi
        if (hostId === 'host-a' && agentId === 'codex') return busyCodex
        return 0
      },
      watch: () => () => {},
      changed: () => {},
    })

    // Start codex (installing), queue claude-code behind it, and keep pi waiting on host-a,
    // plus an independent codex update on host-b.
    queue.request([
      { hostId: 'host-a', agentId: 'codex' },
      { hostId: 'host-a', agentId: 'claude-code' },
      { hostId: 'host-a', agentId: 'pi' },
      { hostId: 'host-b', agentId: 'codex' },
    ])

    expect(runs).toHaveLength(2)
    const runHostA1 = runs[0]!
    const runHostB = runs[1]!
    expect(runHostA1.control.isActive()).toBe(true)
    expect(runHostB.control.isActive()).toBe(true)
    expect(queue.isInstalling('host-a', 'codex')).toBe(true)

    const genBeforeStop = queue.cancellationVersion('host-a', 'codex')
    const genOtherHost = queue.cancellationVersion('host-b', 'codex')

    // Stop host-a codex while its run is still pending.
    const removed = queue.stop('host-a', 'codex')
    expect(removed).toEqual([
      fleetHarnessKey('host-a', 'codex'),
      fleetHarnessKey('host-a', 'claude-code'),
    ])
    expect(runHostA1.control.isActive()).toBe(false)
    expect(runHostB.control.isActive()).toBe(true)
    expect(queue.isInstalling('host-a', 'codex')).toBe(false)
    expect(queue.state()).toEqual({
      waiting: [fleetHarnessKey('host-a', 'pi')],
      queued: [],
      installing: [fleetHarnessKey('host-b', 'codex')],
    })
    expect(queue.cancellationVersion('host-a', 'codex')).toBeGreaterThan(genBeforeStop)
    expect(queue.cancellationVersion('host-b', 'codex')).toBe(genOtherHost)

    // Stale holdWaiting with the invalidated runId is ignored.
    busyCodex = 1
    queue.holdWaiting('host-a', 'codex', runHostA1.control.runId)
    expect(queue.state().waiting).toEqual([fleetHarnessKey('host-a', 'pi')])

    // Start a fresh codex run on host-a BEFORE runHostA1 resolves.
    busyCodex = 0
    queue.request([{ hostId: 'host-a', agentId: 'codex' }])
    expect(runs).toHaveLength(3)
    const runHostA2 = runs[2]!
    expect(runHostA2.control.runId).toBeGreaterThan(runHostA1.control.runId)
    expect(runHostA2.control.isActive()).toBe(true)

    // Queue another item behind runHostA2, then let stale runHostA1 finish.
    queue.request([{ hostId: 'host-a', agentId: 'claude-code' }])
    runHostA1.resolve()
    await Promise.resolve()
    await Promise.resolve()

    // Stale runHostA1 MUST NOT clear runHostA2's installing slot or start claude-code early.
    expect(runHostA2.control.isActive()).toBe(true)
    expect(runs).toHaveLength(3)
    expect(queue.state().installing).toEqual([
      fleetHarnessKey('host-a', 'codex'),
      fleetHarnessKey('host-b', 'codex'),
    ])
    expect(queue.state().queued).toEqual([fleetHarnessKey('host-a', 'claude-code')])

    // Finishing runHostA2 advances cleanly to claude-code.
    runHostA2.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(runs).toHaveLength(4)
    expect(runs[3]!.target).toEqual({ hostId: 'host-a', agentId: 'claude-code' })
    expect(runs[3]!.control.isActive()).toBe(true)

    // Clean up remaining active runs.
    busyPi = 0
    queue.cancel()
    expect(runHostB.control.isActive()).toBe(false)
    expect(runs[3]!.control.isActive()).toBe(false)
    expect(queue.state()).toEqual({ waiting: [], queued: [], installing: [] })
  })

  it('invalidates active runs on cancel(hostId), dropHost, and forget while draining remaining queued items', async () => {
    const runs: Array<{
      target: FleetHarnessTarget
      control: MultiHostHarnessRunControl
      resolve: () => void
    }> = []

    const queue = new MultiHostHarnessQueue({
      run: async (target, control) => {
        await new Promise<void>((resolve) => {
          runs.push({ target, control, resolve })
        })
      },
      busy: () => 0,
      watch: () => () => {},
      changed: () => {},
    })

    queue.request([
      { hostId: 'host-a', agentId: 'codex' },
      { hostId: 'host-a', agentId: 'claude-code' },
      { hostId: 'host-b', agentId: 'codex' },
      { hostId: 'host-c', agentId: 'codex' },
    ])
    expect(runs).toHaveLength(3)
    const [runA, runB, runC] = runs

    // Forgetting the active installing target on host-a cancels it and immediately drains claude-code.
    queue.forget('host-a', 'codex')
    expect(runA!.control.isActive()).toBe(false)
    expect(runs).toHaveLength(4)
    const runAClaude = runs[3]!
    expect(runAClaude.target).toEqual({ hostId: 'host-a', agentId: 'claude-code' })
    expect(runAClaude.control.isActive()).toBe(true)

    // Host-scoped cancel clears host-a only without touching host-b or host-c.
    queue.cancel('host-a')
    expect(runAClaude.control.isActive()).toBe(false)
    expect(runB!.control.isActive()).toBe(true)
    expect(runC!.control.isActive()).toBe(true)

    // dropHost invalidates host-b's active run and clears its installing slot.
    const genB = queue.cancellationVersion('host-b', 'codex')
    queue.dropHost('host-b')
    expect(runB!.control.isActive()).toBe(false)
    expect(queue.cancellationVersion('host-b', 'codex')).toBeGreaterThan(genB)
    expect(queue.state().installing).toEqual([fleetHarnessKey('host-c', 'codex')])

    // Resolving cancelled runs does not affect host-c.
    runA!.resolve()
    runAClaude.resolve()
    runB!.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(runC!.control.isActive()).toBe(true)
    expect(queue.state().installing).toEqual([fleetHarnessKey('host-c', 'codex')])

    runC!.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(queue.state()).toEqual({ waiting: [], queued: [], installing: [] })
  })
})

describe('deriveFleetCombinedView & self restart holding', () => {
  it('shows sidebar card for remote-only harness updates and respects dismissKey until offers change', () => {
    const emptyClients = deriveFleetSummary([], { checkingAll: false, batchActive: false })
    const remoteHarnesses = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({
          hostId: 'host-a',
          hostName: 'Linux A',
          online: true,
          statuses: [
            makeAgent('codex', {
              harnessName: 'Codex',
              version: '0.30.0',
              cli: {
                command: 'codex',
                installed: {
                  path: '/usr/bin/codex',
                  version: '0.30.0',
                  variable: null,
                  problem: null,
                },
                method: 'npm',
                update: { version: '0.31.0', command: 'npm i -g @openai/codex' },
              },
            }),
          ],
        }),
      ],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })

    const active = deriveFleetCombinedView(emptyClients, remoteHarnesses, {
      dismissedKey: null,
      batchActive: false,
    })
    expect(active.shouldShowSidebar).toBe(true)
    expect(active.shouldShowSettingsCard).toBe(true)
    expect(active.overallPhase).toBe('available')
    expect(active.totalTriggerable).toBe(1)
    expect(active.dismissKey).toBeTruthy()

    // Dismissing with the current fingerprint hides the sidebar banner.
    const dismissed = deriveFleetCombinedView(emptyClients, remoteHarnesses, {
      dismissedKey: active.dismissKey,
      batchActive: false,
    })
    expect(dismissed.shouldShowSidebar).toBe(false)
    expect(dismissed.shouldShowSettingsCard).toBe(true)
  })

  it('allows dismissing attention and self_ready sidebar banners and resurfaces on new issues', () => {
    const failedRemote = deriveFleetNode({
      id: 'h1',
      name: 'JJJJdesktop',
      platform: 'win32',
      isSelf: false,
      currentVersion: '0.1.66',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.66',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        state: { kind: 'error', message: 'download timed out', manual: false },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.67',
      inBatch: true,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })
    const attentionClients = deriveFleetSummary([failedRemote], {
      checkingAll: false,
      batchActive: true,
    })
    const emptyHarnesses = deriveFleetHarnessSummary({
      hosts: [],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })

    const shown = deriveFleetCombinedView(attentionClients, emptyHarnesses, {
      dismissedKey: null,
      batchActive: true,
    })
    expect(shown.overallPhase).toBe('attention')
    expect(shown.shouldShowSidebar).toBe(true)
    expect(shown.dismissKey).toBeTruthy()
    expect(shown.activeDismissIds).toEqual([fleetClientDismissId('h1', '0.1.67')])

    const hidden = deriveFleetCombinedView(attentionClients, emptyHarnesses, {
      dismissedKey: shown.dismissKey,
      dismissedTaskIds: shown.activeDismissIds,
      batchActive: true,
    })
    expect(hidden.shouldShowSidebar).toBe(false)
    expect(hidden.shouldShowSettingsCard).toBe(true)

    // Volatile error wording or confirmation requestId churn on the SAME host & version MUST NOT
    // bounce the dismissed card back.
    const nextFailedSameVersion = deriveFleetNode({
      id: 'h1',
      name: 'JJJJdesktop',
      platform: 'win32',
      isSelf: false,
      currentVersion: '0.1.66',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.66',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        state: { kind: 'error', message: 'checksum mismatch', manual: false },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.67',
      inBatch: true,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })
    const stillDismissed = deriveFleetCombinedView(
      deriveFleetSummary([nextFailedSameVersion], { checkingAll: false, batchActive: true }),
      emptyHarnesses,
      {
        dismissedKey: shown.dismissKey,
        dismissedTaskIds: shown.activeDismissIds,
        batchActive: true,
      },
    )
    expect(stillDismissed.activeDismissIds).toEqual(shown.activeDismissIds)
    expect(stillDismissed.shouldShowSidebar).toBe(false)

    // A newer version or brand-new failing host produces a new task ID and resurfaces cleanly.
    const newerVersionNode = deriveFleetNode({
      id: 'h1',
      name: 'JJJJdesktop',
      platform: 'win32',
      isSelf: false,
      currentVersion: '0.1.66',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.66',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        state: { kind: 'error', message: 'download timed out', manual: false },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.68',
      inBatch: true,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })
    const resurfaced = deriveFleetCombinedView(
      deriveFleetSummary([newerVersionNode], { checkingAll: false, batchActive: true }),
      emptyHarnesses,
      {
        dismissedKey: shown.dismissKey,
        dismissedTaskIds: shown.activeDismissIds,
        batchActive: true,
      },
    )
    expect(resurfaced.activeDismissIds).toEqual([fleetClientDismissId('h1', '0.1.68')])
    expect(resurfaced.shouldShowSidebar).toBe(true)
  })

  it('keeps dismissed when remaining tasks shrink to a subset and suppresses covered local card items', () => {
    const dismissedIds = [
      fleetClientDismissId(null, '0.1.73'),
      fleetClientDismissId('h1', '0.1.73'),
      fleetHarnessDismissId(null, 'codex', '0.177.4'),
    ]
    const onlyH1Remaining = deriveFleetNode({
      id: 'h1',
      name: 'Windows PC',
      platform: 'win32',
      isSelf: false,
      currentVersion: '0.1.72',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.72',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        state: { kind: 'ready', version: '0.1.73' },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.73',
      inBatch: false,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })
    const emptyHarnesses = deriveFleetHarnessSummary({
      hosts: [],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })

    const subsetView = deriveFleetCombinedView(
      deriveFleetSummary([onlyH1Remaining], { checkingAll: false, batchActive: false }),
      emptyHarnesses,
      { dismissedKey: null, dismissedTaskIds: dismissedIds, batchActive: false },
    )
    expect(subsetView.shouldShowSidebar).toBe(false)

    // Covered local update items stay suppressed; a newer local version resurfaces immediately.
    expect(
      isLocalUpdateDismissed(
        [fleetClientDismissId(null, '0.1.73'), fleetHarnessDismissId(null, 'codex', '0.177.4')],
        dismissedIds,
      ),
    ).toBe(true)
    expect(isLocalUpdateDismissed([fleetClientDismissId(null, '0.1.74')], dismissedIds)).toBe(false)
    expect(isLocalUpdateDismissed([], dismissedIds)).toBe(false)
  })

  it('allows dismissing a done-phase sidebar banner that still has a manual/old_daemon task', () => {
    const updatedRemote = deriveFleetNode({
      id: 'h1',
      name: 'MacBook',
      platform: 'darwin',
      isSelf: false,
      currentVersion: '0.1.67',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.67',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: '0.1.66',
        restartWhenIdle: null,
        state: { kind: 'idle', checkedAt: 1_700_000_000_000 },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: '0.1.66',
      completedToVersion: '0.1.67',
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.67',
      inBatch: true,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })
    const manualRemote = deriveFleetNode({
      id: 'h2',
      name: 'JJJJdesktop',
      platform: 'win32',
      isSelf: false,
      currentVersion: '0.1.66',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.66',
        mode: 'link',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        state: { kind: 'available', version: '0.1.67', mode: 'link' },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.67',
      inBatch: false,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })
    const summary = deriveFleetSummary([updatedRemote, manualRemote], {
      checkingAll: false,
      batchActive: true,
    })
    const emptyHarnesses = deriveFleetHarnessSummary({
      hosts: [],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })

    const shown = deriveFleetCombinedView(summary, emptyHarnesses, {
      dismissedKey: null,
      batchActive: true,
    })
    expect(shown.overallPhase).toBe('done')
    expect(shown.shouldShowSidebar).toBe(true)
    expect(shown.dismissKey).toContain(fleetClientDismissId('h2', '0.1.67'))

    const hidden = deriveFleetCombinedView(summary, emptyHarnesses, {
      dismissedKey: shown.dismissKey,
      batchActive: true,
    })
    expect(hidden.shouldShowSidebar).toBe(false)
    expect(hidden.shouldShowSettingsCard).toBe(true)
  })

  it('holds local self restart while remote harness updates are actively installing', () => {
    const selfReadyNode = deriveFleetNode({
      id: null,
      name: 'Mac Studio',
      platform: 'darwin',
      isSelf: true,
      currentVersion: '0.1.60',
      connection: null,
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.60',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        state: { kind: 'ready', version: '0.1.61' },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.61',
      inBatch: true,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })

    const heldClients = deriveFleetSummary([selfReadyNode], {
      checkingAll: false,
      batchActive: true,
      extraRemoteBlocking: true,
      extraRemoteBlockingHosts: ['Linux Box'],
    })
    expect(heldClients.shouldHoldSelfRestart).toBe(true)
    expect(heldClients.selfRestartHoldHosts).toEqual(['Linux Box'])
    expect(heldClients.overallPhase).toBe('running')

    const settledClients = deriveFleetSummary([selfReadyNode], {
      checkingAll: false,
      batchActive: true,
      extraRemoteBlocking: false,
    })
    expect(settledClients.shouldHoldSelfRestart).toBe(false)
    expect(settledClients.selfRestartHoldHosts).toEqual([])
    expect(settledClients.overallPhase).toBe('self_ready')

    // A batch-participating ready remote host holds local restart while surfacing attention
    // instead of an infinite running spinner.
    const remoteReadyInBatch = deriveFleetNode({
      id: 'h-win',
      name: 'Windows-B',
      platform: 'win32',
      isSelf: false,
      currentVersion: '0.1.60',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: null,
      status: {
        current: '0.1.60',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        phase: 'ready',
        state: { kind: 'ready', version: '0.1.61' },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.61',
      inBatch: true,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })
    const batchReadyClients = deriveFleetSummary([selfReadyNode, remoteReadyInBatch], {
      checkingAll: false,
      batchActive: true,
    })
    const emptyHarnesses = deriveFleetHarnessSummary({
      hosts: [],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })
    const batchReadyView = deriveFleetCombinedView(batchReadyClients, emptyHarnesses, {
      dismissedKey: null,
      batchActive: true,
    })
    expect(batchReadyClients.shouldHoldSelfRestart).toBe(true)
    expect(batchReadyClients.selfRestartHoldHosts).toEqual(['Windows-B'])
    expect(batchReadyClients.overallPhase).toBe('attention')
    expect(batchReadyView.overallPhase).toBe('attention')
    expect(batchReadyView.shouldShowSidebar).toBe(true)
  })

  it('excludes non-participating available/ready Kettu clients from totalScope and progressPercent when retrying a single failed harness (#6131)', () => {
    const makeClientNode = (
      id: string | null,
      name: string,
      state: 'available' | 'ready' | 'downloading',
      inBatch = false,
    ) =>
      deriveFleetNode({
        id,
        name,
        platform: id === null ? 'win32' : 'linux',
        isSelf: id === null,
        currentVersion: '0.1.74',
        connection: id === null ? null : { state: 'online', relay: 'self' },
        hasSsh: false,
        hostInfo: null,
        status: {
          current: '0.1.74',
          mode: 'install',
          readOnly: false,
          dismissed: null,
          updatedFrom: null,
          restartWhenIdle: null,
          state:
            state === 'available'
              ? { kind: 'available', version: '0.1.75', mode: 'install' }
              : state === 'ready'
                ? { kind: 'ready', version: '0.1.75' }
                : { kind: 'downloading', version: '0.1.75', percent: 50, manual: true },
        },
        sshUpdate: null,
        restartSession: null,
        completedFromVersion: null,
        completedToVersion: null,
        localError: null,
        busySessions: 0,
        fleetLatestVersion: '0.1.75',
        inBatch,
        batchSkipped: false,
        now: 1_700_000_000_000,
      })

    const claudeKey = fleetHarnessKey('h1', 'claude-code')
    const singleRetryHarness = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({
          hostId: 'h1',
          hostName: 'Linux Box',
          online: true,
          statuses: [
            makeAgent('claude-code', {
              harnessId: 'claude-code',
              harnessName: 'Claude Code',
              version: '2.0.0',
              task: {
                kind: 'update',
                state: 'running',
                command: 'npm install -g @anthropic-ai/claude-code@latest',
                method: null,
                progress: [],
                error: null,
              },
            }),
          ],
        }),
      ],
      waiting: [],
      queued: [],
      installing: [claudeKey],
      batch: [
        {
          key: claudeKey,
          hostId: 'h1',
          hostName: 'Linux Box',
          agentId: 'claude-code',
          harnessId: 'claude-code',
          name: 'Claude Code',
          from: '2.0.0',
          to: '2.0.1',
          command: null,
          ended: null,
        },
      ],
    })

    // 0, 1, or 2 untouched `available` Kettu clients (and non-batch `ready` clients) must NOT
    // inflate totalScope to 2/3 or dilute progressPercent below 50%.
    for (const nodes of [
      [],
      [makeClientNode('h1', 'Linux Box', 'available')],
      [
        makeClientNode(null, 'Windows PC', 'available'),
        makeClientNode('h1', 'Linux Box', 'available'),
      ],
      [makeClientNode(null, 'Windows PC', 'ready'), makeClientNode('h1', 'Linux Box', 'available')],
    ]) {
      const clients = deriveFleetSummary(nodes, { checkingAll: false, batchActive: false })
      const view = deriveFleetCombinedView(clients, singleRetryHarness, {
        dismissedKey: null,
        batchActive: false,
      })
      expect(view.overallPhase).toBe('running')
      expect(view.totalActive).toBe(1)
      expect(view.totalScope).toBe(1)
      expect(view.progressPercent).toBe(50)
    }

    // When Kettu clients ARE actively participating in a coordinated fleet batch alongside the
    // harness, all participating items remain included in totalScope and weighted progress.
    const activeBatchClients = deriveFleetSummary(
      [
        makeClientNode(null, 'Windows PC', 'downloading', true),
        makeClientNode('h1', 'Linux Box', 'available', true),
      ],
      { checkingAll: false, batchActive: true },
    )
    const activeBatchView = deriveFleetCombinedView(activeBatchClients, singleRetryHarness, {
      dismissedKey: null,
      batchActive: true,
    })
    expect(activeBatchView.totalScope).toBe(3)
    // downloading(50% -> weight 40) + inBatch available(0) + installing harness(50) = 90 / 3 = 30
    expect(activeBatchView.progressPercent).toBe(30)
  })
})

describe('deriveFleetCardGroups, popover sections, navigation target, and surface unmount', () => {
  const makeInfo = (overrides: Partial<HostInfo> = {}): HostInfo => ({
    name: 'Ubuntu Paired',
    version: '0.1.65',
    system: 'Linux 6.8 (x64)',
    userDataPath: '/home/user/.local/share/kettu',
    isPackaged: true,
    sharing: false,
    updates: true,
    remoteSwitch: false,
    remoteReset: true,
    thumbnails: false,
    ...overrides,
  })

  it('splits Kettu and Harness groups, keeps Check for updates always visible, and preserves top Update all alongside old daemon attention', () => {
    const laggingPaired = deriveFleetNode({
      id: 'h-paired',
      name: 'Ubuntu Paired',
      platform: 'linux',
      isSelf: false,
      currentVersion: '0.1.65',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: makeInfo({ name: 'Ubuntu Paired', version: '0.1.65', updates: true }),
      status: {
        current: '0.1.65',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        phase: 'available',
        state: { kind: 'available', version: '0.1.67', mode: 'install' },
      },
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.67',
      inBatch: false,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })

    const oldDaemon = deriveFleetNode({
      id: 'h-legacy',
      name: 'Legacy Box',
      platform: 'linux',
      isSelf: false,
      currentVersion: '0.1.50',
      connection: { state: 'online', relay: 'self' },
      hasSsh: false,
      hostInfo: makeInfo({ name: 'Legacy Box', version: '0.1.50', updates: false }),
      status: null,
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.67',
      inBatch: false,
      batchSkipped: false,
      now: 1_700_000_000_000,
    })

    const clients = deriveFleetSummary([laggingPaired, oldDaemon], {
      checkingAll: false,
      batchActive: false,
    })

    const remoteCodex = makeAgent('codex', {
      harnessName: 'Codex',
      version: '0.30.0',
      cli: {
        command: 'codex',
        installed: {
          path: '/usr/local/bin/codex',
          version: '0.30.0',
          variable: null,
          problem: null,
        },
        method: 'npm',
        update: { version: '0.31.0', command: 'npm install -g @openai/codex@latest' },
      },
    })
    const harnesses = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({
          hostId: 'h-paired',
          hostName: 'Ubuntu Paired',
          online: true,
          statuses: [remoteCodex],
        }),
      ],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })

    const attentionGroups = deriveFleetCardGroups(clients, harnesses, {
      cardState: 'attention',
      canUpdateAll: true,
    })
    expect(attentionGroups.kettuNodes.map((n) => n.id)).toEqual(['h-paired', 'h-legacy'])
    expect(attentionGroups.kettuTriggerableNodes.map((n) => n.id)).toEqual(['h-paired'])
    expect(attentionGroups.kettuNodes[1]?.manualCommand).toBe('kettu update')
    expect(attentionGroups.harnessItems).toHaveLength(1)
    expect(attentionGroups.harnessTriggerableItems).toHaveLength(1)
    expect(attentionGroups.showTopUpdateAll).toBe(true)
    expect(attentionGroups.showCheckUpdates).toBe(true)

    for (const cardState of ['available', 'updating', 'attention', 'done'] as const) {
      const grouped = deriveFleetCardGroups(clients, harnesses, {
        cardState,
        canUpdateAll: cardState !== 'done',
      })
      expect(grouped.showCheckUpdates).toBe(true)
      expect(grouped.showTopUpdateAll).toBe(cardState === 'available' || cardState === 'attention')
    }
  })

  it('renders pending tasks in FleetReviewPopover even when programs list is empty', () => {
    const task = {
      id: 'fail-harness:h1\0codex',
      title: 'Codex failed on Ubuntu',
      sub: 'Permission denied',
      canSkip: true,
    }
    const sections = deriveFleetPopoverSections({
      viewState: 'attention',
      tasks: [task],
      programs: [],
      canUpdateAll: false,
      onlyRestartSelf: false,
    })

    expect(sections.showTasks).toBe(true)
    expect(sections.tasks).toEqual([task])
    expect(sections.showPrograms).toBe(false)
    expect(sections.showDividerBetween).toBe(false)
    expect(sections.hasContent).toBe(true)
    expect(sections.showViewAll).toBe(true)
    expect(sections.showUpdateAll).toBe(false)

    const mixedSections = deriveFleetPopoverSections({
      viewState: 'attention',
      tasks: [task],
      programs: [{ id: 'kettu', name: 'Kettu' }],
      canUpdateAll: true,
      onlyRestartSelf: false,
    })
    expect(mixedSections.showTasks).toBe(true)
    expect(mixedSections.showPrograms).toBe(true)
    expect(mixedSections.showDividerBetween).toBe(true)
    expect(mixedSections.showViewAll).toBe(true)
    expect(mixedSections.showUpdateAll).toBe(true)
  })

  it('always resets Settings host scope to local and targets the global Settings › Updates section', () => {
    const fromRemote = resolveFleetUpdatesNavigation('remote-host-1')
    expect(fromRemote).toEqual({
      hostId: null,
      section: 'updates',
      item: null,
      row: FLEET_UPDATE_ROW,
      resetHostScope: true,
    })
    expect(resolveFleetUpdatesNavigation(null).resetHostScope).toBe(false)
    expect(settingsPlace('updates', null).section).toBe(fromRemote.section)

    const taskTarget = resolveFleetUpdatesNavigation(null, fleetTaskRowId('confirm-unsaved:win'))
    expect(taskTarget.row).toBe('fleet-task:confirm-unsaved:win')
    const nodeTarget = resolveFleetUpdatesNavigation('win', fleetNodeRowId('win'))
    expect(nodeTarget.section).toBe('updates')
    expect(nodeTarget.row).toBe('fleet-node:win')
    expect(nodeTarget.resetHostScope).toBe(true)
  })

  it('unmounts the ProtectedSurface wrapper when dismissed or once all pending tasks clear out', () => {
    expect(
      shouldMountFleetSidebarSurface({
        shouldShowSidebar: true,
        viewState: 'attention',
        taskCount: 1,
        programCount: 0,
        totalUpdated: 0,
        dismissed: false,
      }),
    ).toBe(true)

    // Clicking close unmounts ProtectedSurface immediately.
    expect(
      shouldMountFleetSidebarSurface({
        shouldShowSidebar: true,
        viewState: 'attention',
        taskCount: 1,
        programCount: 0,
        totalUpdated: 0,
        dismissed: true,
      }),
    ).toBe(false)

    // Clearing the final pending task unmounts ProtectedSurface with no lingering spacer.
    expect(
      shouldMountFleetSidebarSurface({
        shouldShowSidebar: true,
        viewState: 'attention',
        taskCount: 0,
        programCount: 0,
        totalUpdated: 0,
        dismissed: false,
      }),
    ).toBe(false)

    // Settled done view with zero updated items does not mount ProtectedSurface.
    expect(
      shouldMountFleetSidebarSurface({
        shouldShowSidebar: true,
        viewState: 'done',
        taskCount: 0,
        programCount: 0,
        totalUpdated: 0,
        dismissed: false,
      }),
    ).toBe(false)

    // Brief completion banner mounts while totalUpdated > 0 and unmounts once reset.
    expect(
      shouldMountFleetSidebarSurface({
        shouldShowSidebar: true,
        viewState: 'done',
        taskCount: 0,
        programCount: 0,
        totalUpdated: 2,
        dismissed: false,
      }),
    ).toBe(true)

    expect(
      shouldMountFleetSidebarSurface({
        shouldShowSidebar: false,
        viewState: 'done',
        taskCount: 0,
        programCount: 0,
        totalUpdated: 2,
        dismissed: false,
      }),
    ).toBe(false)
  })
})

describe('collectCancellableHarnessTargets', () => {
  const runningUpdate = {
    kind: 'update' as const,
    state: 'running' as const,
    command: 'npm install -g codex',
    method: 'npm' as const,
    progress: ['updating...'],
    error: null,
  }

  const failedUpdate = {
    kind: 'update' as const,
    state: 'failed' as const,
    command: 'npm install -g codex',
    method: 'npm' as const,
    progress: [],
    error: 'failed',
  }

  const runningInstall = {
    kind: 'install' as const,
    state: 'running' as const,
    command: 'npm install',
    method: 'npm' as const,
    progress: [],
    error: null,
  }

  it('combines tracked installing keys with untracked running local and online remote updates while excluding offline hosts and non-running/non-update tasks', () => {
    const targets = collectCancellableHarnessTargets({
      installing: [
        fleetHarnessKey(null, 'pi'),
        fleetHarnessKey('host-a', 'gemini'),
        fleetHarnessKey('host-offline', 'opencode'),
        'malformed-key',
      ],
      hosts: [
        {
          hostId: null,
          // Local host is always eligible even if online is passed as false.
          online: false,
          statuses: [
            makeAgent('claude-code', { task: runningUpdate }),
            makeAgent('codex', { task: failedUpdate }),
            makeAgent('opencode', { task: runningInstall }),
            makeAgent('gemini', { task: null }),
          ],
        },
        {
          hostId: 'host-a',
          online: true,
          statuses: [
            makeAgent('codex', { task: runningUpdate }),
            makeAgent('claude-code', { task: failedUpdate }),
            makeAgent('pi', { task: runningInstall }),
          ],
        },
        {
          hostId: 'host-offline',
          online: false,
          statuses: [
            makeAgent('claude-code', { task: runningUpdate }),
            makeAgent('opencode', { task: runningUpdate }),
          ],
        },
      ],
    })

    expect(targets).toEqual([
      { hostId: null, agentId: 'pi' },
      { hostId: 'host-a', agentId: 'gemini' },
      { hostId: null, agentId: 'claude-code' },
      { hostId: 'host-a', agentId: 'codex' },
    ])
  })

  it('filters targets by hostId for undefined (all), null (local only), and specific remote host', () => {
    const base = {
      installing: [fleetHarnessKey(null, 'pi'), fleetHarnessKey('host-a', 'gemini')],
      hosts: [
        {
          hostId: null,
          online: true,
          statuses: [makeAgent('claude-code', { task: runningUpdate })],
        },
        {
          hostId: 'host-a',
          online: true,
          statuses: [makeAgent('codex', { task: runningUpdate })],
        },
        {
          hostId: 'host-b',
          online: true,
          statuses: [makeAgent('opencode', { task: runningUpdate })],
        },
        {
          hostId: 'host-offline',
          online: false,
          statuses: [makeAgent('claude-code', { task: runningUpdate })],
        },
      ],
    }

    expect(collectCancellableHarnessTargets(base)).toEqual([
      { hostId: null, agentId: 'pi' },
      { hostId: 'host-a', agentId: 'gemini' },
      { hostId: null, agentId: 'claude-code' },
      { hostId: 'host-a', agentId: 'codex' },
      { hostId: 'host-b', agentId: 'opencode' },
    ])

    expect(collectCancellableHarnessTargets({ ...base, hostId: null })).toEqual([
      { hostId: null, agentId: 'pi' },
      { hostId: null, agentId: 'claude-code' },
    ])

    expect(collectCancellableHarnessTargets({ ...base, hostId: 'host-a' })).toEqual([
      { hostId: 'host-a', agentId: 'gemini' },
      { hostId: 'host-a', agentId: 'codex' },
    ])

    expect(collectCancellableHarnessTargets({ ...base, hostId: 'host-offline' })).toEqual([])
  })

  it('deduplicates per (hostId, harnessId), prefers default agents over added profiles, and keeps different hosts distinct', () => {
    const targets = collectCancellableHarnessTargets({
      installing: [
        fleetHarnessKey(null, 'claude-code~work' as AgentId),
        fleetHarnessKey('host-a', 'codex'),
      ],
      hosts: [
        {
          hostId: null,
          online: true,
          statuses: [
            makeAgent('claude-code~personal' as AgentId, {
              harnessId: 'claude-code',
              isDefault: false,
              task: runningUpdate,
            }),
            makeAgent('claude-code', {
              harnessId: 'claude-code',
              isDefault: true,
              task: runningUpdate,
            }),
            makeAgent('codex~team' as AgentId, {
              harnessId: 'codex',
              isDefault: false,
              task: runningUpdate,
            }),
            makeAgent('codex~lab' as AgentId, {
              harnessId: 'codex',
              isDefault: false,
              task: runningUpdate,
            }),
          ],
        },
        {
          hostId: 'host-a',
          online: true,
          statuses: [
            makeAgent('codex~work' as AgentId, {
              harnessId: 'codex',
              isDefault: false,
              task: runningUpdate,
            }),
            makeAgent('claude-code~work' as AgentId, {
              harnessId: 'claude-code',
              isDefault: false,
              task: runningUpdate,
            }),
            makeAgent('claude-code', {
              harnessId: 'claude-code',
              isDefault: true,
              task: runningUpdate,
            }),
          ],
        },
      ],
    })

    expect(targets).toEqual([
      // Default agent replaces earlier non-default profile from installing.
      { hostId: null, agentId: 'claude-code' },
      // Default agent from installing stays preferred over later non-default profile.
      { hostId: 'host-a', agentId: 'codex' },
      // When no default agent is present, keeps first matching profile.
      { hostId: null, agentId: 'codex~team' },
      // Same harness on a different host stays separate and prefers its default agent.
      { hostId: 'host-a', agentId: 'claude-code' },
    ])
  })
})

describe('pendingConfirmKeys dismissibility (#6499)', () => {
  it('counts active pendingConfirmKeys in totalAttention so the sidebar command-confirm card dismisses while other updates run', () => {
    const emptyClients = deriveFleetSummary([], { checkingAll: false, batchActive: true })
    const codexKey = fleetHarnessKey('host-linux', 'codex')
    const claudeKey = fleetHarnessKey('host-linux', 'claude-code')

    const harnesses = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({
          hostId: 'host-linux',
          hostName: 'Linux Box',
          online: true,
          statuses: [
            makeAgent('codex', {
              harnessName: 'Codex',
              version: '0.30.0',
              task: {
                kind: 'update',
                state: 'running',
                command: 'npm install -g @openai/codex@latest',
                method: null,
                progress: [],
                error: null,
              },
            }),
            makeAgent('claude-code', {
              harnessId: 'claude-code',
              harnessName: 'Claude Code',
              version: '2.1.0',
              cli: {
                command: 'claude',
                installed: {
                  path: '/usr/local/bin/claude',
                  version: '2.1.0',
                  variable: null,
                  problem: null,
                },
                method: 'npm',
                update: { version: '2.1.1', command: 'npm i -g @anthropic-ai/claude-code' },
              },
            }),
          ],
        }),
      ],
      waiting: [],
      queued: [],
      installing: [codexKey],
      batch: [
        {
          key: codexKey,
          hostId: 'host-linux',
          hostName: 'Linux Box',
          agentId: 'codex',
          harnessId: 'codex',
          name: 'Codex',
          from: '0.30.0',
          to: '0.31.0',
          command: null,
          ended: null,
        },
      ],
    })

    const shown = deriveFleetCombinedView(emptyClients, harnesses, {
      dismissedKey: null,
      batchActive: true,
      pendingConfirmKeys: [claudeKey],
    })
    expect(shown.totalActive).toBe(1)
    expect(shown.totalAttention).toBe(1)
    expect(shown.overallPhase).toBe('attention')
    expect(shown.shouldShowSidebar).toBe(true)
    expect(shown.activeDismissIds).toContain(
      fleetHarnessDismissId('host-linux', 'claude-code', '2.1.1'),
    )

    // Clicking × writes activeDismissIds and dismissKey; card must actually hide.
    const dismissed = deriveFleetCombinedView(emptyClients, harnesses, {
      dismissedKey: shown.dismissKey,
      dismissedTaskIds: shown.activeDismissIds,
      batchActive: true,
      pendingConfirmKeys: [claudeKey],
    })
    expect(dismissed.shouldShowSidebar).toBe(false)
    expect(dismissed.shouldShowSettingsCard).toBe(true)

    // Once the pending confirm harness is no longer available (e.g. host offline or already updated),
    // stale pendingConfirmKeys do not keep totalAttention stuck above 0.
    const staleKeyView = deriveFleetCombinedView(emptyClients, harnesses, {
      dismissedKey: null,
      batchActive: true,
      pendingConfirmKeys: [codexKey, fleetHarnessKey('offline-host', 'claude-code')],
    })
    expect(staleKeyView.totalAttention).toBe(0)
    expect(staleKeyView.overallPhase).toBe('running')
  })

  it('allows dismissing a manual harness attention card while another update is actively running', () => {
    const emptyClients = deriveFleetSummary([], { checkingAll: false, batchActive: true })
    const codexKey = fleetHarnessKey('host-linux', 'codex')
    const harnesses = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({
          hostId: 'host-linux',
          hostName: 'Linux Box',
          online: true,
          statuses: [
            makeAgent('codex', {
              harnessName: 'Codex',
              version: '0.30.0',
              task: {
                kind: 'update',
                state: 'running',
                command: 'npm install',
                method: null,
                progress: [],
                error: null,
              },
            }),
            makeAgent('claude-code', {
              harnessId: 'claude-code',
              harnessName: 'Claude Code',
              version: '2.1.0',
              cli: {
                command: 'claude',
                installed: {
                  path: '/usr/local/bin/claude',
                  version: '2.1.0',
                  variable: null,
                  problem: null,
                },
                method: null,
                newerVersion: '2.1.1',
                update: null,
              },
            }),
          ],
        }),
      ],
      waiting: [],
      queued: [],
      installing: [codexKey],
      batch: [
        {
          key: codexKey,
          hostId: 'host-linux',
          hostName: 'Linux Box',
          agentId: 'codex',
          harnessId: 'codex',
          name: 'Codex',
          from: '0.30.0',
          to: '0.31.0',
          command: null,
          ended: null,
        },
      ],
    })

    const shown = deriveFleetCombinedView(emptyClients, harnesses, {
      dismissedKey: null,
      batchActive: true,
    })
    expect(shown.shouldShowSidebar).toBe(true)
    const hidden = deriveFleetCombinedView(emptyClients, harnesses, {
      dismissedKey: shown.dismissKey,
      dismissedTaskIds: shown.activeDismissIds,
      batchActive: true,
    })
    expect(hidden.shouldShowSidebar).toBe(false)
  })
})

describe('a harness used through added agents only (#10057, #10128)', () => {
  const codex = (id: string, overrides: Partial<AgentStatus> = {}, path = '/usr/bin/codex') =>
    makeAgent(id as AgentId, {
      harnessName: 'Codex',
      cli: {
        command: 'codex',
        installed: { path, version: '0.30.0', variable: null, problem: null },
        method: 'npm',
        update: { version: '0.31.0', command: 'npm install -g @openai/codex@latest' },
      },
      ...overrides,
    })
  const unregistered = { registered: false }
  const running = {
    task: { kind: 'update', state: 'running', command: 'x', progress: [], error: null },
  } as unknown as Partial<AgentStatus>
  const ids = (statuses: AgentStatus[]) => updateAgents(statuses).map((s) => s.id)
  const summaryOf = (
    local: AgentStatus[],
    extra: Partial<Parameters<typeof deriveFleetHarnessSummary>[0]> = {},
  ) =>
    deriveFleetHarnessSummary({
      hosts: [makeHostInput({ hostId: null, hostName: 'Mac', statuses: local })],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
      ...extra,
    })

  it('lists each program once, through the default agent or else the first that is on', () => {
    expect(ids([codex('codex', unregistered), codex('codex~1')])).toEqual(['codex~1'])
    expect(ids([codex('codex', { disabled: true }), codex('codex~1')])).toEqual(['codex~1'])
    expect(ids([codex('codex~1'), codex('codex')])).toEqual(['codex'])
    expect(ids([codex('codex~1', { disabled: true }), codex('codex~2'), codex('codex~3')])).toEqual(
      ['codex~2'],
    )
    expect(ids([codex('codex', unregistered), codex('codex~1', { disabled: true })])).toEqual([])
  })

  it('leaves out an agent whose checks are off, but not another of its harness', () => {
    const off = { updateChecksOff: true as const }
    expect(ids([codex('codex', off), codex('codex~1')])).toEqual(['codex~1'])
    expect(ids([codex('codex', off), codex('codex~1', off)])).toEqual([])
  })

  it('has one row when agents name different files, as an update is the harness its own', () => {
    const summary = summaryOf([codex('codex~1'), codex('codex~2', {}, '/opt/codex')])
    expect(summary.items.map((item) => item.agentId)).toEqual(['codex~1'])
  })

  it('offers the update to Update all, at the row every agent of the harness leads to', () => {
    const summary = summaryOf([codex('codex', unregistered), codex('codex~1'), codex('codex~2')])
    expect(summary.triggerableItems).toHaveLength(1)
    const [item] = summary.triggerableItems
    expect(item).toMatchObject({ agentId: 'codex~1', harnessId: 'codex', to: '0.31.0' })
    const row = fleetHarnessRowId(null, item!.agentId)
    expect(row).toBe(fleetHarnessRowId(null, 'codex'))
    expect(row).toBe(fleetHarnessRowId(null, 'codex~2' as AgentId))
  })

  it('keeps one row, and its dismissal, when the default agent is turned on or off', () => {
    const work = 'codex~1' as AgentId
    expect(fleetHarnessDismissId(null, work, '0.31.0')).toBe(
      fleetHarnessDismissId(null, 'codex', '0.31.0'),
    )
    const waiting = summaryOf([codex('codex'), codex(work)], {
      waiting: [fleetHarnessKey(null, work)],
    })
    expect(waiting.items.map((item) => [item.agentId, item.phase])).toEqual([[work, 'waiting']])

    const entry: FleetHarnessBatchEntry = {
      key: fleetHarnessKey(null, 'codex'),
      hostId: null,
      hostName: 'Mac',
      agentId: 'codex',
      harnessId: 'codex',
      name: 'Codex',
      from: '0.30.0',
      to: '0.31.0',
      command: null,
      ended: null,
    }
    const switched = summaryOf([codex('codex', unregistered), codex(work, running)], {
      installing: [entry.key],
      batch: [entry],
    })
    expect(switched.items.map((item) => [item.agentId, item.phase])).toEqual([[work, 'installing']])
  })

  it('goes by the agents of each computer', () => {
    const summary = summaryOf([], {
      hosts: [
        makeHostInput({ hostId: null, hostName: 'Mac', statuses: [codex('codex')] }),
        makeHostInput({
          hostId: 'h1',
          hostName: 'Ubuntu',
          statuses: [codex('codex', unregistered), codex('codex~1'), codex('codex~2')],
        }),
        makeHostInput({
          hostId: 'h2',
          hostName: 'Windows',
          statuses: [codex('codex', { disabled: true })],
        }),
      ],
    })
    expect(summary.items.map((item) => [item.hostId, item.agentId])).toEqual([
      [null, 'codex'],
      ['h1', 'codex~1'],
    ])
  })
})

describe('skipped harness versions (#9397)', () => {
  const agy = (to: string, updateSkipped: boolean, overrides: Partial<AgentStatus> = {}) =>
    makeAgent('antigravity', {
      harnessName: 'Google Antigravity',
      cli: {
        command: 'agy',
        installed: { path: '/usr/bin/agy', version: '1.6.1', variable: null, problem: null },
        method: 'script',
        update: { version: to, command: 'agy update' },
      },
      updateSkipped,
      ...overrides,
    })
  const clients = deriveFleetSummary([], { checkingAll: false, batchActive: false })
  const viewOf = (local: AgentStatus[], remote: AgentStatus[] = []) => {
    const harnesses = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({ hostId: null, hostName: 'Mac', statuses: local }),
        makeHostInput({ hostId: 'h1', hostName: 'Ubuntu', statuses: remote }),
      ],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })
    const combined = deriveFleetCombinedView(clients, harnesses, {
      dismissedKey: null,
      batchActive: false,
    })
    const groups = deriveFleetCardGroups(clients, harnesses, {
      cardState: 'available',
      canUpdateAll: combined.totalTriggerable > 0,
    })
    return {
      offered: groups.harnessItems.map((item) => [item.hostId, item.to]),
      skipped: groups.skippedHarnessItems.map((item) => [item.hostId, item.to]),
      triggerable: combined.totalTriggerable,
      attention: combined.totalAttention + harnesses.counts.manual,
      sidebar: combined.shouldShowSidebar,
    }
  }

  it('lists a skipped version apart and counts it nowhere, until the skip is stopped', () => {
    expect(skippedAgentVersion(agy('1.6.2', true))).toBe('1.6.2')
    expect(viewOf([agy('1.6.2', true)])).toEqual({
      offered: [],
      skipped: [[null, '1.6.2']],
      triggerable: 0,
      attention: 0,
      sidebar: false,
    })
    expect(skippedAgentVersion(agy('1.6.2', false))).toBeNull()
    expect(viewOf([agy('1.6.2', false)])).toMatchObject({
      offered: [[null, '1.6.2']],
      skipped: [],
      triggerable: 1,
    })
  })

  it('goes by the skip of each computer', () => {
    expect(viewOf([agy('1.6.2', true)], [agy('1.6.2', false)])).toMatchObject({
      offered: [['h1', '1.6.2']],
      skipped: [[null, '1.6.2']],
      triggerable: 1,
    })
    expect(viewOf([agy('1.6.3', false)], [agy('1.6.2', true)])).toMatchObject({
      offered: [[null, '1.6.3']],
      skipped: [['h1', '1.6.2']],
      triggerable: 1,
    })
  })

  it('names a skipped version no command installs, and none with the checks off', () => {
    const manual = agy('1.6.2', true)
    manual.cli = { ...manual.cli!, update: null, newerVersion: '1.6.2' }
    expect(skippedAgentVersion(manual)).toBe('1.6.2')
    expect(viewOf([manual])).toMatchObject({ skipped: [[null, '1.6.2']], attention: 0 })

    const off = agy('1.6.2', true, { updateChecksOff: true })
    expect(skippedAgentVersion(off)).toBeNull()
    expect(viewOf([off])).toMatchObject({ offered: [], skipped: [], triggerable: 0 })
  })
})

describe('resolveHarnessListUpdateAction (#6487)', () => {
  it('routes user-installed cli.update actions to the fleet command-confirmation flow for local and remote scopes', () => {
    const antigravity = makeAgent('antigravity', {
      harnessId: 'antigravity',
      harnessName: 'Google Antigravity',
      cli: {
        command: 'agy.exe',
        installed: {
          path: 'C:\\tools\\agy.exe',
          version: '1.5.31',
          variable: null,
          problem: null,
        },
        method: 'script',
        update: { version: '1.5.32', command: 'agy.exe update' },
      },
    })

    expect(resolveHarnessListUpdateAction(antigravity, null)).toEqual({
      kind: 'cli',
      target: { hostId: null, agentId: 'antigravity' },
    })
    expect(resolveHarnessListUpdateAction(antigravity, 'remote-linux')).toEqual({
      kind: 'cli',
      target: { hostId: 'remote-linux', agentId: 'antigravity' },
    })

    // Confirm command collection still surfaces the native CLI command instead of bypassing confirmation.
    const offer = updateOffer(antigravity)
    expect(offer?.command).toBe('agy.exe update')
    expect(
      collectFleetProgramCommands([
        {
          hostId: 'remote-linux',
          hostName: 'Linux Box',
          agentId: antigravity.id,
          name: antigravity.harnessName,
          command: offer!.command!,
        },
      ]),
    ).toEqual([
      {
        hostId: 'remote-linux',
        hostName: 'Linux Box',
        agentId: 'antigravity',
        name: 'Google Antigravity',
        command: 'agy.exe update',
      },
    ])
  })

  it('keeps Kettu-managed package updates on the direct package route and returns null when up to date', () => {
    const managed = makeAgent('codex', {
      harnessId: 'codex',
      harnessName: 'Codex',
      update: { adapterVersion: '0.31.0', cliVersion: '0.31.0' },
    })
    expect(resolveHarnessListUpdateAction(managed, null)).toEqual({
      kind: 'package',
      harnessId: 'codex',
    })

    const upToDate = makeAgent('codex', { harnessId: 'codex', harnessName: 'Codex' })
    expect(resolveHarnessListUpdateAction(upToDate, null)).toBeNull()
  })

  it('folds offline browser extension dismiss ID into activeDismissIds without flipping hasRemoteParticipation', () => {
    const emptyClients = deriveFleetSummary([], { checkingAll: false, batchActive: false })
    const emptyHarnesses = deriveFleetHarnessSummary({
      hosts: [makeHostInput({ hostId: null, hostName: 'Mac', isSelf: true, statuses: [] })],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })

    // Extension update alone must never hijack the multi-host fleet sidebar card.
    const extOnly = deriveFleetCombinedView(emptyClients, emptyHarnesses, {
      dismissedKey: null,
      dismissedTaskIds: [],
      batchActive: false,
      browserExtension: { version: '0.1.3', dismissed: false },
    })
    expect(extOnly.hasRemoteParticipation).toBe(false)
    expect(extOnly.shouldShowSidebar).toBe(false)
    expect(extOnly.activeDismissIds).toEqual([browserExtensionDismissId('0.1.3')])

    // Dismissing a fleet card containing both a remote harness and the local extension suppresses fallback.
    const remoteCodex = makeAgent('codex', {
      harnessName: 'Codex',
      version: '0.30.0',
      package: {
        name: '@openai/codex',
        version: '0.30.0',
        installed: true,
        isSdk: true,
      },
      update: { adapterVersion: '0.31.0', cliVersion: '0.31.0' },
    })
    const remoteHarnesses = deriveFleetHarnessSummary({
      hosts: [
        makeHostInput({ hostId: null, hostName: 'Mac', isSelf: true, statuses: [] }),
        makeHostInput({
          hostId: 'host-1',
          hostName: 'Linux Box',
          isSelf: false,
          statuses: [remoteCodex],
        }),
      ],
      waiting: [],
      queued: [],
      installing: [],
      batch: [],
    })
    const combined = deriveFleetCombinedView(emptyClients, remoteHarnesses, {
      dismissedKey: null,
      dismissedTaskIds: [],
      batchActive: false,
      browserExtension: { version: '0.1.3', dismissed: false },
    })
    expect(combined.shouldShowSidebar).toBe(true)
    expect(combined.activeDismissIds).toContain(browserExtensionDismissId('0.1.3'))
    expect(
      isLocalUpdateDismissed([browserExtensionDismissId('0.1.3')], combined.activeDismissIds),
    ).toBe(true)
  })
})

describe('fleetHarnessNowTargetOf & resolveActiveWaitingHarnessTarget (#8067)', () => {
  it('builds local and remote UpdateNowDialog targets and keeps active waiting targets stable', () => {
    const localItem = {
      key: fleetHarnessKey(null, 'codex'),
      hostId: null,
      hostName: 'Mac Studio',
      isSelf: true,
      agentId: 'codex' as AgentId,
      name: 'Codex',
      phase: 'waiting' as const,
    }
    const remoteItem = {
      key: fleetHarnessKey('host-a', 'codex'),
      hostId: 'host-a',
      hostName: 'Linux A',
      isSelf: false,
      agentId: 'codex' as AgentId,
      name: 'Codex',
      phase: 'waiting' as const,
    }

    const localTarget = fleetHarnessNowTargetOf(localItem)
    expect(localTarget).toEqual({
      key: fleetHarnessKey(null, 'codex'),
      hostId: null,
      hostName: null,
      agentId: 'codex',
      name: 'Codex',
    })

    const remoteTarget = fleetHarnessNowTargetOf(remoteItem)
    expect(remoteTarget).toEqual({
      key: fleetHarnessKey('host-a', 'codex'),
      hostId: 'host-a',
      hostName: 'Linux A',
      agentId: 'codex',
      name: 'Codex',
    })

    // Unchanged waiting item preserves the exact reference so render effects do not loop.
    expect(resolveActiveWaitingHarnessTarget([localItem, remoteItem], localTarget)).toBe(
      localTarget,
    )
    expect(resolveActiveWaitingHarnessTarget([localItem, remoteItem], remoteTarget)).toBe(
      remoteTarget,
    )

    // Updated host display name refreshes the confirmation target.
    const renamed = resolveActiveWaitingHarnessTarget(
      [{ ...remoteItem, hostName: 'Linux Build Box' }],
      remoteTarget,
    )
    expect(renamed).toEqual({ ...remoteTarget, hostName: 'Linux Build Box' })
    expect(renamed).not.toBe(remoteTarget)
  })

  it('auto-closes pending confirmation once the harness leaves waiting or disappears', () => {
    const waitingRemote = {
      key: fleetHarnessKey('host-a', 'codex'),
      hostId: 'host-a',
      hostName: 'Linux A',
      isSelf: false,
      agentId: 'codex' as AgentId,
      name: 'Codex',
      phase: 'waiting' as const,
    }
    const target = fleetHarnessNowTargetOf(waitingRemote)

    expect(resolveActiveWaitingHarnessTarget([waitingRemote], null)).toBeNull()
    for (const phase of ['installing', 'queued', 'available', 'updated', 'failed'] as const) {
      expect(resolveActiveWaitingHarnessTarget([{ ...waitingRemote, phase }], target)).toBeNull()
    }
    // Remote host disconnected / item dropped from summary.
    expect(resolveActiveWaitingHarnessTarget([], target)).toBeNull()
  })
})
