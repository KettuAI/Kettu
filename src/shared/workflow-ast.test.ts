import { describe, expect, it } from 'vitest'
import {
  addParallelSplit,
  addWorkflowStep,
  connectWorkflowSteps,
  defaultWorkflowYaml,
  inspectWorkflowYaml,
  moveWorkflowStep,
  patchWorkflowMeta,
  patchWorkflowStep,
  removeWorkflowStep,
  validateStepIdCandidate,
} from './workflow-ast'

const COMPLEX_PARALLEL_YAML = `# Leading workflow comment
format: 1
name: Frontend + backend
description: Split work, build frontend and backend in parallel, test and ship.
when: A feature changes both the UI and backend endpoints.
locales:
  zh-CN:
    name: 前端 + 后端
    description: 先拆分工作和接口，并行开发后集成测试。
    steps:
      split: 拆分
      frontend: 前端
      backend: 后端
      integration-test: 集成测试
      ship: 发布
    outcomes:
      integration-test:
        Passed: 通过
        Frontend problem: 前端问题
        Backend problem: 后端问题
send_back_limit: 4
steps:
  # Split contract first
  - id: split
    name: Split
    hand_in: document
    you_review: true
    role: architect
    tools:
      mcp: [github, linear]
      skills: [api-design]
    hint: Strong model for interface contract.
    prompt: |
      Split the work into frontend and backend tasks.
      Commit shared types before reporting.
    outcomes:
      - name: Done
        to: [frontend, backend]

  - id: frontend
    name: Frontend
    host: mac-studio
    project: kettu-web
    prompt: Build the UI cleanly.
    outcomes:
      - name: Done
        to: integration-test

  - id: backend
    name: Backend
    prompt: Build the API cleanly.
    outcomes:
      - name: Done
        to: integration-test

  - id: integration-test
    name: Integration test
    hand_in: outcome
    review_of: [frontend, backend]
    prompt: Run both sides together and verify the contract.
    outcomes:
      - name: Passed
        to: ship
      - name: Frontend problem
        to: frontend
        limit: 2
      - name: Backend problem
        to: backend

  - id: ship
    name: Ship
    by: you
    prompt: Review all test evidence and decide whether to ship.
    outcomes:
      - name: Ship it
        end: done
      - name: Cancel
        end: dropped
`

