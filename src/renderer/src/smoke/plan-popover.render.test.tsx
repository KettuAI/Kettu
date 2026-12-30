import { Activity } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId, PlanEntry, PlanItem, SessionStatus, ThreadState } from '@shared/thread'
import { PlanChip } from '@renderer/features/session/plan-chip'
import { VisitContext } from '@renderer/features/split/pane-context'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

const SESSION_ID = 'plan-smoke-session'
const PROJECT_PATH = '/Users/me/code/app'
const NOW = 1_770_000_000_000

let guard: ReturnType<typeof mountGuard>

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code' as AgentId,
    projectPath: PROJECT_PATH,
    scratch: false,
    title: `Session ${id}`,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: NOW - 600_000,
    updatedAt: NOW - 60_000,
    parentId: null,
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
    ...overrides,
  }
}

function seedPlanSession({
  status,
  items,
  children = [],
  lastTurnEndedAt,
}: {
  status: SessionStatus
  items: PlanItem[]
  children?: SessionSummary[]
  lastTurnEndedAt?: number
}) {
  const plan: PlanEntry = {
    kind: 'plan',
    id: 'plan-1',
    items,
    updatedAt: NOW - 30_000,
  }
  const parent = makeSummary(SESSION_ID, {
    status,
    attention: status === 'awaiting_permission' ? 'permission' : 'none',
    permissionCount: status === 'awaiting_permission' ? 1 : 0,
    lastTurn:
      lastTurnEndedAt === undefined
        ? null
        : { reason: 'cancelled', endedAt: lastTurnEndedAt, workedMs: 180_000 },
  })
  useSessionsStore.setState((s) => {
    const byId: Record<string, SessionSummary> = { ...s.byId, [SESSION_ID]: parent }
    for (const child of children) byId[child.id] = child
    return { byId }
  })

  const state: ThreadState = {
    session: {
      id: SESSION_ID,
      agentId: 'claude-code' as AgentId,
      projectPath: PROJECT_PATH,
      acpSessionId: `acp-${SESSION_ID}`,
      status,
      title: 'Fix checkout total',
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt:
        status === 'running' || status === 'awaiting_permission' ? NOW - 120_000 : null,
      turnStartUsed: null,
      createdAt: NOW - 600_000,
      updatedAt: NOW - 30_000,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    order: ['user-1', 'plan-1'],
    byId: {
      'user-1': {
        kind: 'user',
        id: 'user-1',
        content: [{ type: 'text', text: 'Fix checkout rounding' }],
        at: NOW - 600_000,
      },
      'plan-1': plan,
    },
  }

  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [SESSION_ID]: {
        state,
        seq: 1,
        status: 'ready',
        error: null,
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        plan: null,
        writingStalled: false,
      },
    },
  }))
}

async function openPlanPopover(status: SessionStatus) {
  const view = render(<PlanChip sessionId={SESSION_ID} status={status} />, guard.rootOptions)
  await settle()
  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="plan-chip-trigger"]')
  expect(trigger).not.toBeNull()
  act(() => {
    fireEvent.click(trigger!)
  })
  await settle()
  const body = document.querySelector<HTMLElement>('[data-testid="plan-popover-body"]')
  expect(body).not.toBeNull()
  return { view, trigger: trigger!, body: body! }
}

const segmentStates = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLElement>('.ks-plan-bar > i'), (el) => el.dataset.k)

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

