import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, SessionSummary } from '@shared/agent-host'
import type { ReduceMotion } from '@shared/settings'
import { setLocale } from './i18n'
import {
  COALESCE_MS,
  IslandBridge,
  STUCK_AFTER_MS,
  STUCK_SYNC_MARGIN_MS,
  type HelperProcess,
} from './island/bridge'
import {
  ISLAND_PROTOCOL,
  parseIslandLineResult,
  type ColorMode,
  type IslandToMain,
  type MainToIsland,
} from './island/protocol'
import {
  buildView,
  collapsedViewChanged,
  diffView,
  nextCollapsedStuckSyncAt,
  type HostState,
} from './island/view'

// Anchor at local noon so offsets like `NOW - 30_000` and `NOW` stay on the same local calendar
// day in every timezone (e.g. `Date.UTC(2026, 11, 21, 5, 0, 0)` is local midnight in UTC-5).
const NOW = new Date(2026, 11, 21, 12, 0, 0).getTime()

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'antigravity',
    projectPath: '/Users/dev/work/kettu',
    scratch: false,
    title: `Session ${id}`,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: NOW - 300_000,
    updatedAt: NOW - 42_000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'dev',
    pr: null,
    cache: null,
    model: 'gemini-4-neon',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    turnStartedAt: null,
    plan: null,
    activity: null,
    phase: null,
    ...overrides,
  }
}

function makeHost(
  sessions: SessionSummary[],
  options: { key?: string; host?: HostState['host'] } = {},
): HostState {
  return {
    key: options.key ?? 'local',
    host: options.host ?? null,
    sessions: new Map(sessions.map((s) => [s.id, s])),
    agents: new Map(),
    options: new Map(),
    requests: new Map(),
    tasks: new Map(),
    botNames: new Map(),
  }
}

afterEach(() => {
  vi.useRealTimers()
  setLocale('en')
})

it('shows a recent Bot work reply as idle while keeping failures and active work visible', () => {
  const host = makeHost([
    makeSession('done', { origin: 'bot_work', attention: 'unread' }),
    makeSession('chat', { origin: 'bot_main', attention: 'unread' }),
    makeSession('failed', { origin: 'bot_work', status: 'failed', attention: 'error' }),
    makeSession('running', { origin: 'bot_work', status: 'running' }),
    makeSession('starting', { origin: 'bot_work', status: 'starting' }),
  ])
  const { view } = buildView([host], NOW)
  const row = (id: string) => view.rows.find((s) => s.sessionId === id)
  expect(row('done')).toMatchObject({ group: 'idle', status: 'idle' })
  expect(row('chat')).toMatchObject({ group: 'finished', status: 'unread' })
  expect(row('failed')).toMatchObject({ group: 'finished', status: 'failed' })
  expect(row('running')).toMatchObject({ group: 'running', status: 'running' })
  expect(row('starting')?.status).toBe('starting')
})

