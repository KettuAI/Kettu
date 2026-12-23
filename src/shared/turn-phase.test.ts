import { describe, expect, it } from 'vitest'
import { isActivelyRunning, isWaitingBackground, type SessionSummary } from './agent-host'
import { groupSessions } from './session-groups'
import {
  applyPatches,
  threadFromSnapshot,
  type Patch,
  type ThreadEntry,
  type ThreadState,
} from './thread'
import {
  advanceWritingActivity,
  effectiveTurnPhase,
  effectiveWritingEntryId,
  isWritingStalled,
  syncWritingActivitySnapshot,
  turnPhase,
  WRITING_STALL_MS,
  writingEntryId,
  writingStallDelayMs,
  type WritingActivity,
} from './turn-phase'

function thread(
  entries: ThreadEntry[],
  sessionOverrides: Partial<ThreadState['session']> = {},
): ThreadState {
  return threadFromSnapshot({
    session: {
      id: 's-1',
      agentId: 'antigravity',
      projectPath: '/repo',
      acpSessionId: 'acp-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: 1_000,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
      ...sessionOverrides,
    },
    entries,
    seq: 1,
  })
}

describe('turnPhase while waiting on background work', () => {
  const streamingReply: ThreadEntry = {
    kind: 'agent',
    id: 'e:1',
    markdown: 'Started a background task.',
    attachments: [],
    streaming: true,
  }

  const settledReply: ThreadEntry = {
    ...streamingReply,
    streaming: false,
  }

  it('reports writing while an agent message streams normally', () => {
    const state = thread([streamingReply])
    expect(turnPhase(state)).toEqual({ phase: 'writing', count: 1 })
  })

  it('reports waiting_background once waitingBackground is set', () => {
    const state = thread([settledReply], { waitingBackground: true })
    expect(turnPhase(state)).toEqual({ phase: 'waiting_background', count: 1 })

    // Even before a streaming flag clears, waitingBackground suppresses the writing phase.
    const defensive = thread([streamingReply], { waitingBackground: true })
    expect(turnPhase(defensive)).toEqual({ phase: 'waiting_background', count: 1 })
  })

  it('still prioritizes awaiting_permission over waitingBackground', () => {
    const askingTool: ThreadEntry = {
      kind: 'tool',
      id: 't:ask-1',
      title: 'Run command',
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      permission: {
        requestId: 'req-1',
        options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
        risky: false,
      },
      permissionResult: null,
    }
    const state = thread([settledReply, askingTool], {
      status: 'awaiting_permission',
      waitingBackground: true,
    })
    expect(turnPhase(state)).toEqual({ phase: 'approval', count: 1 })
  })
})

