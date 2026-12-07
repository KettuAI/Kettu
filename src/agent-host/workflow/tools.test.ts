import { describe, expect, it } from 'vitest'
import type { WorkflowEntry } from '@shared/workflow'
import { ReportAbortError, type ReportInput, type ReportOptions, type ReportResult } from './engine'
import { SuggestionRefused, type SuggestInput } from './suggestions'
import { WorkflowTools } from './tools'

const ENTRY = {
  id: 'feature-development',
  source: 'community',
  name: 'Feature development',
  workflow: { description: 'Build a feature', steps: [] },
  problems: [],
  approval: 'approved',
  hash: 'h',
  origin: null,
  file: '/w/feature-development.yaml',
  addedAt: 1,
  pins: {},
} as unknown as WorkflowEntry

function tools(options: { suggest?: boolean } = {}) {
  const reports: string[] = []
  const inputs: ReportInput[] = []
  const deps = {
    library: {
      suggest: options.suggest ?? true,
      list: async () => [ENTRY],
    },
    suggestions: {
      suggest: async (_sessionId: string, input: SuggestInput) => {
        if (input.workflowId !== ENTRY.id) {
          throw new SuggestionRefused('not_found', `No workflow ${input.workflowId}`)
        }
        return { id: 'wfs-aaaaaaaaaaaa', workflow: { name: ENTRY.name } } as never
      },
      draft: async () => ({ problems: [{ at: 'steps', message: 'must list at least one step' }] }),
      keep: async () => ({ problems: [] }),
    },
    marketplace: {
      publicWorkflows: async () => ({ status: 'signed_out' as const, items: [] }),
    },
    report: async (sessionId: string, input: ReportInput): Promise<ReportResult> => {
      reports.push(sessionId)
      inputs.push(input)
      return { accepted: true, checks: [], next: { kind: 'review' }, facts: null }
    },
    pick: async () => ({ accepted: true, checks: [], next: { kind: 'start' as const, steps: [] } }),
    isStep: (sessionId: string) => sessionId === 'step',
    agentOf: () => 'claude-code' as const,
  }
  return { tools: new WorkflowTools(deps), reports, inputs }
}

const caller = (sessionId: string, subagent = false) => ({
  sessionId,
  project: '/repo',
  ...(subagent ? { subagent } : {}),
})