describe('Dynamic Island buildView for waiting_background sessions (#7220)', () => {
  it('counts a waiting_background session with 5 active sub-agents as running alongside a direct session', () => {
    const sessionA = makeSession('sess-a', {
      status: 'running',
      phase: 'execute',
      turnStartedAt: NOW - 60_000,
      updatedAt: NOW - 5_000,
    })
    const sessionB = makeSession('sess-b', {
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      stillRunning: { commands: 0, subagents: 5, reportsBack: true },
      updatedAt: NOW - 42_000,
    })
    const subagents = Array.from({ length: 5 }, (_, i) =>
      makeSession(`sub-${i + 1}`, {
        origin: 'subagent',
        parentId: 'sess-b',
        status: 'running',
        phase: 'working',
        updatedAt: NOW - 10_000 + i * 1_000,
      }),
    )

    setLocale('en')
    const enView = buildView([makeHost([sessionA, sessionB, ...subagents])], NOW).view
    expect(enView.summary.running).toBe(2)

    const rowB = enView.rows.find((row) => row.sessionId === 'sess-b')
    expect(rowB).toBeDefined()
    expect(rowB?.group).toBe('running')
    expect(rowB?.status).toBe('running')
    expect(rowB?.phase).toBe('think')
    expect(rowB?.line).toBe('Waiting on background tasks')
    expect(rowB?.since).toBe(NOW - 42_000)
    expect(rowB?.toolSince).toBeNull()
    expect(rowB?.subagents).toEqual({ running: 5, text: '5 sub-agents running' })

    // Verify zh-CN localized running line and subagent copy as well.
    setLocale('zh-CN')
    const zhView = buildView([makeHost([sessionA, sessionB, ...subagents])], NOW).view
    expect(zhView.summary.running).toBe(2)
    const zhRowB = zhView.rows.find((row) => row.sessionId === 'sess-b')
    expect(zhRowB?.group).toBe('running')
    expect(zhRowB?.status).toBe('running')
    expect(zhRowB?.line).toBe('等待后台任务')
    expect(zhRowB?.subagents?.running).toBe(5)
  })

  it('keeps a lone waiting_background session with active sub-agents visible as 1 running', () => {
    const parent = makeSession('lone-parent', {
      status: 'running',
      phase: 'waiting_background',
      updatedAt: NOW - 20_000,
    })
    const child = makeSession('lone-sub', {
      origin: 'subagent',
      parentId: 'lone-parent',
      status: 'running',
      phase: 'read',
      updatedAt: NOW - 5_000,
    })

    const view = buildView([makeHost([parent, child])], NOW).view
    expect(view.summary.running).toBe(1)
    const row = view.rows.find((r) => r.sessionId === 'lone-parent')
    expect(row?.group).toBe('running')
    expect(row?.status).toBe('running')
    expect(row?.subagents?.running).toBe(1)
  })

  it('keeps pure daemon, command, monitor, timer, and unnamed waiting_background sessions idle (#2873)', () => {
    const cases: SessionSummary[] = [
      makeSession('bg-daemon', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: null,
        updatedAt: NOW - 10_000,
      }),
      makeSession('bg-command', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        updatedAt: NOW - 11_000,
      }),
      makeSession('bg-monitor', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, monitors: 1, reportsBack: true },
        updatedAt: NOW - 12_000,
      }),
      makeSession('bg-timer', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
        updatedAt: NOW - 13_000,
      }),
      makeSession('bg-unnamed', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, unnamed: true, reportsBack: true },
        updatedAt: NOW - 14_000,
      }),
    ]

    const view = buildView([makeHost(cases)], NOW).view
    expect(view.summary.running).toBe(0)
    for (const session of cases) {
      const row = view.rows.find((r) => r.sessionId === session.id)
      expect(row?.group).toBe('idle')
      expect(row?.status).toBe('idle')
      expect(row?.phase).toBeNull()
      expect(row?.subagents).toBeNull()
    }
  })

  it('transitions cleanly across diffView as sub-agents start, finish, and parent wakes up', () => {
    const parentIdle = makeSession('sess-bg', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      updatedAt: NOW - 30_000,
    })

    const v0 = buildView([makeHost([parentIdle])], NOW).view
    expect(v0.summary.running).toBe(0)
    expect(v0.rows[0]?.status).toBe('idle')

    // Sub-agent starts while parent remains in waiting_background.
    const parentWithSub = {
      ...parentIdle,
      stillRunning: { commands: 1, subagents: 1, reportsBack: true },
    }
    const childRunning = makeSession('sub-1', {
      origin: 'subagent',
      parentId: 'sess-bg',
      status: 'running',
      phase: 'execute',
    })
    const v1 = buildView([makeHost([parentWithSub, childRunning])], NOW + 1_000).view
    expect(v1.summary.running).toBe(1)
    expect(v1.rows[0]?.group).toBe('running')
    expect(v1.rows[0]?.status).toBe('running')
    expect(v1.rows[0]?.subagents?.running).toBe(1)

    const changeToRunning = diffView(v0, v1)
    expect(changeToRunning?.summary?.running).toBe(1)
    expect(changeToRunning?.rows.map((r) => r.sessionId)).toEqual(['sess-bg'])

    // Sub-agent completes while the background command keeps running -> returns to idle.
    const childDone = { ...childRunning, status: 'ready' as const, phase: null }
    const v2 = buildView([makeHost([parentIdle, childDone])], NOW + 2_000).view
    expect(v2.summary.running).toBe(0)
    expect(v2.rows[0]?.group).toBe('idle')
    expect(v2.rows[0]?.status).toBe('idle')
    expect(v2.rows[0]?.subagents).toBeNull()

    const changeToIdle = diffView(v1, v2)
    expect(changeToIdle?.summary?.running).toBe(0)

    // Parent wakes up to write a reply -> back to running with write phase.
    const parentWoken = {
      ...parentIdle,
      phase: 'writing' as const,
      turnStartedAt: NOW + 3_000,
      stillRunning: null,
    }
    const v3 = buildView([makeHost([parentWoken, childDone])], NOW + 3_500).view
    expect(v3.summary.running).toBe(1)
    expect(v3.rows[0]?.group).toBe('running')
    expect(v3.rows[0]?.status).toBe('running')
    expect(v3.rows[0]?.phase).toBe('write')
  })

  it('counts Swarm coordinator waiting_background via stillRunning.subagents when online, and suppresses offline or cross-host sub-agents', () => {
    const swarmCoord = makeSession('swarm-coord', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 2, reportsBack: true },
      updatedAt: NOW - 15_000,
    })

    // Online host counts Swarm workers from stillRunning.subagents.
    const onlineView = buildView([makeHost([swarmCoord])], NOW).view
    expect(onlineView.summary.running).toBe(1)
    expect(onlineView.rows[0]?.group).toBe('running')
    expect(onlineView.rows[0]?.status).toBe('running')
    expect(onlineView.rows[0]?.subagents?.running).toBe(2)

    // Offline remote host suppresses stale sub-agents so group and status stay consistent (idle).
    const offlineChild = makeSession('remote-sub', {
      origin: 'subagent',
      parentId: 'swarm-coord',
      status: 'running',
    })
    const offlineHost = makeHost([swarmCoord, offlineChild], {
      key: 'remote-1',
      host: { id: 'remote-1', name: 'Linux Box', offline: true },
    })
    const offlineView = buildView([offlineHost], NOW).view
    expect(offlineView.summary.running).toBe(0)
    const offlineRow = offlineView.rows.find((r) => r.sessionId === 'swarm-coord')
    expect(offlineRow?.group).toBe('idle')
    expect(offlineRow?.status).toBe('idle')
    expect(offlineRow?.subagents).toBeNull()

    // Multi-host isolation: a sub-agent on remote host B with matching parentId does not make
    // a waiting_background session with the same id on local host A appear running.
    const localParent = makeSession('shared-id', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
      updatedAt: NOW - 10_000,
    })
    const remoteParent = makeSession('shared-id', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
      updatedAt: NOW - 20_000,
    })
    const remoteSub = makeSession('sub-on-remote', {
      origin: 'subagent',
      parentId: 'shared-id',
      status: 'running',
    })
    const multiView = buildView(
      [
        makeHost([localParent], { key: 'local', host: null }),
        makeHost([remoteParent, remoteSub], {
          key: 'remote-2',
          host: { id: 'remote-2', name: 'Mac Studio', offline: false },
        }),
      ],
      NOW,
    ).view
    expect(multiView.summary.running).toBe(1)
    const localRow = multiView.rows.find((r) => r.key === 'shared-id')
    const remoteRow = multiView.rows.find((r) => r.key === 'remote-2/shared-id')
    expect(localRow?.group).toBe('idle')
    expect(localRow?.status).toBe('idle')
    expect(localRow?.subagents).toBeNull()
    expect(remoteRow?.group).toBe('running')
    expect(remoteRow?.status).toBe('running')
    expect(remoteRow?.subagents?.running).toBe(1)
  })
})