describe('turnPhase while waiting on model response or retry (#6811)', () => {
  const userMsg: ThreadEntry = {
    kind: 'user',
    id: 'u:1',
    content: [{ type: 'text', text: 'Continue task' }],
  }
  const streamingReply: ThreadEntry = {
    kind: 'agent',
    id: 'a:1',
    markdown: 'Checking...',
    attachments: [],
    streaming: true,
  }
  const streamingThought: ThreadEntry = {
    kind: 'thought',
    id: 'th:1',
    markdown: 'Thinking...',
    streaming: true,
  }
  const runningTool: ThreadEntry = {
    kind: 'tool',
    id: 't:1',
    title: 'Run tests',
    toolKind: 'execute',
    status: 'in_progress',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
  const runningOtherTool: ThreadEntry = {
    kind: 'tool',
    id: 't:other',
    title: 'MCP call',
    toolKind: 'other',
    status: 'in_progress',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
  const completedTool: ThreadEntry = {
    ...runningTool,
    id: 't:done',
    status: 'completed',
  }

  it('surfaces waiting_model during silent wait or retry and yields writingEntryId', () => {
    const silent = thread([userMsg], { modelWait: { since: 1_000 } })
    expect(turnPhase(silent)).toEqual({ phase: 'waiting_model', count: 1 })

    const retrying = thread([completedTool], {
      modelWait: { since: 1_000, attempt: 3, error: 'stream idle timeout (5m0s)' },
    })
    expect(turnPhase(retrying)).toEqual({ phase: 'waiting_model', count: 3 })

    // Mid-stream stall leaves agent/thought streaming=true while modelWait takes precedence.
    const midStreamReply = thread([streamingReply], { modelWait: { since: 1_000, attempt: 1 } })
    expect(turnPhase(midStreamReply)).toEqual({ phase: 'waiting_model', count: 1 })
    expect(writingEntryId(midStreamReply)).toBeNull()

    const midStreamThought = thread([streamingThought], { modelWait: { since: 1_000 } })
    expect(turnPhase(midStreamThought)).toEqual({ phase: 'waiting_model', count: 1 })

    // Summary helpers still treat waiting_model as an actively running turn (not background-idle).
    const s = summary('s-1', {
      status: 'running',
      phase: 'waiting_model',
      modelWait: { since: 1_000 },
    })
    expect(isActivelyRunning(s)).toBe(true)
    expect(isWaitingBackground(s)).toBe(false)
  })

  it('reads a thought known by its estimate alone as thinking, unless the model went quiet', () => {
    const thinking = { thinkingTokens: 0 }
    expect(turnPhase(thread([userMsg], thinking)).phase).toBe('thinking')
    expect(turnPhase(thread([completedTool], thinking)).phase).toBe('thinking')
    expect(turnPhase(thread([streamingReply], thinking)).phase).toBe('thinking')
    expect(writingEntryId(thread([streamingReply], thinking))).toBeNull()
    expect(turnPhase(thread([runningTool], thinking)).phase).toBe('execute')
    expect(turnPhase(thread([userMsg], { ...thinking, modelWait: { since: 1 } })).phase).toBe(
      'waiting_model',
    )
    expect(turnPhase(thread([userMsg], { ...thinking, status: 'ready' })).phase).toBe('working')
    expect(turnPhase(thread([userMsg], { thinkingTokens: null })).phase).toBe('working')
  })

  it('still prioritizes active tools, approvals, background wait, compaction, and blocking cards over modelWait', () => {
    const modelWait = { since: 1_000, attempt: 2, error: 'timeout' }
    expect(turnPhase(thread([runningTool], { modelWait }))).toEqual({ phase: 'execute', count: 1 })
    expect(turnPhase(thread([runningOtherTool], { modelWait }))).toEqual({
      phase: 'working',
      count: 1,
    })
    expect(turnPhase(thread([userMsg], { waitingBackground: true, modelWait }))).toEqual({
      phase: 'waiting_background',
      count: 1,
    })
    expect(
      turnPhase(
        thread([userMsg], {
          status: 'awaiting_permission',
          modelWait,
        }),
      ),
    ).toEqual({ phase: 'approval', count: 1 })
    expect(
      turnPhase(
        thread([{ kind: 'compaction', id: 'c:1', status: 'in_progress', summary: '' }], {
          modelWait,
        }),
      ),
    ).toEqual({ phase: 'compacting', count: 1 })
    expect(turnPhase(thread([userMsg], { status: 'ready', modelWait }))).toEqual({
      phase: 'working',
      count: 1,
    })
  })
})

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'antigravity',
    projectPath: '/repo',
    scratch: false,
    title: id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

describe('isWaitingBackground and isActivelyRunning', () => {
  it('distinguishes idle background wait from active running turns', () => {
    expect(isWaitingBackground({ status: 'running', phase: 'waiting_background' })).toBe(true)
    expect(isActivelyRunning({ status: 'running', phase: 'waiting_background' })).toBe(false)

    expect(isWaitingBackground({ status: 'running', phase: 'writing' })).toBe(false)
    expect(isActivelyRunning({ status: 'running', phase: 'writing' })).toBe(true)

    expect(isWaitingBackground({ status: 'running', phase: null })).toBe(false)
    expect(isActivelyRunning({ status: 'running', phase: null })).toBe(true)

    expect(isActivelyRunning({ status: 'awaiting_permission', phase: null })).toBe(true)
    expect(isActivelyRunning({ status: 'ready', phase: null })).toBe(false)
    expect(isActivelyRunning({ status: 'closed', phase: null })).toBe(false)
  })

  it('excludes daemon/command/timer waiting_background sessions from groupSessions.running until they wake up', () => {
    const waitingCmd = summary('s-wait-cmd', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      updatedAt: 100,
    })
    const waitingTimer = summary('s-wait-timer', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
      updatedAt: 95,
    })
    const waitingDaemon = summary('s-wait-daemon', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
      updatedAt: 92,
    })
    const active = summary('s-run', { status: 'running', phase: 'writing', updatedAt: 90 })
    const groups = groupSessions([waitingCmd, waitingTimer, waitingDaemon, active])
    expect(groups.running.map((s) => s.id)).toEqual(['s-run'])

    // Once background work wakes the session up, it returns to the running group immediately.
    const woken = { ...waitingCmd, phase: 'writing' as const, stillRunning: null }
    expect(groupSessions([woken, active]).running.map((s) => s.id)).toEqual(['s-wait-cmd', 's-run'])
  })

  it('includes waiting_background sessions in groupSessions.running while active sub-agents run (#7220)', () => {
    const waitingParent = summary('s-parent', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 2, reportsBack: true },
      updatedAt: 100,
    })
    const childA = summary('s-sub-1', {
      origin: 'subagent',
      parentId: 's-parent',
      status: 'running',
      phase: 'execute',
      updatedAt: 105,
    })
    const childB = summary('s-sub-2', {
      origin: 'subagent',
      parentId: 's-parent',
      status: 'starting',
      updatedAt: 104,
    })
    const active = summary('s-run', { status: 'running', phase: 'writing', updatedAt: 90 })
    const groups = groupSessions([waitingParent, childA, childB, active])
    expect(groups.running.map((s) => s.id)).toEqual(['s-parent', 's-run'])
  })

  it('keeps read-only bot_work sessions out of needsYou and surfaces escalated bot_main instead', () => {
    const botWork = summary('s-work', {
      origin: 'bot_work',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      updatedAt: 100,
    })
    const botMain = summary('s-main', {
      origin: 'bot_main',
      status: 'ready',
      attention: 'permission',
      permissionCount: 1,
      updatedAt: 90,
    })
    const groups = groupSessions([botWork, botMain])
    expect(groups.needsYou.map((s) => s.id)).toEqual(['s-main'])
    expect(groups.running.map((s) => s.id)).toEqual(['s-work'])
  })
})

