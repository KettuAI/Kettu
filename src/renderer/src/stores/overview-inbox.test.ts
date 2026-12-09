import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotRequest, BotView } from '@shared/bots'
import type { PendingPermission, ThreadEntry, ThreadState, ToolEntry } from '@shared/thread'
import type { TaskSummary, WorkflowSuggestion } from '@shared/workflow'
import {
  countInboxByFilter,
  entryToInboxItem,
  formatBadgeCount,
  isBatchEligible,
  isEntryWaiting,
  lastAgentMessageBefore,
  overviewBadgeCounts,
  permissionRiskOf,
  settledOutcomeOf,
  suggestionToInboxItem,
} from '@renderer/features/overview/inbox-model'
import { overviewRows } from '@renderer/features/overview/model'
import { activeOverviewTree } from '@renderer/stores/sessions'

const STD_OPTIONS: PendingPermission['options'] = [
  { id: 'once', name: 'Allow once', kind: 'allow_once' },
  { id: 'always', name: 'Always allow', kind: 'allow_always' },
  { id: 'deny', name: 'Deny', kind: 'reject_once' },
]

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's-1',
    agentId: 'claude-code',
    projectPath: '/repo',
    title: 'Fix sidebar',
    status: 'awaiting_permission',
    attention: 'permission',
    permissionCount: 1,
    parentId: null,
    origin: 'user',
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as SessionSummary
}

function makeToolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 'e-1',
    title: 'Run command',
    toolKind: 'execute',
    status: 'pending',
    locations: [],
    content: [],
    rawInput: 'pnpm vitest run src/main/relay',
    permission: {
      requestId: 'req-1',
      options: STD_OPTIONS,
      risk: 'safe',
    },
    permissionResult: null,
    ...overrides,
  }
}

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 't-1',
    projectPath: '/repo',
    title: 'Ship feature',
    workflowId: 'wf-1',
    workflowName: 'Feature flow',
    status: 'running',
    end: null,
    steps: [],
    at: 1,
    needsYou: true,
    needKinds: ['review'],
    error: false,
    running: false,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    endedAt: null,
    from: null,
    ...overrides,
  }
}

describe('permissionRiskOf', () => {
  it('prefers explicit three-tier risk over legacy boolean risky and toolKind', () => {
    expect(
      permissionRiskOf('execute', {
        requestId: 'r1',
        options: STD_OPTIONS,
        risk: 'safe',
        risky: true,
      }),
    ).toBe('safe')
    expect(
      permissionRiskOf('read', {
        requestId: 'r2',
        options: STD_OPTIONS,
        risk: 'destructive',
      }),
    ).toBe('destructive')
    expect(
      permissionRiskOf('edit', {
        requestId: 'r3',
        options: STD_OPTIONS,
        risk: 'risky',
      }),
    ).toBe('risky')
  })

  it('falls back to legacy risky boolean and toolKind when risk is omitted', () => {
    expect(
      permissionRiskOf('execute', { requestId: 'r1', options: STD_OPTIONS, risky: false }),
    ).toBe('safe')
    expect(permissionRiskOf('execute', { requestId: 'r2', options: STD_OPTIONS })).toBe('risky')
    expect(permissionRiskOf('delete', { requestId: 'r3', options: STD_OPTIONS })).toBe('risky')
    expect(permissionRiskOf('read', { requestId: 'r4', options: STD_OPTIONS })).toBe('safe')
  })
})