class FakeIslandHelper implements HelperProcess {
  readonly sent: MainToIsland[] = []
  private stdoutListeners: ((chunk: Uint8Array) => void)[] = []
  private exitListeners: ((code: number | null, signal: string | null) => void)[] = []

  write(line: string): void {
    const msg = JSON.parse(line.trim()) as MainToIsland
    this.sent.push(msg)
    if (msg.type === 'quit') this.kill()
  }

  unread(): number {
    return 0
  }

  onStdout(listener: (chunk: Uint8Array) => void): void {
    this.stdoutListeners.push(listener)
  }

  onStderr(): void {}

  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exitListeners.push(listener)
  }

  kill(): void {
    for (const listener of this.exitListeners) listener(0, null)
  }

  emit(message: IslandToMain): void {
    const chunk = new TextEncoder().encode(`${JSON.stringify(message)}\n`)
    for (const listener of this.stdoutListeners) listener(chunk)
  }
}

describe('Dynamic Island collapsed diffing, stuck sync, and reduceMotion (#3155)', () => {
  it('accepts collapsed messages in parseIslandLineResult', () => {
    expect(parseIslandLineResult(JSON.stringify({ type: 'collapsed' }))).toEqual({
      ok: true,
      message: { type: 'collapsed' },
    })
  })

  it('ignores expanded-only field churn while collapsed and detects collapsed-visible changes', () => {
    const leadBase = makeSession('lead', {
      status: 'running',
      phase: 'read',
      turnStartedAt: NOW - 10_000,
      updatedAt: NOW - 1_000,
      activity: {
        entryId: 'e-lead-0',
        toolKind: 'read',
        title: 'Read',
        detail: 'src/a.ts',
        startedAt: NOW - 1_000,
      },
      plan: { done: 1, total: 4, current: { index: 1, text: 'Read file A' } },
      stillRunning: { commands: 0, subagents: 1, reportsBack: true },
    })
    const secondaryBase = makeSession('secondary', {
      status: 'running',
      phase: 'thinking',
      turnStartedAt: NOW - 20_000,
      updatedAt: NOW - 2_000,
      activity: null,
    })
    const idleBase = makeSession('idle-1', {
      status: 'ready',
      attention: 'none',
      updatedAt: NOW - 30_000,
      cache: { expiresAt: NOW + 300_000, ttl: 300_000, estimate: false } as never,
    })

    const v0 = buildView([makeHost([leadBase, secondaryBase, idleBase])], NOW).view

    // Expanded-only changes: tool line, toolKind, toolSince (below stuck), subagents, plan.current,
    // non-lead running phase/plan, idle cache/updatedAt, and model/project.
    const vExpandedOnly = buildView(
      [
        makeHost([
          {
            ...leadBase,
            updatedAt: NOW,
            turnStartedAt: NOW - 9_000,
            model: 'claude-sonnet-4-6',
            projectPath: '/Users/dev/work/other-project',
            activity: {
              entryId: 'e-lead-1',
              toolKind: 'search',
              title: 'Search',
              detail: 'src/b.ts',
              startedAt: NOW,
            },
            plan: { done: 1, total: 4, current: { index: 1, text: 'Inspect file B' } },
            stillRunning: { commands: 0, subagents: 3, reportsBack: true },
          },
          {
            ...secondaryBase,
            phase: 'edit',
            plan: { done: 2, total: 5, current: { index: 2, text: 'Secondary step' } },
            activity: {
              entryId: 'e-sec-1',
              toolKind: 'edit',
              title: 'Edit',
              detail: 'src/c.ts',
              startedAt: NOW,
            },
          },
          {
            ...idleBase,
            updatedAt: NOW - 5_000,
            cache: null,
          },
        ]),
      ],
      NOW,
    ).view

    expect(diffView(v0, vExpandedOnly)).not.toBeNull()
    expect(collapsedViewChanged(v0, vExpandedOnly, NOW, STUCK_AFTER_MS)).toBe(false)

    // Lead running phase changes -> collapsed TurnDots pattern changes -> must flush.
    const vLeadPhase = buildView(
      [makeHost([{ ...leadBase, phase: 'edit' }, secondaryBase, idleBase])],
      NOW,
    ).view
    expect(collapsedViewChanged(v0, vLeadPhase, NOW, STUCK_AFTER_MS)).toBe(true)

    // Lead running plan step/done advances -> collapsed Fact.plan changes -> must flush.
    const vLeadPlan = buildView(
      [
        makeHost([
          {
            ...leadBase,
            plan: { done: 2, total: 4, current: { index: 2, text: 'Step 3' } },
          },
          secondaryBase,
          idleBase,
        ]),
      ],
      NOW,
    ).view
    expect(collapsedViewChanged(v0, vLeadPlan, NOW, STUCK_AFTER_MS)).toBe(true)

    // Lead running row crosses stuck threshold -> collapsed signal changes -> must flush.
    const vStuck = buildView(
      [
        makeHost([
          {
            ...leadBase,
            activity: {
              entryId: 'e-lead-stuck',
              toolKind: 'read',
              title: 'Read',
              detail: 'src/a.ts',
              startedAt: NOW - STUCK_AFTER_MS - 1_000,
            },
          },
          secondaryBase,
          idleBase,
        ]),
      ],
      NOW,
    ).view
    expect(collapsedViewChanged(v0, vStuck, NOW, STUCK_AFTER_MS)).toBe(true)
  })

  it('computes earliest collapsed stuck-sync deadline when running toolSince diverges', () => {
    const r0 = makeSession('r1', {
      status: 'running',
      phase: 'read',
      activity: {
        entryId: 'e-r0',
        toolKind: 'read',
        title: 'Read',
        detail: 'a.ts',
        startedAt: NOW,
      },
    })
    const r1 = makeSession('r1', {
      status: 'running',
      phase: 'read',
      activity: {
        entryId: 'e-r1',
        toolKind: 'read',
        title: 'Read',
        detail: 'b.ts',
        startedAt: NOW + 10_000,
      },
    })
    const rNoTool = makeSession('r1', {
      status: 'running',
      phase: 'read',
      activity: null,
    })

    const v0 = buildView([makeHost([r0])], NOW).view
    const v1 = buildView([makeHost([r1])], NOW + 10_000).view
    const vNoTool = buildView([makeHost([rNoTool])], NOW + 10_000).view

    // Same toolSince -> no stuck sync needed.
    expect(nextCollapsedStuckSyncAt(v0, v0, STUCK_AFTER_MS, STUCK_SYNC_MARGIN_MS)).toBeNull()
    // Older sent toolSince would falsely expire first -> sync before sent.toolSince + STUCK_AFTER_MS.
    expect(nextCollapsedStuckSyncAt(v0, v1, STUCK_AFTER_MS, STUCK_SYNC_MARGIN_MS)).toBe(
      NOW + STUCK_AFTER_MS - STUCK_SYNC_MARGIN_MS,
    )
    // Tool ended -> still clear stale sent toolSince before helper falsely marks it stuck.
    expect(nextCollapsedStuckSyncAt(v0, vNoTool, STUCK_AFTER_MS, STUCK_SYNC_MARGIN_MS)).toBe(
      NOW + STUCK_AFTER_MS - STUCK_SYNC_MARGIN_MS,
    )
    // Tool started when sent had null -> sync shortly before new tool becomes stuck.
    expect(nextCollapsedStuckSyncAt(vNoTool, v1, STUCK_AFTER_MS, STUCK_SYNC_MARGIN_MS)).toBe(
      NOW + 10_000 + STUCK_AFTER_MS - STUCK_SYNC_MARGIN_MS,
    )
  })

  it('syncs reduceMotion in hello, during handshake, and on settings/appearance changes', async () => {
    let colorMode: ColorMode = 'dark'
    let reduceMotion: ReduceMotion = 'system'
    const helper = new FakeIslandHelper()

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => colorMode,
      reduceMotion: () => reduceMotion,
      version: '0.1.89',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => helper,
      connectLocal: () => ({
        request: async () => [] as never,
        close: () => {},
      }),
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => NOW,
    })

    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()

    expect(helper.sent[0]).toMatchObject({
      type: 'hello',
      colorMode: 'dark',
      reduceMotion: 'system',
    })

    // Flip reduceMotion during handshake before ready arrives.
    reduceMotion = 'always'
    bridge.settingsChanged()
    expect(helper.sent.filter((m) => m.type === 'appearance')).toHaveLength(0)

    helper.emit({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '1.0.0' })
    await Promise.resolve()

    expect(helper.sent.filter((m) => m.type === 'appearance')).toEqual([
      { type: 'appearance', colorMode: 'dark', reduceMotion: 'always' },
    ])

    // Unchanged settings produce no duplicate appearance message.
    bridge.settingsChanged()
    expect(helper.sent.filter((m) => m.type === 'appearance')).toHaveLength(1)

    // Turning reduceMotion back to system syncs immediately.
    reduceMotion = 'system'
    bridge.settingsChanged()
    expect(helper.sent.filter((m) => m.type === 'appearance').at(-1)).toEqual({
      type: 'appearance',
      colorMode: 'dark',
      reduceMotion: 'system',
    })

    // System color mode update preserves current reduceMotion value.
    colorMode = 'light'
    bridge.appearanceChanged()
    expect(helper.sent.filter((m) => m.type === 'appearance').at(-1)).toEqual({
      type: 'appearance',
      colorMode: 'light',
      reduceMotion: 'system',
    })

    await bridge.stopAndWait()
  })

  it('suppresses expanded-only 50ms remote streaming diffs while collapsed, flushes on expand/pop/stuck, and re-gates on collapse', async () => {
    vi.useFakeTimers()
    let clock = NOW
    const helper = new FakeIslandHelper()
    let remoteInitial: SessionSummary[] = [
      makeSession('remote-1', {
        status: 'running',
        phase: 'read',
        turnStartedAt: NOW,
        updatedAt: NOW,
        activity: {
          entryId: 'e-rem-0',
          toolKind: 'read',
          title: 'Read',
          detail: 'src/a.ts',
          startedAt: NOW,
        },
      }),
    ]

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.89',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => helper,
      connectLocal: () => ({
        request: async () => [] as never,
        close: () => {},
      }),
      callRemote: async (_hostId, method) => {
        if (method === 'sessions.list') return remoteInitial
        if (method === 'bots.list') return { bots: [] }
        return []
      },
      openRemotes: () => ['mac-mini'],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => clock,
    })

    bridge.remoteHosts([{ id: 'mac-mini', name: 'Mac mini', platform: 'darwin' }])
    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()
    helper.emit({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '1.0.0' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    // Flush initial remote load into the helper view.
    clock += COALESCE_MS
    vi.advanceTimersByTime(COALESCE_MS)
    const changesBeforeStream = helper.sent.filter((m) => m.type === 'change').length
    expect(changesBeforeStream).toBe(1)

    // 1. Burst of expanded-only streaming updates (line, toolSince, subagents) while collapsed.
    for (let i = 1; i <= 5; i++) {
      clock += 1_000
      const event: HostEvent = {
        type: 'session.summary',
        summary: makeSession('remote-1', {
          status: 'running',
          phase: 'read',
          turnStartedAt: NOW,
          updatedAt: clock,
          activity: {
            entryId: `e-rem-${i}`,
            toolKind: 'read',
            title: 'Read',
            detail: `src/file-${i}.ts`,
            startedAt: clock,
          },
          stillRunning: { commands: 0, subagents: i, reportsBack: true },
        }),
      }
      bridge.remoteEvent('mac-mini', event)
      clock += COALESCE_MS
      vi.advanceTimersByTime(COALESCE_MS)
    }
    expect(helper.sent.filter((m) => m.type === 'change')).toHaveLength(changesBeforeStream)

    // 2. Expanding immediately flushes deferred diffs without waiting another 50ms.
    helper.emit({ type: 'expanded' })
    const afterExpand = helper.sent.filter(
      (m): m is Extract<MainToIsland, { type: 'change' }> => m.type === 'change',
    )
    expect(afterExpand).toHaveLength(changesBeforeStream + 1)
    expect(afterExpand.at(-1)?.rows[0]?.line).toBe('Read src/file-5.ts')
    expect(afterExpand.at(-1)?.rows[0]?.subagents?.running).toBe(5)

    // 3. While expanded, line-only updates flow live on the 50ms cadence.
    clock += 1_000
    bridge.remoteEvent('mac-mini', {
      type: 'session.summary',
      summary: makeSession('remote-1', {
        status: 'running',
        phase: 'read',
        turnStartedAt: NOW,
        updatedAt: clock,
        activity: {
          entryId: 'e-rem-live',
          toolKind: 'read',
          title: 'Read',
          detail: 'src/live-expanded.ts',
          startedAt: clock,
        },
      }),
    })
    clock += COALESCE_MS
    vi.advanceTimersByTime(COALESCE_MS)
    const afterExpandedUpdate = helper.sent.filter(
      (m): m is Extract<MainToIsland, { type: 'change' }> => m.type === 'change',
    )
    expect(afterExpandedUpdate).toHaveLength(changesBeforeStream + 2)
    expect(afterExpandedUpdate.at(-1)?.rows[0]?.line).toBe('Read src/live-expanded.ts')

    // 4. Collapsing via `{ type: 'collapsed' }` re-enables collapsed suppression.
    const sentToolSince = clock - COALESCE_MS
    helper.emit({ type: 'collapsed' })
    clock += 10_000
    const nextToolSince = clock
    bridge.remoteEvent('mac-mini', {
      type: 'session.summary',
      summary: makeSession('remote-1', {
        status: 'running',
        phase: 'read',
        turnStartedAt: NOW,
        updatedAt: clock,
        activity: {
          entryId: 'e-rem-deferred',
          toolKind: 'read',
          title: 'Read',
          detail: 'src/deferred-collapsed.ts',
          startedAt: nextToolSince,
        },
      }),
    })
    clock += COALESCE_MS
    vi.advanceTimersByTime(COALESCE_MS)
    expect(helper.sent.filter((m) => m.type === 'change')).toHaveLength(changesBeforeStream + 2)

    // 5. Before sentToolSince + STUCK_AFTER_MS, stuckSyncTimer flushes so helper will not falsely mark stuck.
    const stuckSyncTarget = sentToolSince + STUCK_AFTER_MS - STUCK_SYNC_MARGIN_MS
    const remaining = stuckSyncTarget - clock
    expect(remaining).toBeGreaterThan(0)
    clock += remaining - 100
    vi.advanceTimersByTime(remaining - 100)
    expect(helper.sent.filter((m) => m.type === 'change')).toHaveLength(changesBeforeStream + 2)

    clock += 100
    vi.advanceTimersByTime(100)
    const afterStuckSync = helper.sent.filter(
      (m): m is Extract<MainToIsland, { type: 'change' }> => m.type === 'change',
    )
    expect(afterStuckSync).toHaveLength(changesBeforeStream + 3)
    expect(afterStuckSync.at(-1)?.rows[0]?.toolSince).toBe(nextToolSince)

    // 6. Legacy helper action (`open`) also marks collapsed, and attention() flushes deferred diffs before pop.
    helper.emit({ type: 'expanded' })
    helper.emit({ type: 'open', row: null })
    clock += 1_000
    bridge.remoteEvent('mac-mini', {
      type: 'session.summary',
      summary: makeSession('remote-1', {
        status: 'running',
        phase: 'read',
        projectPath: '/Users/dev/work/fresh-repo',
        turnStartedAt: NOW,
        updatedAt: clock,
        activity: {
          entryId: 'e-rem-pop',
          toolKind: 'read',
          title: 'Read',
          detail: 'src/before-pop.ts',
          startedAt: nextToolSince,
        },
      }),
    })
    clock += COALESCE_MS
    vi.advanceTimersByTime(COALESCE_MS)
    const countBeforePop = helper.sent.length
    expect(helper.sent.filter((m) => m.type === 'change')).toHaveLength(changesBeforeStream + 3)

    bridge.remoteAttention('mac-mini', {
      kind: 'error',
      sessionId: 'remote-1',
      title: 'Session failed',
      body: 'Unexpected error',
    })
    const emittedOnPop = helper.sent.slice(countBeforePop)
    expect(emittedOnPop.map((m) => m.type)).toEqual(['change', 'pop'])
    expect(emittedOnPop[0]).toMatchObject({
      type: 'change',
      rows: [expect.objectContaining({ project: 'fresh-repo' })],
    })
    expect(emittedOnPop[1]).toMatchObject({
      type: 'pop',
      row: 'mac-mini/remote-1',
      kind: 'error',
    })
    expect(emittedOnPop[1]).not.toHaveProperty('label')

    // 7. A turn that left background tasks says it has replied, as its system notification does.
    bridge.remoteAttention('mac-mini', {
      kind: 'turn-ended',
      sessionId: 'remote-1',
      title: 'Session',
      body: 'Started the build.',
      backgroundTasks: 2,
    })
    expect(helper.sent.at(-1)).toMatchObject({
      type: 'pop',
      label: 'Replied',
      body: 'Replied, 2 background tasks still running \u00b7 Started the build.',
    })

    remoteInitial = []
    bridge.quit()
  })
})

describe('Dynamic Island while background tasks go on (#9931)', () => {
  const replied = (overrides: Partial<SessionSummary> = {}) =>
    makeSession('bg', {
      attention: 'unread',
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      ...overrides,
    })
  const statusOf = (summary: SessionSummary) => {
    const { view } = buildView([makeHost([summary])], NOW)
    const row = view.rows.find((one) => one.sessionId === 'bg')
    return { status: row?.status, line: row?.line, running: view.summary.running }
  }

  it('waits for them neither done nor running, and is done once they end', () => {
    setLocale('en')
    const waiting = { status: 'idle', line: 'Waiting on background tasks', running: 0 }
    expect(statusOf(replied())).toEqual(waiting)
    expect(statusOf(replied({ status: 'running', phase: 'waiting_background' }))).toEqual(waiting)
    expect(statusOf(replied({ stillRunning: null }))).toMatchObject({ status: 'unread' })
    expect(statusOf(replied({ status: 'running', phase: 'working' }))).toMatchObject({
      status: 'running',
      running: 1,
    })
  })
})