describe('turnPhase and writingEntryId boundary parity', () => {
  const streamingReply: ThreadEntry = {
    kind: 'agent',
    id: 'a:1',
    markdown: 'Drafting response...',
    attachments: [],
    streaming: true,
  }

  const settledReply: ThreadEntry = {
    ...streamingReply,
    streaming: false,
  }

  const quietEntries: { label: string; entry: ThreadEntry }[] = [
    {
      label: 'plan',
      entry: {
        kind: 'plan',
        id: 'p:1',
        items: [{ content: 'Step 1', priority: 'medium', status: 'in_progress' }],
      },
    },
    {
      label: 'notice',
      entry: { kind: 'notice', id: 'n:1', severity: 'info', title: 'Heads up' },
    },
    {
      label: 'artifact',
      entry: {
        kind: 'artifact',
        id: 'art:1',
        artifactId: 'art_1',
        title: 'Design doc',
        action: 'create',
        version: 1,
        writes: 1,
        after: 'a:1',
      },
    },
    {
      label: 'session_started',
      entry: { kind: 'session_started', id: 'ss:1', sessionId: 'child-1', after: 'a:1' },
    },
    {
      label: 'git',
      entry: { kind: 'git', id: 'g:1', event: 'branch', branch: 'feat/demo', after: 'a:1' },
    },
    {
      label: 'memory',
      entry: {
        kind: 'memory',
        id: 'm:1',
        layer: 'project',
        action: 'remember',
        memoryId: 'mem-1',
        title: 'Remember convention',
        status: 'written',
        undo: null,
        draft: null,
        after: 'a:1',
      },
    },
    {
      label: 'control_note',
      entry: {
        kind: 'control_note',
        id: 'cn:1',
        surface: 'browser',
        event: 'handed_back',
        durationMs: 1_500,
        after: 'a:1',
      },
    },
    {
      label: 'resolved control_ask',
      entry: {
        kind: 'control_ask',
        id: 'ca:done',
        surface: 'browser',
        step: 'sign_in',
        target: 'Tab 1',
        reason: 'Sign in required',
        outcome: 'done',
        after: 'a:1',
      },
    },
    {
      label: 'task_delivery',
      entry: {
        kind: 'task_delivery',
        id: 'td:1',
        taskId: 'task-1',
        title: 'Done',
        status: 'done',
        steps: 1,
        durationMs: 2_000,
        deliverables: [],
        written: null,
        after: 'a:1',
      },
    },
    {
      label: 'plugin_denial',
      entry: {
        kind: 'plugin_denial',
        id: 'pd:1',
        pluginId: 'plug-1',
        plugin: 'Plugin',
        request: 'Write file',
        reason: 'Denied',
        after: 'a:1',
      },
    },
    {
      label: 'remote_delegation',
      entry: {
        kind: 'remote_delegation',
        id: 'rd:1',
        delegationId: 'del-1',
        phase: 'started',
        targetHostId: '0123456789abcdef0123456789abcdef',
        targetHostName: 'Work PC',
        targetSessionId: 'remote-session-1',
        targetProjectPath: '/repo',
        targetProjectName: 'repo',
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        targetTitle: 'Run build',
        at: 1_700_000_000_000,
        after: 'a:1',
      },
    },
  ]

  it('keeps writing phase and writingEntryId aligned when quiet/card entries follow a streaming reply', () => {
    for (const { label, entry } of quietEntries) {
      const state = thread([streamingReply, entry])
      expect(turnPhase(state), label).toEqual({ phase: 'writing', count: 1 })
      expect(writingEntryId(state), label).toBe('a:1')
    }
  })

  it('switches both turnPhase and writingEntryId out of writing when a subagent card follows', () => {
    const subagent: ThreadEntry = { kind: 'subagent', id: 's:child', sessionId: 'child-1' }
    const state = thread([streamingReply, subagent])
    expect(turnPhase(state)).toEqual({ phase: 'working', count: 1 })
    expect(writingEntryId(state)).toBeNull()

    const withArtifactAfterSubagent = thread([streamingReply, subagent, quietEntries[2]!.entry])
    expect(turnPhase(withArtifactAfterSubagent)).toEqual({ phase: 'working', count: 1 })
    expect(writingEntryId(withArtifactAfterSubagent)).toBeNull()
  })

  it('switches both turnPhase and writingEntryId out of writing for a pending control_ask', () => {
    const pendingAsk: ThreadEntry = {
      kind: 'control_ask',
      id: 'ca:pending',
      surface: 'browser',
      step: 'sign_in',
      target: 'Tab 1',
      reason: 'Please sign in',
      outcome: null,
      after: 'a:1',
    }
    const state = thread([streamingReply, pendingAsk])
    expect(turnPhase(state)).toEqual({ phase: 'working', count: 1 })
    expect(writingEntryId(state)).toBeNull()
  })

  it('keeps tool, thinking, compacting, settled, and non-running transitions aligned', () => {
    const completedArtifactTool: ThreadEntry = {
      kind: 'tool',
      id: 't:art',
      title: 'mcp__kettu__create_artifact',
      toolKind: 'edit',
      status: 'completed',
      content: [],
      locations: [],
      permission: null,
      permissionResult: null,
    }
    const afterArtifactWrite = thread([
      streamingReply,
      completedArtifactTool,
      quietEntries[2]!.entry,
    ])
    expect(turnPhase(afterArtifactWrite)).toEqual({ phase: 'working', count: 1 })
    expect(writingEntryId(afterArtifactWrite)).toBeNull()

    const runningReadTool: ThreadEntry = {
      kind: 'tool',
      id: 't:read',
      title: 'Read file',
      toolKind: 'read',
      status: 'in_progress',
      content: [],
      locations: [],
      permission: null,
      permissionResult: null,
    }
    const readingAfterSubagent = thread([
      streamingReply,
      { kind: 'subagent', id: 's:child', sessionId: 'child-1' },
      runningReadTool,
    ])
    expect(turnPhase(readingAfterSubagent)).toEqual({ phase: 'read', count: 1 })
    expect(writingEntryId(readingAfterSubagent)).toBeNull()

    const runningToolBeforeSessionStarted = thread([
      streamingReply,
      runningReadTool,
      quietEntries[3]!.entry,
    ])
    expect(turnPhase(runningToolBeforeSessionStarted)).toEqual({ phase: 'read', count: 1 })
    expect(writingEntryId(runningToolBeforeSessionStarted)).toBeNull()

    const thinking = thread([
      streamingReply,
      { kind: 'thought', id: 'th:1', markdown: 'Considering...', streaming: true },
    ])
    expect(turnPhase(thinking)).toEqual({ phase: 'thinking', count: 1 })
    expect(writingEntryId(thinking)).toBeNull()

    const compacting = thread([
      streamingReply,
      { kind: 'compaction', id: 'c:1', status: 'in_progress', summary: '' },
    ])
    expect(turnPhase(compacting)).toEqual({ phase: 'compacting', count: 1 })
    expect(writingEntryId(compacting)).toBeNull()

    const settled = thread([settledReply])
    expect(turnPhase(settled)).toEqual({ phase: 'working', count: 1 })
    expect(writingEntryId(settled)).toBeNull()

    // A non-running session never reports an active writing entry even if a stale flag remains.
    expect(writingEntryId(thread([streamingReply], { status: 'ready' }))).toBeNull()
    expect(writingEntryId(thread([streamingReply], { status: 'awaiting_permission' }))).toBeNull()
  })
})

