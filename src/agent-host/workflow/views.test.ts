import { describe, expect, it } from 'vitest'
import type { RoundState, StuckReason } from '@shared/workflow'
import { taskRecordOf, type RoundRecord, type TaskRecord } from './model'
import { canPinStep, heldWorking, LIVE, viewOf } from './views'

/** 构造用于校验 `canPinStep` 状态矩阵的最小任务记录。 */
function makeTask(rounds: Partial<RoundRecord>[]): TaskRecord {
  return {
    id: 't-000000000001',
    projectPath: '/repo',
    title: 'Test task',
    text: 'Fix workflow step',
    workflowId: 'wf-test',
    workflowName: 'Test workflow',
    workflowSource: 'user',
    workflowHash: 'hash',
    workflow: {
      format: 1,
      name: 'Test workflow',
      description: 'Test workflow',
      locales: {},
      sendBackLimit: 3,
      steps: [
        {
          id: 'review',
          name: 'Review',
          prompt: 'Review changes',
          by: 'agent',
          handIn: 'outcome',
          outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
          youReview: false,
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'approve',
          name: 'Approve',
          prompt: 'Approve manually',
          by: 'you',
          handIn: 'outcome',
          outcomes: [{ name: 'Yes', to: [], end: 'done', limit: null }],
          youReview: false,
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
      ],
    },
    pace: 'balanced',
    paceReason: null,
    first: { agentId: 'claude-code', options: {} },
    pins: {},
    status: 'running',
    end: null,
    rounds: rounds.map((partial, index) => ({
      id: `r${index + 1}-000001`,
      stepId: 'review',
      n: index + 1,
      state: 'working',
      by: { agentId: 'claude-code', model: 'opus', effort: null },
      pickedBy: { kind: 'first' },
      reason: null,
      sessionId: `s-${index + 1}`,
      lane: 'main',
      queuedAt: 1_000,
      startedAt: 1_001,
      endedAt: null,
      outcome: null,
      note: null,
      document: null,
      sentBack: null,
      retryNote: null,
      stuck: null,
      asking: false,
      merge: null,
      reminded: false,
      turned: true,
      picks: null,
      reviewShared: false,
      limited: null,
      ...partial,
    })),
    waiting: [],
    lanes: [{ id: 'main', parent: null, worktree: null, base: null, state: 'open', createdAt: 1 }],
    arrows: {},
    extra: {},
    ahead: {},
    notes: [],
    ending: null,
    needing: false,
    from: null,
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1,
    updatedAt: 1,
    endedAt: null,
  }
}

describe('workflow views: canPinStep 与 LIVE 状态矩阵', () => {
  it('保留 stuck 在 LIVE 集合中，避免破坏工作流 join 与生命周期判定', () => {
    expect(LIVE.has('stuck')).toBe(true)
  })

  it('非 agent 步骤或未知步骤不可 pin', () => {
    const task = makeTask([])
    expect(canPinStep(task, 'approve')).toBe(false)
    expect(canPinStep(task, 'missing')).toBe(false)
  })

  it('无轮次与非活跃终态（stopped / done）允许 pin', () => {
    expect(canPinStep(makeTask([]), 'review')).toBe(true)
    expect(canPinStep(makeTask([{ state: 'stopped' }]), 'review')).toBe(true)
    expect(canPinStep(makeTask([{ state: 'done' }]), 'review')).toBe(true)
  })

  it('普通活跃运行态（queued / starting / working 无 limit / picking / reviewing）保持 conflict 保护', () => {
    const protectedStates: RoundState[] = ['queued', 'starting', 'working', 'picking', 'reviewing']
    for (const state of protectedStates) {
      expect(canPinStep(makeTask([{ state, limited: null }]), 'review')).toBe(false)
    }
    // picking 即使携带 limited 也不允许直接接管（步骤已交件，仅在挑选下游执行者）。
    expect(
      canPinStep(
        makeTask([
          {
            state: 'picking',
            limited: { kind: 'limit', agentId: 'claude-code', resetsAt: 5_000 },
          },
        ]),
        'review',
      ),
    ).toBe(false)
  })

  it('限额挂起（working + limited）与所有 stuck 原因均允许重新指派执行者', () => {
    const heldTask = makeTask([
      {
        state: 'working',
        limited: { kind: 'limit', agentId: 'claude-code', resetsAt: 5_000 },
      },
    ])
    expect(heldWorking(heldTask.rounds[0]!)).toBe(true)
    expect(canPinStep(heldTask, 'review')).toBe(true)

    const stuckReasons: StuckReason[] = [
      'no_report',
      'no_pick',
      'picks_refused',
      'session_gone',
      'start_failed',
      'merge_failed',
      'send_back_limit',
    ]
    for (const reason of stuckReasons) {
      const task = makeTask([{ state: 'stuck', stuck: { reason, detail: null }, limited: null }])
      expect(heldWorking(task.rounds[0]!)).toBe(false)
      expect(canPinStep(task, 'review')).toBe(true)
    }
  })

  it('多轮历史组合下：仅存在历史终态与 stuck 时允许 pin，只要存在普通活跃轮次即拒绝', () => {
    expect(
      canPinStep(
        makeTask([
          { state: 'stopped' },
          { state: 'stuck', stuck: { reason: 'no_report', detail: null } },
        ]),
        'review',
      ),
    ).toBe(true)

    expect(
      canPinStep(
        makeTask([
          { state: 'stopped' },
          { state: 'stuck', stuck: { reason: 'no_report', detail: null } },
          { state: 'working', limited: null },
        ]),
        'review',
      ),
    ).toBe(false)
  })

  it('在 taskRecordOf 与 viewOf 中正确校验并透传 ignorePlanLimits 持久化标记', () => {
    const base = makeTask([])
    expect(viewOf(base).ignorePlanLimits).toBeUndefined()
    expect(taskRecordOf(base)?.ignorePlanLimits).toBeUndefined()

    const ignored: TaskRecord = { ...base, ignorePlanLimits: true }
    expect(taskRecordOf(ignored)?.ignorePlanLimits).toBe(true)
    expect(viewOf(ignored).ignorePlanLimits).toBe(true)

    // 非布尔脏值在读取持久化记录时被安全拦截。
    expect(taskRecordOf({ ...base, ignorePlanLimits: 'yes' })).toBeNull()
  })
})
