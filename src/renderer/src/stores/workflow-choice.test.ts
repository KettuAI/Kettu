import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WORKFLOW_FORMAT,
  type StepPick,
  type WireWorkflowEntry,
  type Workflow,
  type WorkflowStep,
} from '@shared/workflow'
import {
  chooseWorkflowSelection,
  clearAllDraftStepPins,
  clearWorkflowSelection,
  resolveWorkflowSelection,
  setDraftStepPin,
  sortLibraryWorkflows,
  taskStarted,
  useWorkflowChoice,
  type WorkflowSelection,
} from '@renderer/features/session/new-session/workflow-choice'
import { resolveEffectiveStepSpec } from '@renderer/features/session/new-session/workflow-picks'

function makeStep(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id: 'step-1',
    name: 'Implement',
    by: 'agent',
    prompt: 'Implement the feature',
    handIn: 'note',
    youReview: false,
    hint: null,
    reviewOf: [],
    tools: { mcp: [], skills: [] },
    outcomes: [],
    ...overrides,
  }
}

function makeWorkflow(id: string, name: string): Workflow {
  return {
    format: WORKFLOW_FORMAT,
    name,
    description: '',
    locales: {},
    sendBackLimit: 2,
    steps: [makeStep({ id: `${id}-s1`, name: 'Plan' })],
  }
}

function makeEntry(
  id: string,
  name: string,
  overrides: Partial<WireWorkflowEntry> = {},
): WireWorkflowEntry {
  return {
    id,
    name,
    file: `${id}.yaml`,
    source: 'user',
    origin: null,
    addedAt: null,
    hash: `hash-${id}`,
    approval: 'approved',
    problems: [],
    pins: {},
    workflow: makeWorkflow(id, name),
    ...overrides,
  }
}