describe('entryToInboxItem & batch eligibility', () => {
  it('marks unflagged safe permissions as batch-eligible with mono command titles', () => {
    const summary = makeSummary()
    const item = entryToInboxItem(makeToolEntry(), summary, 5_000)
    expect(item).not.toBeNull()
    expect(item!.requestKind).toBe('permission')
    expect(item!.risk).toBe('safe')
    expect(item!.monoTitle).toBe(true)
    expect(item!.title).toBe('pnpm vitest run src/main/relay')
    expect(item!.showLastMessage).toBe(true)
    expect(item!.askedAt).toBe(5_000)
    expect(isBatchEligible(item!)).toBe(true)
    expect(item!.batchOptions).toEqual({
      requestId: 'req-1',
      allowOnceId: 'once',
      denyId: 'deny',
    })
  })

  it('excludes risky and destructive permissions from batch eligibility', () => {
    const summary = makeSummary()
    const risky = entryToInboxItem(
      makeToolEntry({
        id: 'e-risky',
        permission: { requestId: 'r-risky', options: STD_OPTIONS, risk: 'risky' },
      }),
      summary,
      3_000,
    )
    const destructive = entryToInboxItem(
      makeToolEntry({
        id: 'e-dest',
        rawInput: 'git worktree remove --force ../wt',
        permission: { requestId: 'r-dest', options: STD_OPTIONS, risk: 'destructive' },
      }),
      summary,
      3_000,
    )
    expect(risky?.risk).toBe('risky')
    expect(isBatchEligible(risky!)).toBe(false)
    expect(destructive?.risk).toBe('destructive')
    expect(isBatchEligible(destructive!)).toBe(false)
  })

  it('excludes questions, plans, MCP forms, access cards, control steps, GenUI, and workflows from batch', () => {
    const summary = makeSummary()
    const question = entryToInboxItem(
      makeToolEntry({
        id: 'e-q',
        permission: {
          requestId: 'r-q',
          options: STD_OPTIONS,
          questions: [
            {
              question: 'Which export format?',
              header: 'Format',
              multiSelect: false,
              allowsText: true,
              secret: false,
              options: [{ label: 'CSV' }],
            },
          ],
        },
      }),
      summary,
      3_000,
    )
    const plan = entryToInboxItem(
      makeToolEntry({
        id: 'e-p',
        permission: {
          requestId: 'r-p',
          options: STD_OPTIONS,
          plan: { markdown: '# Focus states plan\n\nCheck rings', previous: null },
        },
      }),
      summary,
      3_000,
    )
    const form = entryToInboxItem(
      makeToolEntry({
        id: 'e-f',
        permission: {
          requestId: 'r-f',
          options: STD_OPTIONS,
          elicitation: {
            kind: 'form',
            server: 'github',
            message: 'Enter token',
            fields: [],
          },
        },
      }),
      summary,
      3_000,
    )
    const origin: ThreadEntry = {
      kind: 'browser_origin',
      id: 'e-o',
      requestId: 1,
      origin: 'example.com',
      decision: null,
      after: null,
    }
    const originItem = entryToInboxItem(origin, summary, 3_000)

    const genui: ThreadEntry = {
      kind: 'genui',
      id: 'e-g',
      title: 'Pick chart',
      mode: 'spec',
      status: 'waiting',
      state: {},
      after: null,
    } as ThreadEntry
    const genuiItem = entryToInboxItem(genui, summary, 3_000)

    const suggestion = {
      id: 'wfs-abcdefghijkl',
      sessionId: summary.id,
      purpose: 'start',
      workflow: { name: 'Release workflow', locales: {} },
      tools: [],
      answer: { kind: 'waiting' },
      createdAt: 4_000,
    } as unknown as WorkflowSuggestion
    const workflowItem = suggestionToInboxItem(suggestion, summary, 'en')

    expect(question?.requestKind).toBe('question')
    expect(isBatchEligible(question!)).toBe(false)
    expect(plan?.requestKind).toBe('plan')
    expect(plan?.title).toBe('Focus states plan')
    expect(isBatchEligible(plan!)).toBe(false)
    expect(form?.requestKind).toBe('form')
    expect(isBatchEligible(form!)).toBe(false)
    expect(originItem?.requestKind).toBe('access')
    expect(isBatchEligible(originItem!)).toBe(false)
    expect(genuiItem?.requestKind).toBe('form')
    expect(isBatchEligible(genuiItem!)).toBe(false)
    expect(workflowItem?.requestKind).toBe('workflow')
    expect(isBatchEligible(workflowItem!)).toBe(false)

    const counts = countInboxByFilter([
      question!,
      plan!,
      form!,
      originItem!,
      genuiItem!,
      workflowItem!,
    ])
    expect(counts).toEqual({
      all: 6,
      permission: 1,
      decision: 0,
      question: 1,
      plan: 1,
      form: 2,
      workflow: 1,
      task: 0,
    })
  })

  it('classifies waiting decision entries under Decisions, excludes them from batch, and settles outcomes', () => {
    const summary = makeSummary({ id: 's-dec', status: 'ready', permissionCount: 1 })
    const waitingDecision: ThreadEntry = {
      kind: 'decision',
      id: 'dec-1',
      format: 1,
      version: 1,
      title: 'Which sidebar density?',
      context: 'Pick before updating the tokens.',
      options: [
        {
          id: 'curr',
          label: 'Current',
          summary: 'Keep spacing',
          then: 'No change',
          role: 'current',
          preview: { kind: 'html', htmlBlob: 'a'.repeat(64) },
        },
        {
          id: 'compact',
          label: 'Compact',
          summary: 'Tighter rows',
          then: 'Update tokens',
          recommended: true,
          preview: { kind: 'html', htmlBlob: 'b'.repeat(64) },
        },
      ],
      compare: 'swipe',
      blocking: false,
      status: 'waiting',
      answer: null,
      fallbackMarkdown: '### Which sidebar density?',
      fallbackImages: [],
      after: null,
      at: 5_000,
    }

    expect(isEntryWaiting(waitingDecision)).toBe(true)
    const item = entryToInboxItem(waitingDecision, summary, 5_000)
    expect(item).not.toBeNull()
    expect(item?.requestKind).toBe('decision')
    expect(item?.filterKind).toBe('decision')
    expect(item?.showLastMessage).toBe(false)
    expect(isBatchEligible(item!)).toBe(false)
    expect(countInboxByFilter([item!]).decision).toBe(1)

    const answeredDecision: ThreadEntry = {
      ...waitingDecision,
      status: 'answered',
      answer: { kind: 'pick', optionId: 'compact', answeredAt: 6_000 },
    }
    expect(isEntryWaiting(answeredDecision)).toBe(false)
    expect(settledOutcomeOf(answeredDecision)).toEqual({ kind: 'answered', deviceName: null })

    const noneDecision: ThreadEntry = {
      ...waitingDecision,
      status: 'answered',
      answer: { kind: 'none', answeredAt: 6_000 },
    }
    expect(settledOutcomeOf(noneDecision)).toEqual({ kind: 'denied', deviceName: null })
  })

  it('handles escalated bot_work_request entries and drops settled entries', () => {
    const main = makeSummary({ id: 'bot-main', origin: 'bot_main' })
    const escalated: ThreadEntry = {
      kind: 'bot_work_request',
      id: 'bwr-1',
      workSessionId: 'bot-work-1',
      workSessionTitle: 'Scan repo',
      workAgentId: 'codex',
      workHostId: 'host-remote',
      workHostName: 'Mac mini',
      toolTitle: 'rg -n foo',
      toolKind: 'execute',
      locations: [],
      rawInput: 'rg -n foo',
      permission: { requestId: 'req-bwr', options: STD_OPTIONS, risk: 'safe' },
      permissionResult: null,
      after: null,
    }
    const item = entryToInboxItem(escalated, main, 6_000)
    expect(item?.hostId).toBe('host-remote')
    expect(item?.agentId).toBe('codex')
    expect(item?.subtitleSession).toBe('Scan repo')
    expect(isBatchEligible(item!)).toBe(true)

    const settled: ThreadEntry = { ...escalated, permission: null, permissionResult: 'cancelled' }
    expect(isEntryWaiting(settled)).toBe(false)
    expect(entryToInboxItem(settled, main, 6_000)).toBeNull()
  })
})