describe('the workflow tools', () => {
  it("refuse the step's tools to a session that does not work on a step", async () => {
    const { tools: t, reports } = tools()
    const result = await t.call(caller('plain'), 'report_step', { outcome: 'Done' })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'not_allowed' })
    const pick = await t.call(caller('plain'), 'pick_step_agents', {
      picks: [{ step: 'a', agent: 'codex', reason: 'x' }],
    })
    expect(pick.isError).toBe(true)
    expect(reports).toEqual([])
  })

  it('take files and http links a report hands over, and refuse anything else', async () => {
    const { tools: t, inputs } = tools()
    const ok = await t.call(caller('step'), 'report_step', {
      outcome: 'Done',
      deliverables: [
        { title: ' Installer ', detail: 'macOS', path: 'dist/app.dmg' },
        { title: 'Build', url: 'https://appstoreconnect.apple.com/apps/1' },
      ],
    })
    expect(ok.isError).toBeUndefined()
    expect(inputs[0]!.deliverables).toEqual([
      { kind: 'file', title: 'Installer', detail: 'macOS', path: 'dist/app.dmg' },
      {
        kind: 'link',
        title: 'Build',
        detail: null,
        url: 'https://appstoreconnect.apple.com/apps/1',
      },
    ])
    for (const deliverables of [
      [{ title: 'Script', url: 'javascript:alert(1)' }],
      [{ title: 'Both', path: 'a', url: 'https://example.com' }],
      [{ title: 'Neither' }],
      [{ title: 'Extra', path: 'a', run: true }],
      Array.from({ length: 11 }, (_, i) => ({ title: `F${i}`, path: `f${i}` })),
    ]) {
      const refused = await t.call(caller('step'), 'report_step', { outcome: 'Done', deliverables })
      expect(refused.structuredContent).toMatchObject({ code: 'invalid' })
    }
    expect(inputs).toHaveLength(1)
  })

  it('refuse a subagent, and a step session anything but its own two tools', async () => {
    const { tools: t, reports } = tools()
    const sub = await t.call(caller('step', true), 'report_step', {})
    expect(sub.structuredContent).toMatchObject({ code: 'not_allowed' })
    const suggest = await t.call(caller('step'), 'suggest_workflow', {
      workflow_id: 'feature-development',
      task: 'x',
      pace: 'quick',
    })
    expect(suggest.structuredContent).toMatchObject({ code: 'not_allowed' })
    const own = await t.call(caller('step'), 'report_step', { outcome: 'Done' })
    expect(own.isError).toBeUndefined()
    expect(reports).toEqual(['step'])
  })

  it('list a step session only its own tools, and the others only what suggestions allow', () => {
    expect(
      tools()
        .tools.listed('step')
        .map((tool) => tool.name),
    ).toEqual(['report_step', 'pick_step_agents'])
    expect(
      tools()
        .tools.listed('plain')
        .map((tool) => tool.name),
    ).toEqual(['list_workflows', 'suggest_workflow', 'create_workflow'])
    expect(
      tools({ suggest: false })
        .tools.listed('plain')
        .map((tool) => tool.name),
    ).toEqual(['create_workflow'])
  })

  it('suggest only a workflow that can be started, and refuse while suggestions are off', async () => {
    const on = tools().tools
    const result = await on.call(caller('plain'), 'suggest_workflow', {
      workflow_id: 'feature-development',
      task: 'Add export',
      pace: 'thorough',
      pace_reason: 'It must hold',
    })
    expect(result.structuredContent).toMatchObject({
      suggestion: { id: 'wfs-aaaaaaaaaaaa', workflow_id: 'feature-development', pace: 'thorough' },
    })
    const unknown = await on.call(caller('plain'), 'suggest_workflow', {
      workflow_id: 'nope',
      task: 'x',
      pace: 'quick',
    })
    expect(unknown.structuredContent).toMatchObject({ code: 'not_found' })
    const off = await tools({ suggest: false }).tools.call(caller('plain'), 'list_workflows', {})
    expect(off.structuredContent).toMatchObject({ code: 'not_allowed' })
  })

  it('hand a workflow with problems back to its agent with each problem', async () => {
    const result = await tools().tools.call(caller('plain'), 'create_workflow', {
      yaml: 'format: 1',
    })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ saved: false })
    expect((result.content[0] as { text: string }).text).toContain(
      'steps: must list at least one step',
    )
  })

  it('treats null keep on create_workflow as omitted', async () => {
    const result = await tools().tools.call(caller('plain'), 'create_workflow', {
      yaml: 'format: 1',
      keep: null,
    })
    expect(result.structuredContent).toMatchObject({ saved: false })
  })

  it('#4362：透传 signal 与 timeoutMs，并将超时或取消的 ReportAbortError 转为明确工具错误而非挂起', async () => {
    const seenOptions: (ReportOptions | undefined)[] = []
    let mode: 'abort_error' | 'hang' = 'abort_error'
    const t = new WorkflowTools({
      library: { suggest: true, list: async () => [ENTRY] },
      marketplace: { publicWorkflows: async () => ({ status: 'signed_out', items: [] }) },
      suggestions: {
        suggest: async () => ({ id: 'wfs-1', workflow: { name: ENTRY.name } }) as never,
        draft: async () => ({ problems: [] }),
        keep: async () => ({ problems: [] }),
      },
      report: async (_sessionId, _input, options) => {
        seenOptions.push(options)
        if (mode === 'abort_error') {
          throw new ReportAbortError(
            'timeout',
            'verify_document',
            'report_step timed out after 50ms while verifying the document artifact.',
          )
        }
        return await new Promise<ReportResult>(() => {})
      },
      pick: async () => ({ accepted: true, checks: [], next: { kind: 'start', steps: [] } }),
      isStep: (sessionId) => sessionId === 'step',
      agentOf: () => 'claude-code',
    })

    // 1. 底层抛 ReportAbortError 时转为结构化 isError=true 响应并保留 stage/code。
    const ac1 = new AbortController()
    const timedOut = await t.call(
      caller('step'),
      'report_step',
      { outcome: 'Done' },
      { signal: ac1.signal, timeoutMs: 50 },
    )
    expect(timedOut.isError).toBe(true)
    expect(timedOut.structuredContent).toMatchObject({
      code: 'timeout',
      stage: 'verify_document',
    })
    expect(seenOptions[0]).toEqual({ signal: ac1.signal, timeoutMs: 50 })

    // 2. 即使底层 report 忽略超时并永不 resolve，外层兜底也能准时返回超时错误。
    mode = 'hang'
    const guardedTimeout = await t.call(
      caller('step'),
      'report_step',
      { outcome: 'Done' },
      { timeoutMs: 40 },
    )
    expect(guardedTimeout.isError).toBe(true)
    expect(guardedTimeout.structuredContent).toMatchObject({ code: 'timeout' })

    // 3. 外部 AbortSignal 触发取消时立即返回 cancelled 错误。
    const ac2 = new AbortController()
    const cancelCall = t.call(
      caller('step'),
      'report_step',
      { outcome: 'Done' },
      { signal: ac2.signal, timeoutMs: 5_000 },
    )
    ac2.abort()
    const cancelled = await cancelCall
    expect(cancelled.isError).toBe(true)
    expect(cancelled.structuredContent).toMatchObject({ code: 'cancelled' })
  })

  it('按目录内会话集合区分纯普通、纯步骤与混合暴露形态 (#4271)', () => {
    const { tools: t } = tools({ suggest: true })
    expect(t.isStep('step')).toBe(true)
    expect(t.isStep('other')).toBe(false)

    // 纯普通会话集合：只列出普通工作流工具，不含步骤上报工具。
    expect(t.folderExposure(['other'])).toBe('ordinary')
    expect(t.listedForSessions(['other']).map((tool) => tool.name)).toEqual([
      'list_workflows',
      'suggest_workflow',
      'create_workflow',
    ])

    // 纯步骤会话集合：仅列出步骤上报与选人工具。
    expect(t.folderExposure(['step'])).toBe('step')
    expect(t.listedForSessions(['step']).map((tool) => tool.name)).toEqual([
      'report_step',
      'pick_step_agents',
    ])

    // 同目录并存普通会话与步骤会话：列出两者并集，实际调用时再按 caller.sessionId 严格隔离。
    expect(t.folderExposure(['other', 'step'])).toBe('mixed')
    expect(t.listedForSessions(['other', 'step']).map((tool) => tool.name)).toEqual([
      'list_workflows',
      'suggest_workflow',
      'create_workflow',
      'report_step',
      'pick_step_agents',
    ])
  })
})