describe('workflow-choice 状态流与画廊排序', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
    })
    useWorkflowChoice.setState({
      chosen: {},
      modes: {},
      selections: {},
      recentIds: [],
      permissionMode: null,
      stepPins: {},
      aiPrefs: {
        preferMarket: true,
        addReview: true,
        allowParallel: true,
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('未选过或主动点 × 清空时应解析为 null（展示态①场景画廊）', () => {
    const entries = [makeEntry('wf-a', 'Design & Build')]
    expect(resolveWorkflowSelection(undefined, entries)).toBeNull()
    expect(resolveWorkflowSelection(null, entries)).toBeNull()

    chooseWorkflowSelection('/repo/app', { kind: 'library', workflowId: 'wf-a' })
    expect(
      resolveWorkflowSelection(useWorkflowChoice.getState().selections['/repo/app'], entries),
    ).toEqual({ kind: 'library', workflowId: 'wf-a' })

    clearWorkflowSelection('/repo/app')
    expect(useWorkflowChoice.getState().selections['/repo/app']).toBeNull()
    expect(
      resolveWorkflowSelection(useWorkflowChoice.getState().selections['/repo/app'], entries),
    ).toBeNull()
    // 清空后仍停留在 workflow 模式，不强制跳回 chat
    expect(useWorkflowChoice.getState().modes['/repo/app']).toBe('workflow')
  })

  it('已记忆的本地工作流被删除后应回退到画廊，而 AI 与市场模板始终保留', () => {
    const entries = [makeEntry('wf-a', 'Design & Build')]
    expect(
      resolveWorkflowSelection({ kind: 'library', workflowId: 'wf-deleted' }, entries),
    ).toBeNull()
    // 库尚未加载完（entries 为空）时暂留，避免闪烁丢失
    expect(resolveWorkflowSelection({ kind: 'library', workflowId: 'wf-a' }, [])).toEqual({
      kind: 'library',
      workflowId: 'wf-a',
    })
    const aiSel: WorkflowSelection = { kind: 'ai' }
    expect(resolveWorkflowSelection(aiSel, entries)).toEqual(aiSel)
    const marketSel: WorkflowSelection = {
      kind: 'market',
      listingId: 'lst-1',
      name: 'Release Train',
      handle: 'kettu-labs',
      summary: 'Ship release safely',
    }
    expect(resolveWorkflowSelection(marketSel, entries)).toEqual(marketSel)
  })

  it('本地工作流应按「可用优先 + 最近使用靠前」排序', () => {
    const wfA = makeEntry('wf-a', 'Alpha')
    const wfB = makeEntry('wf-b', 'Beta')
    const wfC = makeEntry('wf-c', 'Gamma')
    const wfPending = makeEntry('wf-pending', 'Pending', { approval: 'pending' })

    chooseWorkflowSelection('/repo/app', { kind: 'library', workflowId: 'wf-b' })
    chooseWorkflowSelection('/repo/app', { kind: 'library', workflowId: 'wf-c' })

    const sorted = sortLibraryWorkflows(
      [wfPending, wfA, wfB, wfC],
      useWorkflowChoice.getState().recentIds,
    )
    expect(sorted.map((e) => e.id)).toEqual(['wf-c', 'wf-b', 'wf-a', 'wf-pending'])
  })

  it('单步临时覆写应在切换流程、清空流程或任务启动后自动清理', () => {
    const pin: StepPick = {
      agentId: 'claude-code',
      model: 'claude-opus-4-6',
      effort: 'high',
      host: 'mac-studio',
    }
    setDraftStepPin('review', pin)
    expect(useWorkflowChoice.getState().stepPins.review).toEqual(pin)

    clearAllDraftStepPins()
    expect(useWorkflowChoice.getState().stepPins).toEqual({})

    setDraftStepPin('review', pin)
    taskStarted()
    expect(useWorkflowChoice.getState().stepPins).toEqual({})
  })
})

describe('resolveEffectiveStepSpec 单步执行规格所见即所得解析', () => {
  const sessionPick: StepPick = {
    agentId: 'antigravity',
    model: 'gemini-3-pro',
    effort: 'xhigh',
  }
  const workflowPin: StepPick = {
    agentId: 'codex',
    model: 'gpt-5-codex',
    effort: 'medium',
  }
  const draftPin: StepPick = {
    agentId: 'claude-code',
    model: 'claude-opus-4-6',
    effort: 'high',
    host: 'mac-studio',
  }

  it('人工拍板步骤始终解析为 human 且不附带模型与主机', () => {
    const spec = resolveEffectiveStepSpec(makeStep({ by: 'you', host: 'mac-studio' }), {
      draftPin,
      workflowPin,
      sessionPick,
    })
    expect(spec).toEqual({
      kind: 'human',
      source: 'human',
      agentId: null,
      model: null,
      effort: null,
      hostSpec: null,
      pinned: false,
    })
  })

  it('按 draftPin > workflowPin > defaultPinned > sessionPick > auto 优先级解析', () => {
    const step = makeStep({ host: 'build-linux' })

    // 1. 本次临时单步 Pin 最高优先，并支持覆盖 host
    expect(resolveEffectiveStepSpec(step, { draftPin, workflowPin, sessionPick })).toEqual({
      kind: 'agent',
      source: 'draft',
      agentId: 'claude-code',
      model: 'claude-opus-4-6',
      effort: 'high',
      hostSpec: 'mac-studio',
      pinned: true,
    })

    // 2. 工作流保存的 Pin 次之，未指定 host 时继承步骤自身 host
    expect(resolveEffectiveStepSpec(step, { draftPin: null, workflowPin, sessionPick })).toEqual({
      kind: 'agent',
      source: 'workflow',
      agentId: 'codex',
      model: 'gpt-5-codex',
      effort: 'medium',
      hostSpec: 'build-linux',
      pinned: true,
    })

    // 3. 全局设置 pinned 默认智能体
    expect(
      resolveEffectiveStepSpec(step, {
        draftPin: null,
        workflowPin: null,
        sessionPick,
        defaultStepAgent: {
          mode: 'pinned',
          agentId: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'medium',
        },
      }),
    ).toEqual({
      kind: 'agent',
      source: 'default-pinned',
      agentId: 'claude-code',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      hostSpec: 'build-linux',
      pinned: false,
    })

    // 4. 默认跟随当前任务托盘 + ModelMenu 实时所选模型（所见即所得）
    expect(
      resolveEffectiveStepSpec(step, {
        draftPin: null,
        workflowPin: null,
        sessionPick,
        defaultStepAgent: { mode: 'session' },
      }),
    ).toEqual({
      kind: 'agent',
      source: 'session',
      agentId: 'antigravity',
      model: 'gemini-3-pro',
      effort: 'xhigh',
      hostSpec: 'build-linux',
      pinned: false,
    })

    // 5. 无任何已选智能体时的兜底
    expect(
      resolveEffectiveStepSpec(step, {
        draftPin: null,
        workflowPin: null,
        sessionPick: null,
      }),
    ).toEqual({
      kind: 'auto',
      source: 'auto',
      agentId: null,
      model: null,
      effort: null,
      hostSpec: 'build-linux',
      pinned: false,
    })
  })
})