describe('workflow-ast lossless editing', () => {
  it('inspects default template cleanly with zero validation problems', () => {
    const res = inspectWorkflowYaml(defaultWorkflowYaml())
    expect(res.syntaxError).toBeNull()
    expect(res.view).not.toBeNull()
    expect(res.view!.problems).toEqual([])
    expect(res.view!.steps.map((s) => s.id)).toEqual(['plan', 'implement', 'review'])
  })

  it('preserves comments, locales, when, tools, role, host/project, parallel arrays and multi-outcomes across edits', () => {
    const initial = inspectWorkflowYaml(COMPLEX_PARALLEL_YAML)
    expect(initial.syntaxError).toBeNull()
    expect(initial.view!.problems).toEqual([])
    expect(initial.view!.localesCount).toBe(1)
    expect(initial.view!.hasComments).toBe(true)

    // Edit top-level metadata and one step's hint & prompt without losing any other field.
    let updated = patchWorkflowMeta(COMPLEX_PARALLEL_YAML, {
      name: 'Fullstack Parallel Flow',
      description: 'Updated description.',
    })
    updated = patchWorkflowStep(updated, 'split', {
      hint: 'Updated strong hint',
      prompt: 'Line one.\nLine two with detail.',
    })
    updated = patchWorkflowStep(updated, 'frontend', {
      tools: { mcp: ['playwright'], skills: ['ui-audit'] },
    })

    // Comments and locales survive untouched.
    expect(updated).toContain('# Leading workflow comment')
    expect(updated).toContain('# Split contract first')
    expect(updated).toContain('zh-CN:')
    expect(updated).toContain('integration-test: 集成测试')
    expect(updated).toContain('when: A feature changes both the UI and backend endpoints.')
    expect(updated).toContain('send_back_limit: 4')

    const after = inspectWorkflowYaml(updated)
    expect(after.syntaxError).toBeNull()
    expect(after.view!.problems).toEqual([])
    expect(after.view!.name).toBe('Fullstack Parallel Flow')
    expect(after.view!.sendBackLimit).toBe(4)

    const split = after.view!.steps.find((s) => s.id === 'split')!
    expect(split.role).toBe('architect')
    expect(split.tools).toEqual({ mcp: ['github', 'linear'], skills: ['api-design'] })
    expect(split.outcomes).toEqual([
      { name: 'Done', to: ['frontend', 'backend'], end: null, limit: null },
    ])
    expect(split.hint).toBe('Updated strong hint')
    expect(split.prompt.trim()).toBe('Line one.\nLine two with detail.')

    const frontend = after.view!.steps.find((s) => s.id === 'frontend')!
    expect(frontend.host).toBe('mac-studio')
    expect(frontend.project).toBe('kettu-web')
    expect(frontend.tools).toEqual({ mcp: ['playwright'], skills: ['ui-audit'] })

    const integration = after.view!.steps.find((s) => s.id === 'integration-test')!
    expect(integration.reviewOf).toEqual(['frontend', 'backend'])
    expect(integration.outcomes).toEqual([
      { name: 'Passed', to: ['ship'], end: null, limit: null },
      { name: 'Frontend problem', to: ['frontend'], end: null, limit: 2 },
      { name: 'Backend problem', to: ['backend'], end: null, limit: null },
    ])

    const ship = after.view!.steps.find((s) => s.id === 'ship')!
    expect(ship.by).toBe('you')
    expect(ship.outcomes).toEqual([
      { name: 'Ship it', to: [], end: 'done', limit: null },
      { name: 'Cancel', to: [], end: 'dropped', limit: null },
    ])
  })

  it('cascades step ID renames across outcomes, review_of and locales', () => {
    const renamed = patchWorkflowStep(COMPLEX_PARALLEL_YAML, 'frontend', { id: 'web-ui' })
    const inspected = inspectWorkflowYaml(renamed)
    expect(inspected.syntaxError).toBeNull()
    expect(inspected.view!.problems).toEqual([])

    const split = inspected.view!.steps.find((s) => s.id === 'split')!
    expect(split.outcomes[0]!.to).toEqual(['web-ui', 'backend'])

    const integration = inspected.view!.steps.find((s) => s.id === 'integration-test')!
    expect(integration.reviewOf).toEqual(['web-ui', 'backend'])
    expect(integration.outcomes[1]!.to).toEqual(['web-ui'])

    expect(renamed).toContain('web-ui: 前端')
    expect(renamed).not.toContain('frontend: 前端')
  })

  it('creates a valid parallel split and converges branches onto the downstream step', () => {
    const base = defaultWorkflowYaml()
    const { yaml, stepId } = addParallelSplit(base, 'plan')
    expect(stepId).toBe('branch-1')

    const inspected = inspectWorkflowYaml(yaml)
    expect(inspected.syntaxError).toBeNull()
    expect(inspected.view!.problems).toEqual([])

    const plan = inspected.view!.steps.find((s) => s.id === 'plan')!
    expect(plan.outcomes[0]!.to).toEqual(['implement', 'branch-1'])

    const branch = inspected.view!.steps.find((s) => s.id === 'branch-1')!
    expect(branch.outcomes[0]!.to).toEqual(['review'])

    // Expanding an existing parallel split adds a third sibling branch cleanly.
    const second = addParallelSplit(yaml, 'plan')
    const inspected2 = inspectWorkflowYaml(second.yaml)
    expect(inspected2.view!.problems).toEqual([])
    expect(inspected2.view!.steps.find((s) => s.id === 'plan')!.outcomes[0]!.to).toEqual([
      'implement',
      'branch-1',
      'branch-2',
    ])
  })

  it('adds and removes steps cleanly while keeping graph connectivity valid', () => {
    const base = defaultWorkflowYaml()
    const added = addWorkflowStep(base, { afterStepId: 'implement', by: 'you' })
    expect(added.stepId).toBe('decision-1')
    const afterAdd = inspectWorkflowYaml(added.yaml)
    expect(afterAdd.view!.problems).toEqual([])
    expect(afterAdd.view!.steps.map((s) => s.id)).toEqual([
      'plan',
      'implement',
      'decision-1',
      'review',
    ])

    const afterRemove = removeWorkflowStep(added.yaml, 'decision-1')
    const inspectedRemove = inspectWorkflowYaml(afterRemove)
    expect(inspectedRemove.view!.problems).toEqual([])
    expect(inspectedRemove.view!.steps.map((s) => s.id)).toEqual(['plan', 'implement', 'review'])
    expect(inspectedRemove.view!.steps[1]!.outcomes[0]!.to).toEqual(['review'])
  })

  it('moves steps without losing step fields and detects graph validation problems in real time', () => {
    const moved = moveWorkflowStep(COMPLEX_PARALLEL_YAML, 'frontend', 1)
    const inspected = inspectWorkflowYaml(moved)
    expect(inspected.syntaxError).toBeNull()
    expect(inspected.view!.problems).toEqual([])
    expect(inspected.view!.steps.map((s) => s.id)).toEqual([
      'split',
      'backend',
      'frontend',
      'integration-test',
      'ship',
    ])

    // Introducing a dangling target or unreachable step is caught immediately.
    const broken = patchWorkflowStep(defaultWorkflowYaml(), 'implement', {
      outcomes: [{ name: 'Done', to: ['non-existent'], end: null, limit: null }],
    })
    const brokenCheck = inspectWorkflowYaml(broken)
    expect(brokenCheck.syntaxError).toBeNull()
    expect(brokenCheck.view!.problems.some((p) => p.message.includes('non-existent'))).toBe(true)
    // DAG workflow snapshot still builds safely without crashing layout consumers.
    expect(brokenCheck.view!.workflow).not.toBeNull()
  })

  it('connects steps losslessly across parallel, back-edge, and end transitions', () => {
    // 1) 前向连线到未直连的后置步骤 -> 在主出口追加形成并行分支 `to: [implement, review]`
    const parallel = connectWorkflowSteps(defaultWorkflowYaml(), 'plan', 'review')
    expect(parallel.changed).toBe(true)
    expect(parallel.kind).toBe('parallel')
    const pView = inspectWorkflowYaml(parallel.yaml).view!
    expect(pView.problems).toEqual([])
    expect(pView.steps.find((s) => s.id === 'plan')!.outcomes[0]!.to).toEqual([
      'implement',
      'review',
    ])

    // 2) 退回连线（连接到前置步骤）-> 保留原主路径，追加退回出口
    const back = connectWorkflowSteps(parallel.yaml, 'implement', 'plan')
    expect(back.changed).toBe(true)
    expect(back.kind).toBe('back')
    const bView = inspectWorkflowYaml(back.yaml).view!
    expect(bView.problems).toEqual([])
    const implOutcomes = bView.steps.find((s) => s.id === 'implement')!.outcomes
    expect(implOutcomes.some((o) => o.to.includes('review'))).toBe(true)
    expect(implOutcomes.some((o) => o.to.includes('plan'))).toBe(true)

    // 3) 重复连线返回 noop，且保留注释与 locales
    const dup = connectWorkflowSteps(back.yaml, 'implement', 'plan')
    expect(dup.changed).toBe(false)
    expect(dup.kind).toBe('noop')

    // 4) 连线到终点 end:dropped，保留复杂工作流的注释与多语言
    const toEnd = connectWorkflowSteps(COMPLEX_PARALLEL_YAML, 'split', 'end:dropped')
    expect(toEnd.changed).toBe(true)
    expect(toEnd.kind).toBe('end')
    expect(toEnd.yaml).toContain('locales:')
    expect(inspectWorkflowYaml(toEnd.yaml).view!.problems).toEqual([])
  })

  it('rejects YAML aliases and malformed syntax safely', () => {
    const withAlias = `format: 1\nname: Test\nanchor: &a foo\nsteps:\n  - id: s1\n    name: *a\n    prompt: hi\n    outcomes:\n      - name: Done\n        end: done\n`
    expect(inspectWorkflowYaml(withAlias).syntaxError).toContain('aliases')
    expect(inspectWorkflowYaml('format: [unclosed').syntaxError).not.toBeNull()
  })

  it('智能重接串行相邻步骤的上下游连线并清理失效 review_of', () => {
    // 默认模板为 plan -> implement -> review（review 带 review_of: [implement] 且退回 implement）
    const movedUp = moveWorkflowStep(defaultWorkflowYaml(), 'implement', -1)
    const inspectedUp = inspectWorkflowYaml(movedUp)
    expect(inspectedUp.syntaxError).toBeNull()
    expect(inspectedUp.view!.problems).toEqual([])
    expect(inspectedUp.view!.steps.map((s) => s.id)).toEqual(['implement', 'plan', 'review'])
    expect(inspectedUp.view!.steps[0]!.outcomes[0]!.to).toEqual(['plan'])
    expect(inspectedUp.view!.steps[1]!.outcomes[0]!.to).toEqual(['review'])

    // 把带 review_of: [implement] 的 review 上移到 implement 之前，应自动重接并剔除失效 review_of
    const movedReview = moveWorkflowStep(defaultWorkflowYaml(), 'review', -1)
    const inspectedReview = inspectWorkflowYaml(movedReview)
    expect(inspectedReview.syntaxError).toBeNull()
    expect(inspectedReview.view!.problems).toEqual([])
    expect(inspectedReview.view!.steps.map((s) => s.id)).toEqual(['plan', 'review', 'implement'])
    const planStep = inspectedReview.view!.steps[0]!
    const reviewStep = inspectedReview.view!.steps[1]!
    const implStep = inspectedReview.view!.steps[2]!
    expect(planStep.outcomes[0]!.to).toEqual(['review'])
    expect(reviewStep.outcomes[0]!.to).toEqual(['implement'])
    expect(reviewStep.reviewOf).toEqual([])
    expect(implStep.outcomes[0]!.end).toBe('done')
  })

  it('实时校验候选步骤 ID 拦截空值、超长、非法格式与重名冲突', () => {
    const steps = [{ id: 'drafts' }, { id: 'build' }, { id: 'review' }]
    expect(validateStepIdCandidate(steps, 'drafts', '')).toBe('empty')
    expect(validateStepIdCandidate(steps, 'drafts', '   ')).toBe('empty')
    expect(validateStepIdCandidate(steps, 'drafts', 'a'.repeat(41))).toBe('length')
    expect(validateStepIdCandidate(steps, 'drafts', 'Pick_Direction!')).toBe('format')
    expect(validateStepIdCandidate(steps, 'drafts', '123-step')).toBe('format')
    expect(validateStepIdCandidate(steps, 'drafts', 'build')).toBe('duplicate')
    expect(validateStepIdCandidate(steps, 'drafts', 'drafts')).toBeNull()
    expect(validateStepIdCandidate(steps, 'drafts', 'visual-check-2')).toBeNull()
  })
})