describe('Plan popover render smoke', () => {
  it('opens a running plan with linked sub-sessions across step states', async () => {
    const kids = [
      makeSummary('sub-done-old', {
        parentId: SESSION_ID,
        origin: 'subagent',
        agentId: 'codex' as AgentId,
        title: 'Scan rounding callers',
        status: 'ready',
        createdAt: NOW - 300_000,
        updatedAt: NOW - 200_000,
      }),
      makeSummary('sub-wait', {
        parentId: SESSION_ID,
        origin: 'subagent',
        title: 'Patch refund API',
        status: 'awaiting_permission',
        attention: 'permission',
        permissionCount: 1,
      }),
      makeSummary('sub-fail', {
        parentId: SESSION_ID,
        origin: 'subagent',
        agentId: 'codex' as AgentId,
        title: 'Recalculate last month',
        status: 'failed',
        attention: 'error',
      }),
      makeSummary('sub-run', {
        parentId: SESSION_ID,
        origin: 'subagent',
        title: 'Check invoice totals',
        status: 'running',
      }),
      makeSummary('sub-bg', {
        parentId: SESSION_ID,
        origin: 'subagent',
        title: 'Watch integration logs',
        status: 'ready',
        stillRunning: { subagents: 0, commands: 1, reportsBack: false },
      }),
      makeSummary('sub-done', {
        parentId: SESSION_ID,
        origin: 'subagent',
        title: 'Verify tax rules',
        status: 'ready',
        createdAt: NOW - 240_000,
        updatedAt: NOW - 120_000,
      }),
    ]
    seedPlanSession({
      status: 'running',
      children: kids,
      items: [
        { content: 'Reproduce the extra cent', priority: 'high', status: 'completed' },
        {
          content: 'Find where it rounds',
          priority: 'high',
          status: 'completed',
          sessionIds: ['sub-done-old'],
        },
        {
          content: 'Check invoices and refunds',
          priority: 'medium',
          status: 'in_progress',
          sessionIds: ['sub-wait', 'sub-fail', 'sub-run', 'sub-bg', 'sub-done'],
        },
        { content: 'Run the full test suite', priority: 'low', status: 'pending' },
      ],
    })

    const { trigger, body } = await openPlanPopover('running')
    expect(trigger.dataset.tone).toBe('running')
    expect(body.dataset.tone).toBe('running')
    expect(segmentStates(body)).toEqual(['done', 'done', 'running', 'pending'])
    // Active step with 5 sub-sessions shows 3 urgent ones plus the expand button.
    const moreBtn = body.querySelector<HTMLButtonElement>('.ks-plan-kid--more')
    expect(moreBtn).not.toBeNull()
    expect(moreBtn!.getAttribute('aria-expanded')).toBe('false')
    act(() => void fireEvent.click(moreBtn!))
    await settle()
    expect(moreBtn!.getAttribute('aria-expanded')).toBe('true')
  })

  it('opens a waiting plan with waiting state on chip, ring, meter and row', async () => {
    seedPlanSession({
      status: 'awaiting_permission',
      items: [
        { content: 'Reproduce the extra cent', priority: 'high', status: 'completed' },
        { content: 'Check invoices and refunds', priority: 'medium', status: 'in_progress' },
        { content: 'Run the full test suite', priority: 'low', status: 'pending' },
      ],
    })

    const { trigger, body } = await openPlanPopover('awaiting_permission')
    expect(trigger.dataset.tone).toBe('waiting')
    expect(trigger.getAttribute('aria-label')).toContain('needs your answer')
    expect(body.dataset.tone).toBe('waiting')
    expect(segmentStates(body)).toEqual(['done', 'waiting', 'pending'])
    expect(body.querySelector('[role="list"]')).not.toBeNull()
    expect(body.querySelectorAll('[role="listitem"]').length).toBe(3)
    expect(body.querySelector('[role="listitem"][aria-current="step"]')?.textContent).toContain(
      'Needs your answer',
    )
    expect(body.querySelector('[data-testid="plan-panel-fact"]')?.className).toContain(
      'ks-plan-ask',
    )
  })

  it('opens a stopped plan marking in-progress steps as ended', async () => {
    seedPlanSession({
      status: 'ready',
      lastTurnEndedAt: NOW - 12 * 60_000,
      items: [
        { content: 'Reproduce the extra cent', priority: 'high', status: 'completed' },
        { content: 'Check invoices and refunds', priority: 'medium', status: 'in_progress' },
        { content: 'Run the full test suite', priority: 'low', status: 'pending' },
      ],
    })

    const { trigger, body } = await openPlanPopover('ready')
    expect(trigger.dataset.tone).toBe('ended')
    expect(body.dataset.tone).toBe('ended')
    expect(segmentStates(body)).toEqual(['done', 'ended', 'pending'])
    expect(body.querySelector('[data-testid="plan-panel-fact"]')).not.toBeNull()
  })

  it('opens a completed plan while its turn finishes', async () => {
    seedPlanSession({
      status: 'running',
      items: [
        { content: 'Reproduce the extra cent', priority: 'high', status: 'completed' },
        { content: 'Find where it rounds', priority: 'high', status: 'completed' },
        { content: 'Run the full test suite', priority: 'low', status: 'completed' },
      ],
    })

    const { trigger, body } = await openPlanPopover('running')
    expect(trigger.dataset.tone).toBe('done')
    expect(trigger.querySelector<HTMLElement>('.ks-plan-ring')?.dataset.tone).toBe('done')
    expect(body.dataset.tone).toBe('done')
    expect(segmentStates(body)).toEqual(['done', 'done', 'done'])
  })

  it('opens a long plan (>8 steps) with foldable leading completed steps', async () => {
    applyLanguage('zh-CN')
    seedPlanSession({
      status: 'running',
      items: Array.from({ length: 12 }, (_, i): PlanItem => ({
        content: `Step ${i + 1}`,
        priority: 'medium',
        status: i < 6 ? 'completed' : i === 6 ? 'in_progress' : 'pending',
      })),
    })

    const { body } = await openPlanPopover('running')
    expect(segmentStates(body)).toEqual([
      'done',
      'done',
      'done',
      'done',
      'done',
      'done',
      'running',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ])
    const foldBtn = body.querySelector<HTMLButtonElement>('[data-testid="plan-fold-early"]')
    expect(foldBtn).not.toBeNull()
    expect(foldBtn!.getAttribute('aria-expanded')).toBe('false')
    act(() => void fireEvent.click(foldBtn!))
    await settle()
    expect(foldBtn!.getAttribute('aria-expanded')).toBe('true')
  })

  it('keeps an ended main turn active while an in-progress step sub-session runs or waits', async () => {
    applyLanguage('zh-CN')
    const subRunning = makeSummary('sub-active', {
      parentId: SESSION_ID,
      origin: 'subagent',
      agentId: 'codex' as AgentId,
      title: '看发票怎么算总价',
      status: 'running',
    })
    const finishedFailed = makeSummary('sub-done-err', {
      parentId: SESSION_ID,
      origin: 'subagent',
      title: '复现旧订单',
      status: 'failed',
      attention: 'error',
    })
    seedPlanSession({
      status: 'ready',
      lastTurnEndedAt: NOW - 11 * 60_000,
      children: [finishedFailed, subRunning],
      items: [
        {
          content: '复现差一分钱的订单',
          priority: 'high',
          status: 'completed',
          sessionIds: ['sub-done-err'],
        },
        {
          content: '检查发票和退款',
          priority: 'medium',
          status: 'in_progress',
          sessionIds: ['sub-active'],
        },
        { content: '跑一遍全部测试', priority: 'low', status: 'pending' },
      ],
    })

    const { trigger, body } = await openPlanPopover('ready')
    expect(trigger.dataset.tone).toBe('running')
    expect(body.dataset.tone).toBe('running')
    expect(segmentStates(body)).toEqual(['done', 'running', 'pending'])
    const factBefore = body.querySelector('[data-testid="plan-panel-fact"]')
    expect(factBefore?.textContent ?? '').not.toContain('停下')
    expect(factBefore?.textContent ?? '').not.toContain('出错')

    act(() => {
      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          'sub-active': {
            ...subRunning,
            status: 'awaiting_permission',
            attention: 'permission',
            permissionCount: 1,
          },
        },
      }))
    })
    await settle()

    expect(trigger.dataset.tone).toBe('running')
    expect(body.dataset.tone).toBe('running')
    expect(segmentStates(body)).toEqual(['done', 'running', 'pending'])
    const factAfter = body.querySelector('[data-testid="plan-panel-fact"]')
    expect(factAfter?.textContent).toBe('1 个等你确认')
    expect(factAfter?.className).toContain('ks-plan-ask')
  })

  it('drops stale step text and completed chips cleanly across kept-session Activity hide/reveal cycles', async () => {
    applyLanguage('zh-CN')
    seedPlanSession({
      status: 'running',
      items: [
        { content: '核对反馈与版本', priority: 'high', status: 'completed' },
        { content: '采集运行基线', priority: 'high', status: 'completed' },
        { content: '追踪性能瓶颈', priority: 'high', status: 'in_progress' },
        { content: '编制优化与验收方案', priority: 'medium', status: 'pending' },
      ],
    })

    const view = render(
      <Activity mode="visible">
        <VisitContext value={0}>
          <PlanChip sessionId={SESSION_ID} status="running" />
        </VisitContext>
      </Activity>,
      guard.rootOptions,
    )
    await settle()

    const stepTexts = () =>
      [...document.querySelectorAll('.ks-plan-chip__text > span')].map((el) => el.textContent)
    expect(stepTexts()).toEqual(['追踪性能瓶颈'])

    // Hide in a kept-session Activity slot while step 3 finishes and step 4 begins.
    view.rerender(
      <Activity mode="hidden">
        <VisitContext value={null}>
          <PlanChip sessionId={SESSION_ID} status="running" />
        </VisitContext>
      </Activity>,
    )
    await settle()

    act(() => {
      seedPlanSession({
        status: 'running',
        items: [
          { content: '核对反馈与版本', priority: 'high', status: 'completed' },
          { content: '采集运行基线', priority: 'high', status: 'completed' },
          { content: '追踪性能瓶颈', priority: 'high', status: 'completed' },
          { content: '编制优化与验收方案', priority: 'medium', status: 'in_progress' },
        ],
      })
    })
    await settle()

    // Reveal on the next visit: only the current step text renders, never a zombie previous step.
    view.rerender(
      <Activity mode="visible">
        <VisitContext value={1}>
          <PlanChip sessionId={SESSION_ID} status="running" />
        </VisitContext>
      </Activity>,
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260))
    })
    expect(stepTexts()).toEqual(['编制优化与验收方案'])

    // A live step change while visible still settles cleanly to the new step alone.
    act(() => {
      seedPlanSession({
        status: 'running',
        items: [
          { content: '核对反馈与版本', priority: 'high', status: 'completed' },
          { content: '采集运行基线', priority: 'high', status: 'completed' },
          { content: '追踪性能瓶颈', priority: 'high', status: 'completed' },
          { content: '编制优化与验收方案', priority: 'medium', status: 'completed' },
          { content: '收尾与回归检查', priority: 'low', status: 'in_progress' },
        ],
      })
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260))
    })
    expect(stepTexts()).toEqual(['收尾与回归检查'])

    // Hide again while the plan finishes and the turn ends; on reveal, the chip is gone.
    view.rerender(
      <Activity mode="hidden">
        <VisitContext value={null}>
          <PlanChip sessionId={SESSION_ID} status="running" />
        </VisitContext>
      </Activity>,
    )
    await settle()

    act(() => {
      seedPlanSession({
        status: 'ready',
        items: [
          { content: '核对反馈与版本', priority: 'high', status: 'completed' },
          { content: '采集运行基线', priority: 'high', status: 'completed' },
          { content: '追踪性能瓶颈', priority: 'high', status: 'completed' },
          { content: '编制优化与验收方案', priority: 'medium', status: 'completed' },
          { content: '收尾与回归检查', priority: 'low', status: 'completed' },
        ],
      })
    })
    await settle()

    view.rerender(
      <Activity mode="visible">
        <VisitContext value={2}>
          <PlanChip sessionId={SESSION_ID} status="ready" />
        </VisitContext>
      </Activity>,
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260))
    })
    expect(document.querySelector('[data-testid="plan-chip-trigger"]')).toBeNull()
  })
})