describe('overviewBadgeCounts & formatBadgeCount', () => {
  it('counts individual waiting requests across local, remote, sub-sessions, and non-asking tasks without double-counting bot_work', () => {
    const local = makeSummary({ id: 's-local', permissionCount: 2, projectPath: '/repo' })
    const remote = makeSummary({
      id: 's-remote',
      permissionCount: 3,
      projectPath: 'host:dev-box:/repo',
    })
    const sub = makeSummary({
      id: 's-sub',
      parentId: 's-local',
      permissionCount: 1,
      projectPath: '/repo',
    })
    const botMain = makeSummary({
      id: 's-bot-main',
      origin: 'bot_main',
      permissionCount: 1,
      projectPath: '/bot',
    })
    const botWork = makeSummary({
      id: 's-bot-work',
      origin: 'bot_work',
      permissionCount: 1,
      projectPath: '/repo',
    })
    const ready = makeSummary({
      id: 's-ready',
      status: 'ready',
      attention: 'unread',
      permissionCount: 0,
      projectPath: '/repo',
    })
    const archived = makeSummary({
      id: 's-archived',
      permissionCount: 5,
      archivedAt: 10_000,
      projectPath: '/repo',
    })

    const byId = {
      [local.id]: local,
      [remote.id]: remote,
      [sub.id]: sub,
      [botMain.id]: botMain,
      [botWork.id]: botWork,
      [ready.id]: ready,
      [archived.id]: archived,
    }

    const askingTask = makeTask({ id: 't-asking', needKinds: ['asking'] })
    const reviewTask = makeTask({ id: 't-review', needKinds: ['review'] })
    const readyTask = makeTask({
      id: 't-done',
      status: 'done',
      needsYou: false,
      needKinds: [],
      unread: true,
    })

    const tasks = {
      [askingTask.id]: askingTask,
      [reviewTask.id]: reviewTask,
      [readyTask.id]: readyTask,
    }

    const counts = overviewBadgeCounts(tasks, byId, activeOverviewTree(byId))
    // 2 (local) + 3 (remote) + 1 (sub) + 1 (botMain) + 1 (reviewTask) = 8; botWork, archived, askingTask excluded.
    expect(counts.waiting).toBe(8)
    // ready session + readyTask = 2.
    expect(counts.ready).toBe(2)
  })

  it('在总览 Flow/Timeline 纳入未归档 bot_main，防重已上报 bot_work，并计入 bot_work 直审非工具权限', () => {
    const botMain = makeSummary({
      id: 's-bot-main',
      origin: 'bot_main',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      projectPath: '/bots/review/workspace',
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'main' },
    })
    const archivedChatMain = makeSummary({
      id: 's-bot-main-archived',
      origin: 'bot_main',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 2,
      projectPath: '/bots/review/workspace',
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'main' },
    })
    const escalatedWork = makeSummary({
      id: 's-bot-work-escalated',
      origin: 'bot_work',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      projectPath: '/repo',
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'work' },
    })
    const directWork = makeSummary({
      id: 's-bot-work-origin',
      origin: 'bot_work',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      directPermissionCount: 1,
      projectPath: '/repo',
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'work' },
    })
    const bots = {
      'bot-1': {
        id: 'bot-1',
        name: '云效评审助手',
        mainSessionId: botMain.id,
        chats: [
          { id: 'c-main', kind: 'main', sessionId: botMain.id, archived: false },
          { id: 'c-old', kind: 'topic', sessionId: archivedChatMain.id, archived: true },
        ],
      } as unknown as BotView,
    }
    const requestsById = {
      'req-1': {
        id: 'req-1',
        botId: 'bot-1',
        sessionId: escalatedWork.id,
        status: 'waiting_user',
        escalatedSessionId: botMain.id,
        escalatedEntryId: 'bwr-1',
      } as unknown as BotRequest,
    }
    const byId = {
      [botMain.id]: botMain,
      [archivedChatMain.id]: archivedChatMain,
      [escalatedWork.id]: escalatedWork,
      [directWork.id]: directWork,
    }

    const tree = activeOverviewTree(byId)
    expect(tree.map((n) => n.summary.id)).toContain(botMain.id)

    const escalatedSet = new Set([escalatedWork.id])
    const rows = overviewRows({}, tree, escalatedSet, { bots, requestsById })
    // bot_main 与带直审非工具权限的 bot_work 均进入等你处理；已归档对话与已由 bot_main 承载的 escalatedWork 不重复出现。
    expect(rows.map((r) => [r.key, r.state])).toEqual([
      [`session:${botMain.id}`, 'you'],
      [`session:${directWork.id}`, 'you'],
    ])

    const badge = overviewBadgeCounts({}, byId, tree, escalatedSet, { bots, requestsById })
    // 1 (botMain) + 1 (directWork) = 2；已归档 chat 与仅上报工具权限的 escalatedWork 不计入。
    expect(badge.waiting).toBe(2)
  })

  it('caps badge text at 99+', () => {
    expect(formatBadgeCount(1)).toBe('1')
    expect(formatBadgeCount(99)).toBe('99')
    expect(formatBadgeCount(100)).toBe('99+')
    expect(formatBadgeCount(450)).toBe('99+')
  })
})