describe('writing stall detection and TurnStatus fallback (#4315)', () => {
  const streamingReply = (id = 'a:1', markdown = '接下来开始编写后端代码。'): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown,
    attachments: [],
    streaming: true,
  })

  const planEntry = (id = 'p:1', content = 'Write backend code'): ThreadEntry => ({
    kind: 'plan',
    id,
    items: [{ content, priority: 'medium', status: 'in_progress' }],
  })

  function step(
    state: ThreadState,
    activity: WritingActivity | null,
    patches: readonly Patch[],
    now: number,
  ): { state: ThreadState; activity: WritingActivity | null; stalled: boolean } {
    const nextState = applyPatches(state, patches)
    const nextActivity = advanceWritingActivity(activity, state, nextState, patches, now)
    return {
      state: nextState,
      activity: nextActivity,
      stalled: isWritingStalled(nextActivity, now),
    }
  }

  it('stays in writing during continuous prose and falls back to working after 6s of silence', () => {
    const initial = thread([])
    const start = step(initial, null, [{ op: 'entry.add', entry: streamingReply() }], 1_000)
    expect(start.activity).toEqual({
      entryId: 'a:1',
      lastTextAt: 1_000,
      markdownLength: 12,
      planUpdatedAfterText: false,
    })
    expect(start.stalled).toBe(false)
    expect(writingStallDelayMs(start.activity, 1_000)).toBe(WRITING_STALL_MS)
    expect(effectiveTurnPhase(start.state, false)).toEqual({ phase: 'writing', count: 1 })
    expect(effectiveWritingEntryId(start.state, false)).toBe('a:1')

    // Continuous prose at 3s refreshes the silence clock and keeps writing active.
    const chunk = step(
      start.state,
      start.activity,
      [{ op: 'entry.appendText', id: 'a:1', text: '先创建迁移。' }],
      4_000,
    )
    expect(chunk.activity?.lastTextAt).toBe(4_000)
    expect(chunk.stalled).toBe(false)
    expect(isWritingStalled(chunk.activity, 4_000 + WRITING_STALL_MS - 1)).toBe(false)
    expect(writingStallDelayMs(chunk.activity, 4_000 + WRITING_STALL_MS - 1)).toBe(1)

    // At exactly 6_000 ms without new prose, fallback switches cleanly to working.
    const atThreshold = 4_000 + WRITING_STALL_MS
    expect(isWritingStalled(chunk.activity, atThreshold)).toBe(true)
    expect(writingStallDelayMs(chunk.activity, atThreshold)).toBe(0)
    expect(effectiveTurnPhase(chunk.state, true)).toEqual({ phase: 'working', count: 1 })
    expect(effectiveWritingEntryId(chunk.state, true)).toBeNull()

    // Resuming non-empty prose on the same entry seamlessly returns to writing.
    const resumed = step(
      chunk.state,
      chunk.activity,
      [{ op: 'entry.appendText', id: 'a:1', text: '已完成。' }],
      atThreshold + 25_000,
    )
    expect(resumed.stalled).toBe(false)
    expect(resumed.activity?.lastTextAt).toBe(atThreshold + 25_000)
    expect(effectiveTurnPhase(resumed.state, resumed.stalled)).toEqual({
      phase: 'writing',
      count: 1,
    })
    expect(effectiveWritingEntryId(resumed.state, resumed.stalled)).toBe('a:1')
  })

  it('does not reset silence clock on empty appends, usage updates, or unrelated entries', () => {
    const start = step(thread([]), null, [{ op: 'entry.add', entry: streamingReply() }], 1_000)

    const emptyAppend = step(
      start.state,
      start.activity,
      [{ op: 'entry.appendText', id: 'a:1', text: '' }],
      5_000,
    )
    expect(emptyAppend.activity?.lastTextAt).toBe(1_000)

    // Token usage growth while generating large tool arguments must not keep writing stuck open.
    const usageUpdate = step(
      emptyAppend.state,
      emptyAppend.activity,
      [
        {
          op: 'session.update',
          changes: { usage: { used: 18_400, size: 200_000, cost: null, tokens: null } },
        },
      ],
      1_000 + WRITING_STALL_MS,
    )
    expect(usageUpdate.activity?.lastTextAt).toBe(1_000)
    expect(usageUpdate.stalled).toBe(true)

    // Quiet notice or unchanged markdown update also never un-stalls writing.
    const withNotice = step(
      usageUpdate.state,
      usageUpdate.activity,
      [
        {
          op: 'entry.add',
          entry: { kind: 'notice', id: 'n:1', severity: 'info', title: 'FYI' },
        },
        {
          op: 'entry.update',
          id: 'a:1',
          changes: { markdown: '接下来开始编写后端代码。' },
        },
      ],
      1_000 + WRITING_STALL_MS + 2_000,
    )
    expect(withNotice.stalled).toBe(true)
    expect(withNotice.activity?.lastTextAt).toBe(1_000)
  })

  it('yields immediately when a plan is added or updated during writing and resumes on new prose', () => {
    const start = step(thread([]), null, [{ op: 'entry.add', entry: streamingReply() }], 1_000)

    // First plan creation (`entry.add`) immediately yields to working.
    const afterPlanAdd = step(
      start.state,
      start.activity,
      [{ op: 'entry.add', entry: planEntry('p:1', 'Step 1') }],
      1_500,
    )
    expect(afterPlanAdd.activity?.planUpdatedAfterText).toBe(true)
    expect(afterPlanAdd.stalled).toBe(true)
    expect(writingStallDelayMs(afterPlanAdd.activity, 1_500)).toBeNull()
    expect(effectiveTurnPhase(afterPlanAdd.state, afterPlanAdd.stalled)).toEqual({
      phase: 'working',
      count: 1,
    })
    expect(effectiveWritingEntryId(afterPlanAdd.state, afterPlanAdd.stalled)).toBeNull()

    // More prose on the same agent entry resumes writing even though `p:1` remains after `a:1`.
    const resumed = step(
      afterPlanAdd.state,
      afterPlanAdd.activity,
      [{ op: 'entry.appendText', id: 'a:1', text: '准备写入核心实现。' }],
      2_000,
    )
    expect(resumed.activity?.planUpdatedAfterText).toBe(false)
    expect(resumed.stalled).toBe(false)
    expect(effectiveTurnPhase(resumed.state, resumed.stalled)).toEqual({
      phase: 'writing',
      count: 1,
    })
    expect(effectiveWritingEntryId(resumed.state, resumed.stalled)).toBe('a:1')

    // Subsequent plan update (`entry.update` on existing plan) yields immediately again.
    const afterPlanUpdate = step(
      resumed.state,
      resumed.activity,
      [
        {
          op: 'entry.update',
          id: 'p:1',
          changes: {
            items: [{ content: 'Step 2', priority: 'high', status: 'in_progress' }],
          },
        },
      ],
      2_500,
    )
    expect(afterPlanUpdate.activity?.planUpdatedAfterText).toBe(true)
    expect(afterPlanUpdate.stalled).toBe(true)

    // Markdown growth via `entry.update` also seamlessly restores writing.
    const resumedViaUpdate = step(
      afterPlanUpdate.state,
      afterPlanUpdate.activity,
      [
        {
          op: 'entry.update',
          id: 'a:1',
          changes: { markdown: '接下来开始编写后端代码。准备写入核心实现。继续。' },
        },
      ],
      3_000,
    )
    expect(resumedViaUpdate.activity?.planUpdatedAfterText).toBe(false)
    expect(resumedViaUpdate.stalled).toBe(false)
  })

  it('respects patch order within a single batch to prevent spurious flicker', () => {
    // Plan added before agent starts writing in the same batch -> active writing.
    const planThenAgent = step(
      thread([]),
      null,
      [
        { op: 'entry.add', entry: planEntry('p:1') },
        { op: 'entry.add', entry: streamingReply('a:1') },
      ],
      1_000,
    )
    expect(planThenAgent.stalled).toBe(false)
    expect(planThenAgent.activity?.planUpdatedAfterText).toBe(false)

    // Agent text followed by plan update in the same batch -> stalled immediately.
    const textThenPlan = step(
      planThenAgent.state,
      planThenAgent.activity,
      [
        { op: 'entry.appendText', id: 'a:1', text: '开始修改。' },
        {
          op: 'entry.update',
          id: 'p:1',
          changes: { items: [{ content: 'Edit', priority: 'medium', status: 'in_progress' }] },
        },
      ],
      2_000,
    )
    expect(textThenPlan.stalled).toBe(true)
    expect(textThenPlan.activity?.planUpdatedAfterText).toBe(true)

    // Plan update followed by new prose in the same batch -> stays in active writing.
    const planThenText = step(
      textThenPlan.state,
      textThenPlan.activity,
      [
        {
          op: 'entry.update',
          id: 'p:1',
          changes: { items: [{ content: 'Verify', priority: 'medium', status: 'in_progress' }] },
        },
        { op: 'entry.appendText', id: 'a:1', text: '继续说明。' },
      ],
      3_000,
    )
    expect(planThenText.stalled).toBe(false)
    expect(planThenText.activity?.planUpdatedAfterText).toBe(false)
  })

  it('clears activity when another phase takes over and never overrides non-writing phases', () => {
    const start = step(thread([]), null, [{ op: 'entry.add', entry: streamingReply() }], 1_000)

    const toolStarted = step(
      start.state,
      start.activity,
      [
        {
          op: 'entry.add',
          entry: {
            kind: 'tool',
            id: 't:1',
            title: 'write_file',
            toolKind: 'edit',
            status: 'in_progress',
            content: [],
            locations: [],
            permission: null,
            permissionResult: null,
          },
        },
      ],
      20_000,
    )
    expect(toolStarted.activity).toBeNull()
    expect(toolStarted.stalled).toBe(false)
    // Even if a caller passes writingStalled=true defensively, non-writing phases stay intact.
    expect(effectiveTurnPhase(toolStarted.state, true)).toEqual({ phase: 'edit', count: 1 })
    expect(effectiveWritingEntryId(toolStarted.state, true)).toBeNull()

    // Starting a new streaming agent entry begins a fresh unstalled window.
    const nextReply = step(
      toolStarted.state,
      toolStarted.activity,
      [
        { op: 'entry.update', id: 't:1', changes: { status: 'completed' } },
        { op: 'entry.add', entry: streamingReply('a:2', '已写入完成。') },
      ],
      25_000,
    )
    expect(nextReply.activity).toEqual({
      entryId: 'a:2',
      lastTextAt: 25_000,
      markdownLength: 6,
      planUpdatedAfterText: false,
    })
    expect(nextReply.stalled).toBe(false)

    // Settling the reply or leaving running clears writing activity.
    const settled = step(
      nextReply.state,
      nextReply.activity,
      [{ op: 'entry.update', id: 'a:2', changes: { streaming: false } }],
      26_000,
    )
    expect(settled.activity).toBeNull()

    const waitingBg = step(
      nextReply.state,
      nextReply.activity,
      [{ op: 'session.update', changes: { waitingBackground: true } }],
      26_000,
    )
    expect(waitingBg.activity).toBeNull()
    expect(effectiveTurnPhase(waitingBg.state, true)).toEqual({
      phase: 'waiting_background',
      count: 1,
    })
  })

  it('reconciles snapshots without resetting stalled state and handles fresh plan-trailing snapshots', () => {
    // Fresh open with a plan entry already following the streaming agent reply starts stalled.
    const freshWithPlan = syncWritingActivitySnapshot(
      null,
      thread([streamingReply('a:1', '准备写文件。'), planEntry('p:1')]),
      5_000,
    )
    expect(freshWithPlan).toEqual({
      entryId: 'a:1',
      lastTextAt: 5_000,
      markdownLength: 6,
      planUpdatedAfterText: true,
    })
    expect(isWritingStalled(freshWithPlan, 5_000)).toBe(true)

    // Fresh open with plan BEFORE the agent reply starts actively writing.
    const freshNormal = syncWritingActivitySnapshot(
      null,
      thread([planEntry('p:1'), streamingReply('a:1', '正在输出。')]),
      5_000,
    )
    expect(freshNormal?.planUpdatedAfterText).toBe(false)
    expect(isWritingStalled(freshNormal, 5_000)).toBe(false)

    // Resync snapshot with unchanged markdown preserves the original silence clock (no 6s flash).
    const resyncUnchanged = syncWritingActivitySnapshot(
      freshNormal,
      thread([planEntry('p:1'), streamingReply('a:1', '正在输出。')]),
      12_000,
    )
    expect(resyncUnchanged).toBe(freshNormal)
    expect(isWritingStalled(resyncUnchanged, 12_000)).toBe(true)

    // Resync snapshot with newly grown markdown refreshes lastTextAt and clears stall.
    const resyncGrown = syncWritingActivitySnapshot(
      freshWithPlan,
      thread([streamingReply('a:1', '准备写文件。已完成。'), planEntry('p:1')]),
      12_000,
    )
    expect(resyncGrown).toEqual({
      entryId: 'a:1',
      lastTextAt: 12_000,
      markdownLength: 10,
      planUpdatedAfterText: false,
    })
    expect(isWritingStalled(resyncGrown, 12_000)).toBe(false)

    // thread.reset followed by replayed entries reconciles cleanly in patch order.
    const replayed = step(
      thread([streamingReply('a:1')]),
      freshNormal,
      [
        { op: 'thread.reset' },
        { op: 'entry.add', entry: streamingReply('a:1', '重放') },
        { op: 'entry.add', entry: planEntry('p:1') },
      ],
      15_000,
    )
    expect(replayed.activity?.planUpdatedAfterText).toBe(true)
    expect(replayed.stalled).toBe(true)
  })

  it('handles backward timestamps defensively without prematurely stalling or producing negative delays', () => {
    const activity: WritingActivity = {
      entryId: 'a:1',
      lastTextAt: 10_000,
      markdownLength: 4,
      planUpdatedAfterText: false,
    }
    expect(isWritingStalled(activity, 9_500)).toBe(false)
    expect(writingStallDelayMs(activity, 9_500)).toBe(WRITING_STALL_MS)
  })
})