describe('lastAgentMessageBefore', () => {
  it('returns the last non-empty agent message in the current turn before the entry', () => {
    const state = {
      order: ['u1', 'a1', 'u2', 'a2', 't1'],
      byId: {
        u1: { kind: 'user', id: 'u1', content: [], at: 1 },
        a1: { kind: 'agent', id: 'a1', markdown: 'Previous turn message' },
        u2: { kind: 'user', id: 'u2', content: [], at: 2 },
        a2: { kind: 'agent', id: 'a2', markdown: 'Deleting merged worktree with debug logs.' },
        t1: makeToolEntry({ id: 't1' }),
      },
    } as unknown as ThreadState

    expect(lastAgentMessageBefore(state, 't1')).toBe('Deleting merged worktree with debug logs.')
  })

  it('returns null when no agent message occurred after the latest user turn', () => {
    const state = {
      order: ['u1', 'a1', 'u2', 't1'],
      byId: {
        u1: { kind: 'user', id: 'u1', content: [], at: 1 },
        a1: { kind: 'agent', id: 'a1', markdown: 'Old turn message' },
        u2: { kind: 'user', id: 'u2', content: [], at: 2 },
        t1: makeToolEntry({ id: 't1' }),
      },
    } as unknown as ThreadState

    expect(lastAgentMessageBefore(state, 't1')).toBeNull()
  })
})
