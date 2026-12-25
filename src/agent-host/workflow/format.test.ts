import { describe, expect, it, vi } from 'vitest'
import {
  MAX_TASK_STEPS,
  WORKFLOW_DESCRIPTION_CHARS,
  WORKFLOW_PARALLEL_SINCE,
  effectiveTaskParallelLimit,
  hostSupportsWorkflowParallel,
  outcomeName,
  stepModeOf,
  stepName,
  stepOutputOf,
  stepPrefixOf,
  workflowParallelMinKettuVersion,
  workflowShortName,
  workflowText,
} from '@shared/workflow'
import {
  addParallelSplit,
  defaultWorkflowYaml,
  inspectWorkflowYaml,
  patchWorkflowMeta,
  patchWorkflowStep,
  serializeWorkflowToYamlV2,
  upgradeWorkflowYamlToV2,
} from '@shared/workflow-ast'
import {
  prepareWorkflowYamlForHost,
  workflowShareNotice,
  workflowYamlMinKettuVersion,
} from '@shared/workflow-parallel'
import { diffWorkflows } from '@shared/workflow-diff'
import { parseWorkflow, workflowHash, toolProblems } from './format'
import { sameFlow } from './graph'

const STEPS = `
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: review
  - id: review
    name: Review
    prompt: Review it.
    hand_in: outcome
    review_of: [build]
    outcomes:
      - name: Approved
        end: done
      - name: Changes needed
        to: build
`

const workflow = (body: string, head = 'format: 1\nname: Test\n') => head + body

function problemsOf(text: string): string[] {
  const read = parseWorkflow(text)
  return read.problems.map((p) => `${p.at}: ${p.message}`)
}

describe('Workflow files', () => {
  it('reads when to use a workflow, with a per-language override and a fallback', () => {
    const read = parseWorkflow(
      workflow(`when: Use for a feature with a separate review.
locales:
  en-GB:
    name: Feature and review
  zh-CN:
    when: 功能需要单独审查时使用。
${STEPS}`),
    )
    expect(read.problems).toEqual([])
    expect(workflowText(read.workflow!, 'zh-CN')).toMatchObject({
      when: '功能需要单独审查时使用。',
    })
    expect(workflowText(read.workflow!, 'en-GB')).toMatchObject({
      name: 'Feature and review',
      when: 'Use for a feature with a separate review.',
    })
    expect(parseWorkflow(workflow(STEPS)).workflow).not.toHaveProperty('when')
  })

  it('reads the Marketplace category and tags, and refuses ones that do not read', () => {
    const read = parseWorkflow(workflow(`category: dev\ntags: [release, notes, release]\n${STEPS}`))
    expect(read.problems).toEqual([])
    expect(read.workflow).toMatchObject({ category: 'dev', tags: ['release', 'notes'] })
    expect(parseWorkflow(workflow(STEPS)).workflow).not.toHaveProperty('category')
    expect(problemsOf(workflow(`category: Dev Tools\ntags: release\n${STEPS}`))).toEqual([
      'category: must be a category id such as dev',
      'tags: must be a list of at most 12 words of at most 32 characters',
    ])
  })

  it('shows a locale in the listing fallback order: language, region, then English', () => {
    const flow = parseWorkflow(
      workflow(`description: Own.
locales:
  zh:
    name: 测试
  en-GB:
    description: British.
${STEPS}`),
    ).workflow!
    expect(workflowText(flow, 'zh-CN')).toMatchObject({ name: '测试', description: 'Own.' })
    expect(workflowText(flow, 'fr')).toMatchObject({ name: 'Test', description: 'British.' })
  })

  it('refuses non-text, multiline and overlong when fields', () => {
    expect(
      problemsOf(
        workflow(`when: false
locales:
  en-GB:
    when: |-
      First line
      Second line
  fr:
    when: ${'x'.repeat(WORKFLOW_DESCRIPTION_CHARS + 1)}
${STEPS}`),
      ),
    ).toEqual([
      'when: must be text',
      'locales.en-GB.when: must be one line',
      `locales.fr.when: is longer than ${WORKFLOW_DESCRIPTION_CHARS} characters`,
    ])
  })

  it('reads outcome names per language, for display only', () => {
    const read = parseWorkflow(
      workflow(`locales:
  zh-CN:
    steps:
      review: 审查
    outcomes:
      review:
        Approved: 通过
        Changes needed: 需要修改
  en-GB:
    outcomes:
      build:
        Done: Finished
${STEPS}`),
    )
    expect(read.problems).toEqual([])
    const flow = read.workflow!
    expect(outcomeName(flow, 'review', 'Changes needed', 'zh-CN')).toBe('需要修改')
    expect(outcomeName(flow, 'build', 'Done', 'en-GB')).toBe('Finished')
    // Reports and what is stored keep the file's own names.
    expect(flow.steps[1]!.outcomes.map((o) => o.name)).toEqual(['Approved', 'Changes needed'])
  })

  it('falls back to the name in the file where a language has none', () => {
    const flow = parseWorkflow(
      workflow(`locales:
  zh-CN:
    outcomes:
      review:
        Approved: 通过
${STEPS}`),
    ).workflow!
    expect(outcomeName(flow, 'review', 'Changes needed', 'zh-CN')).toBe('Changes needed')
    expect(outcomeName(flow, 'build', 'Done', 'zh-CN')).toBe('Done')
    expect(outcomeName(flow, 'review', 'Approved', 'fr')).toBe('Approved')
    expect(outcomeName(flow, 'review', 'Approved')).toBe('Approved')
    expect(outcomeName(flow, 'review', 'constructor', 'zh-CN')).toBe('constructor')
  })

  it('reads only names a language gives, never what every object has', () => {
    const flow = parseWorkflow(
      workflow(`locales:
  zh-CN:
    name: 测试
    steps:
      build: 构建
    outcomes:
      build:
        Done: 完成
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: constructor
  - id: constructor
    name: Construct
    prompt: Construct it.
    outcomes:
      - name: toString
        end: done
`),
    ).workflow!
    expect(stepName(flow, 'constructor', 'zh-CN')).toBe('Construct')
    expect(stepName(flow, 'build', 'zh-CN')).toBe('构建')
    expect(outcomeName(flow, 'constructor', 'toString', 'zh-CN')).toBe('toString')
    expect(workflowText(flow, 'constructor').name).toBe('Test')
    expect(workflowText(flow, 'toString').description).toBe('')
  })

  it('refuses outcome names for an unknown step or outcome, or not as text', () => {
    expect(
      problemsOf(
        workflow(`locales:
  zh-CN:
    outcomes:
      ship:
        Done: 完成
      review:
        Rejected: 拒绝
        Approved: 3
  fr:
    outcomes: [Approved]
  de:
    outcomes:
      review: Genehmigt
${STEPS}`),
      ),
    ).toEqual([
      'locales.zh-CN.outcomes.review.Approved: must be text',
      'locales.fr.outcomes: must map step ids to their outcomes',
      'locales.de.outcomes.review: must map outcome names to names',
      'locales.zh-CN.outcomes.ship: no step "ship"',
      'locales.zh-CN.outcomes.review.Rejected: "review" has no outcome "Rejected"',
    ])
  })

  it('reads a step’s role, and refuses one on a person’s step or that is no name', () => {
    const withRole = (line: string) =>
      workflow(STEPS.replace('prompt: Build it.', `prompt: Build it.\n    ${line}`))
    const read = parseWorkflow(withRole('role: reviewer'))
    expect(read.problems).toEqual([])
    expect(read.workflow!.steps[0]!.role).toBe('reviewer')
    expect(read.workflow!.steps[1]!.role).toBeUndefined()
    expect(parseWorkflow(withRole('role: kit:reviewer')).workflow!.steps[0]!.role).toBe(
      'kit:reviewer',
    )
    expect(problemsOf(withRole('role: "bad name"'))).toEqual(['steps[0].role: must be a name'])
    expect(problemsOf(withRole('by: you\n    hand_in: outcome\n    role: reviewer'))).toContain(
      "steps[0].role: a person's step has no agent to give a role to",
    )
  })

  it('reads steps, arrows back, reviews and defaults', () => {
    const read = parseWorkflow(workflow(STEPS))
    expect(read.problems).toEqual([])
    const [build, review] = read.workflow!.steps
    expect(build).toMatchObject({ by: 'agent', handIn: 'note', youReview: false, reviewOf: [] })
    expect(review).toMatchObject({ handIn: 'outcome', reviewOf: ['build'] })
    expect(review!.outcomes[1]).toEqual({
      name: 'Changes needed',
      to: ['build'],
      end: null,
      limit: null,
    })
    expect(read.workflow!.sendBackLimit).toBe(3)
  })

  it('reads an arrow to several steps as parallel work', () => {
    const read = parseWorkflow(
      workflow(`
steps:
  - id: split
    name: Split
    prompt: Split.
    outcomes:
      - name: Done
        to: [a, b]
  - id: a
    name: A
    prompt: A.
    outcomes:
      - name: Done
        to: join
  - id: b
    name: B
    prompt: B.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Join
    prompt: Join.
    outcomes:
      - name: Done
        end: done
`),
    )
    expect(read.problems).toEqual([])
    expect(read.workflow!.steps[0]!.outcomes[0]!.to).toEqual(['a', 'b'])
  })

  it('names where each problem is', () => {
    expect(problemsOf(workflow(STEPS.replace('to: review', 'to: nowhere')))).toContain(
      'steps[0].outcomes[0].to: no step "nowhere"',
    )
    expect(problemsOf(workflow(STEPS.replace('id: review', 'id: build')))).toEqual(
      expect.arrayContaining(['steps[1].id: another step is "build"']),
    )
    expect(
      problemsOf(workflow(STEPS.replace('review_of: [build]', 'review_of: [review]'))),
    ).toContain('steps[1].review_of: a step cannot review itself')
    expect(problemsOf(workflow(STEPS, 'format: 3\nname: Test\n'))).toContain(
      'format: must be 1 or 2',
    )
    expect(problemsOf(workflow(STEPS, 'format: 1\nname: Test\nharness: codex\n'))).toContain(
      'harness: unknown field',
    )
  })

  it('refuses a step that is never reached and a loop that never ends', () => {
    const unreachable = workflow(`
steps:
  - id: a
    name: A
    prompt: A.
    outcomes:
      - name: Done
        end: done
  - id: b
    name: B
    prompt: B.
    outcomes:
      - name: Done
        end: done
`)
    expect(problemsOf(unreachable)).toContain('steps[1]: "b" is never reached from the first step')
    const endless = workflow(`
steps:
  - id: a
    name: A
    prompt: A.
    outcomes:
      - name: Done
        to: b
      - name: Stop
        end: dropped
  - id: b
    name: B
    prompt: B.
    outcomes:
      - name: Again
        to: b
`)
    expect(problemsOf(endless)).toContain('steps[1]: no path from "b" ever ends the task')
  })

  it('asks a conclusion step for two outcomes and a person step for no agent fields', () => {
    expect(
      problemsOf(workflow(STEPS.replace('      - name: Changes needed\n        to: build\n', ''))),
    ).toContain('steps[1].outcomes: a step that hands in an outcome needs at least two outcomes')
    const person = workflow(`
steps:
  - id: ok
    name: Approve
    by: you
    prompt: Approve it?
    hint: fast
    outcomes:
      - name: Yes
        end: done
      - name: No
        end: dropped
`)
    expect(problemsOf(person)).toContain("steps[0].hint: a person's step has no agent to pick")
  })

  it('refuses YAML aliases and files that are not mappings', () => {
    const alias = workflow(`
x: &p Build it.
steps:
  - id: a
    name: A
    prompt: *p
    outcomes:
      - name: Done
        end: done
`)
    expect(problemsOf(alias)).toEqual([': YAML aliases are not allowed'])
    expect(problemsOf('- a\n- b\n')).toEqual([': the file must be a mapping'])
  })

  it('lists the tools a host does not have', () => {
    const read = parseWorkflow(
      workflow(
        STEPS.replace(
          '    prompt: Build it.\n',
          '    prompt: Build it.\n    tools:\n      mcp: [figma]\n      skills: [pdf]\n',
        ),
      ),
    )
    expect(read.problems).toEqual([])
    const problems = toolProblems(read.workflow!, { mcp: new Set(['figma']), skills: new Set() })
    expect(problems).toEqual([
      { at: 'steps[0].tools.skills[0]', message: 'no Skill "pdf" is installed in Kettu' },
    ])
  })

  it('hashes the file as it is, so any change needs approval again', () => {
    expect(workflowHash(STEPS)).toMatch(/^[0-9a-f]{64}$/)
    expect(workflowHash(STEPS)).not.toBe(workflowHash(`${STEPS} `))
  })

  it('parses optional host and project on agent steps and skips local tool checks for remote steps', () => {
    const remoteYaml = workflow(`
steps:
  - id: build-ios
    name: Build iOS
    host: mac-studio
    project: /Users/ci/ios
    prompt: Archive the iOS app.
    tools:
      mcp: [xcode-remote]
      skills: [remote-release]
    outcomes:
      - name: Done
        end: done
`)
    const read = parseWorkflow(remoteYaml)
    expect(read.problems).toEqual([])
    expect(read.workflow!.steps[0]).toMatchObject({
      id: 'build-ios',
      host: 'mac-studio',
      project: '/Users/ci/ios',
    })
    // 远端步骤不校验本机工具集
    expect(toolProblems(read.workflow!, { mcp: new Set(), skills: new Set() })).toEqual([])
  })

  it('rejects host/project on person steps and project without a remote host', () => {
    const personHost = workflow(`
steps:
  - id: ok
    name: Approve
    by: you
    host: mac-studio
    prompt: Approve?
    outcomes:
      - name: Yes
        end: done
      - name: No
        end: dropped
`)
    expect(problemsOf(personHost)).toContain(
      "steps[0].host: a person's step cannot run on another host",
    )

    const projectAlone = workflow(`
steps:
  - id: build
    name: Build
    project: /tmp/other
    prompt: Build.
    outcomes:
      - name: Done
        end: done
`)
    expect(problemsOf(projectAlone)).toContain(
      'steps[0].project: project requires host on the same step',
    )

    const projectWithLocal = workflow(`
steps:
  - id: build
    name: Build
    host: local
    project: /tmp/other
    prompt: Build.
    outcomes:
      - name: Done
        end: done
`)
    expect(problemsOf(projectWithLocal)).toContain(
      'steps[0].project: project requires host on the same step',
    )
  })

  it('parses lossless workflow-ast edits with zero problems and zero field loss', () => {
    const rich = `# Keep this header comment
format: 1
name: Parallel Delivery
description: Build frontend and backend in parallel.
when: Changes touch both web and API.
locales:
  zh-CN:
    name: 并行交付
    steps:
      split: 拆分
      frontend: 前端
      backend: 后端
      verify: 验证
send_back_limit: 4
steps:
  - id: split
    name: Split
    hand_in: document
    you_review: true
    role: architect
    tools:
      mcp: [github]
      skills: [api-contract]
    prompt: Split interface.
    outcomes:
      - name: Done
        to: [frontend, backend]
  - id: frontend
    name: Frontend
    host: mac-mini
    project: web
    prompt: Build UI.
    outcomes:
      - name: Done
        to: verify
  - id: backend
    name: Backend
    prompt: Build API.
    outcomes:
      - name: Done
        to: verify
  - id: verify
    name: Verify
    hand_in: outcome
    review_of: [frontend, backend]
    prompt: Verify both.
    outcomes:
      - name: Passed
        end: done
      - name: Frontend issue
        to: frontend
        limit: 2
      - name: Backend issue
        to: backend
`
    let edited = patchWorkflowMeta(rich, { description: 'Updated description.' })
    edited = patchWorkflowStep(edited, 'split', { hint: 'Prefer strong model' })
    const splitRes = addParallelSplit(edited, 'split')

    const parsed = parseWorkflow(splitRes.yaml)
    expect(parsed.problems).toEqual([])
    expect(parsed.workflow).not.toBeNull()
    expect(parsed.workflow!.locales['zh-CN']?.name).toBe('并行交付')
    expect(parsed.workflow!.when).toBe('Changes touch both web and API.')
    expect(parsed.workflow!.sendBackLimit).toBe(4)
    expect(parsed.workflow!.steps[0]!.role).toBe('architect')
    expect(parsed.workflow!.steps[0]!.tools).toEqual({ mcp: ['github'], skills: ['api-contract'] })
    expect(parsed.workflow!.steps[0]!.outcomes[0]!.to).toEqual([
      'frontend',
      'backend',
      splitRes.stepId,
    ])
  })

  it('#4724：解析并校验步骤级可选字段 interactive（默认 false、true 正常解析、非法类型及人工步骤报错）', () => {
    // 1. 省略 interactive 默认为 false
    const omitted = parseWorkflow(workflow(STEPS))
    expect(omitted.problems).toEqual([])
    expect(omitted.workflow!.steps[0]!.interactive).toBe(false)
    expect(omitted.workflow!.steps[1]!.interactive).toBe(false)

    // 2. 显式 interactive: true / false 正常解析
    const withInteractive = (line: string) =>
      workflow(STEPS.replace('prompt: Build it.', `prompt: Build it.\n    ${line}`))
    const enabled = parseWorkflow(withInteractive('interactive: true'))
    expect(enabled.problems).toEqual([])
    expect(enabled.workflow!.steps[0]!.interactive).toBe(true)
    expect(enabled.workflow!.steps[1]!.interactive).toBe(false)

    const disabled = parseWorkflow(withInteractive('interactive: false'))
    expect(disabled.problems).toEqual([])
    expect(disabled.workflow!.steps[0]!.interactive).toBe(false)

    // 3. 非法非布尔类型（字符串、数字、null）报错
    expect(problemsOf(withInteractive('interactive: "yes"'))).toEqual([
      'steps[0].interactive: must be true or false',
    ])
    expect(problemsOf(withInteractive('interactive: 1'))).toEqual([
      'steps[0].interactive: must be true or false',
    ])
    expect(problemsOf(withInteractive('interactive: null'))).toEqual([
      'steps[0].interactive: must be true or false',
    ])

    // 4. 人工步骤（by: you）不允许开启 interactive
    const personInteractive = workflow(`
steps:
  - id: ok
    name: Approve
    by: you
    interactive: true
    prompt: Approve?
    outcomes:
      - name: Yes
        end: done
      - name: No
        end: dropped
`)
    expect(problemsOf(personInteractive)).toContain(
      "steps[0].interactive: a person's step cannot be interactive",
    )

    // 5. workflow-ast 无损解析、校验与写回，以及 diffWorkflows / sameFlow 识别变更
    const astEnabled = inspectWorkflowYaml(withInteractive('interactive: true'))
    expect(astEnabled.syntaxError).toBeNull()
    expect(astEnabled.view!.problems).toEqual([])
    expect(astEnabled.view!.steps[0]!.interactive).toBe(true)
    expect(astEnabled.view!.workflow!.steps[0]!.interactive).toBe(true)

    const astInvalid = inspectWorkflowYaml(withInteractive('interactive: "yes"'))
    expect(astInvalid.view!.problems).toContainEqual({
      at: 'steps[0].interactive',
      message: 'must be true or false',
    })

    const patchedOn = patchWorkflowStep(workflow(STEPS), 'build', { interactive: true })
    expect(parseWorkflow(patchedOn).workflow!.steps[0]!.interactive).toBe(true)
    const patchedOff = patchWorkflowStep(patchedOn, 'build', { interactive: false })
    expect(parseWorkflow(patchedOff).workflow!.steps[0]!.interactive).toBe(false)
    expect(patchedOff).not.toContain('interactive:')

    const diff = diffWorkflows(omitted.workflow!, enabled.workflow!)
    expect(diff.stepsModified).toHaveLength(1)
    expect(diff.stepsModified[0]!.changes).toContain('interactive')
    expect(sameFlow(omitted.workflow!, enabled.workflow!)).toBe(false)
    expect(sameFlow(omitted.workflow!, disabled.workflow!)).toBe(true)
  })

  it('#4410: parses, validates, AST-patches, and diffs optional global max_rounds and max_duration_minutes', () => {
    // 1. Omitted by default (zero breaking change, unlimited).
    const base = parseWorkflow(workflow(STEPS))
    expect(base.problems).toEqual([])
    expect(base.workflow!.maxRounds).toBeUndefined()
    expect(base.workflow!.maxDurationMinutes).toBeUndefined()

    // 2. Valid positive integers parse cleanly.
    const capped = parseWorkflow(workflow(`max_rounds: 12\nmax_duration_minutes: 45\n${STEPS}`))
    expect(capped.problems).toEqual([])
    expect(capped.workflow!.maxRounds).toBe(12)
    expect(capped.workflow!.maxDurationMinutes).toBe(45)

    // 3. Out-of-range or non-integer values are rejected with clear paths.
    expect(problemsOf(workflow(`max_rounds: 0\n${STEPS}`))).toEqual([
      'max_rounds: must be a whole number from 1 to 500',
    ])
    expect(problemsOf(workflow(`max_rounds: 501\n${STEPS}`))).toEqual([
      'max_rounds: must be a whole number from 1 to 500',
    ])
    expect(problemsOf(workflow(`max_duration_minutes: -5\n${STEPS}`))).toEqual([
      'max_duration_minutes: must be a whole number from 1 to 10080',
    ])
    expect(problemsOf(workflow(`max_duration_minutes: "30"\n${STEPS}`))).toEqual([
      'max_duration_minutes: must be a whole number from 1 to 10080',
    ])

    // 4. Lossless YAML AST inspection and patching preserve comments and clear cleanly to unlimited.
    const withComment = `# Keep this comment\n${workflow(STEPS)}`
    const patched = patchWorkflowMeta(withComment, { maxRounds: 10, maxDurationMinutes: 60 })
    expect(patched).toContain('# Keep this comment')
    const inspected = inspectWorkflowYaml(patched)
    expect(inspected.syntaxError).toBeNull()
    expect(inspected.view!.problems).toEqual([])
    expect(inspected.view!.maxRounds).toBe(10)
    expect(inspected.view!.maxDurationMinutes).toBe(60)
    expect(inspected.view!.workflow!.maxRounds).toBe(10)
    expect(inspected.view!.workflow!.maxDurationMinutes).toBe(60)

    const cleared = patchWorkflowMeta(patched, { maxRounds: null, maxDurationMinutes: null })
    expect(cleared).not.toContain('max_rounds')
    expect(cleared).not.toContain('max_duration_minutes')
    expect(inspectWorkflowYaml(cleared).view!.maxRounds).toBeNull()
    expect(inspectWorkflowYaml(cleared).view!.maxDurationMinutes).toBeNull()

    // 5. diffWorkflows surfaces metadata changes on global circuit breaker caps.
    const diff = diffWorkflows(base.workflow!, capped.workflow!)
    expect(diff.metaChanged).toEqual(['max_rounds', 'max_duration_minutes'])
  })

  it('#6221: parses, validates, diffs, AST-patches, and upgrades format: 2 workflows while keeping format: 1 compatible', () => {
    const v2Yaml = `format: 2
name: Feature Delivery
short_name: Feature
description: Collect requirements, collaborate on design, build, and review.
when: Building a user-facing feature end to end.
limits:
  send_back: 2
  max_rounds: 16
  max_minutes: 90
steps:
  - id: brief
    name: Brief
    prefix: "01 Brief"
    mode: input
    prompt: Share your requirements, screenshots, or files.
    input:
      placeholder: Describe what you want to ship
      allow_attachments: true
      required: true
      choices: [Web, Desktop]
    next: design
  - id: design
    name: Design
    mode: collab
    output: document
    prompt: Collaborate on the technical design.
    next: build
  - id: build
    name: Build
    mode: review
    output: note
    prompt: Implement the feature and summarize verification.
    options:
      role: engineer
      model_hint: Prefer a strong coding model.
      tools:
        mcp: [github]
        skills: [review]
    branches:
      - label: Ship
        end: done
      - label: Rework
        to: design
        limit: 1
locales:
  zh-CN:
    name: 功能交付
    short_name: 功能
    prefixes:
      brief: "01 需求"
    steps:
      design: 方案设计
      build: 研发实现
    branches:
      build:
        Ship: 发布
        Rework: 退回重做
`
    const parsed = parseWorkflow(v2Yaml)
    expect(parsed.problems).toEqual([])
    const wf = parsed.workflow!
    expect(wf.format).toBe(2)
    expect(wf.shortName).toBe('Feature')
    expect(wf.sendBackLimit).toBe(2)
    expect(wf.maxRounds).toBe(16)
    expect(wf.maxDurationMinutes).toBe(90)
    expect(workflowShortName(wf, 'en')).toBe('Feature')
    expect(workflowShortName(wf, 'zh-CN')).toBe('功能')

    const [brief, design, build] = wf.steps
    expect(stepModeOf(brief!)).toBe('input')
    expect(brief!.by).toBe('you')
    expect(brief!.input).toEqual({
      placeholder: 'Describe what you want to ship',
      allowAttachments: true,
      required: true,
      choices: ['Web', 'Desktop'],
    })
    expect(brief!.outcomes).toEqual([{ name: 'Done', to: ['design'], end: null, limit: null }])
    expect(stepPrefixOf(wf, 'brief', 'en')).toBe('01 Brief')
    expect(stepPrefixOf(wf, 'brief', 'zh-CN')).toBe('01 需求')

    expect(stepModeOf(design!)).toBe('collab')
    expect(design!.interactive).toBe(true)
    expect(stepOutputOf(design!)).toBe('document')
    expect(design!.handIn).toBe('document')
    expect(stepPrefixOf(wf, 'design', 'en')).toBe('02 Design')
    expect(stepPrefixOf(wf, 'design', 'zh-CN')).toBe('02 方案设计')

    expect(stepModeOf(build!)).toBe('review')
    expect(build!.youReview).toBe(true)
    expect(stepOutputOf(build!)).toBe('note')
    expect(build!.role).toBe('engineer')
    expect(build!.hint).toBe('Prefer a strong coding model.')
    expect(build!.tools).toEqual({ mcp: ['github'], skills: ['review'] })
    expect(build!.outcomes).toEqual([
      { name: 'Ship', to: [], end: 'done', limit: null },
      { name: 'Rework', to: ['design'], end: null, limit: 1 },
    ])
    expect(outcomeName(wf, 'build', 'Ship', 'zh-CN')).toBe('发布')

    // Validation catches format: 2 constraint violations cleanly.
    const invalidV2 = `format: 2
name: Bad V2
steps:
  - id: ask
    name: Ask
    mode: input
    output: document
    prompt: Ask.
    next: done
    branches:
      - label: Go
        end: done
    options:
      role: engineer
`
    const invalidProblems = problemsOf(invalidV2)
    expect(invalidProblems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('steps[0].output'),
        expect.stringContaining('steps[0].options'),
        expect.stringContaining('has both next and branches'),
      ]),
    )

    // defaultWorkflowYaml produces valid format: 2 YAML.
    const def = parseWorkflow(defaultWorkflowYaml())
    expect(def.problems).toEqual([])
    expect(def.workflow!.format).toBe(2)

    // AST inspection & patching on format: 2 preserves comments and updates v2 fields.
    const commentedV2 = `# V2 header\n${v2Yaml}`
    const patchedMeta = patchWorkflowMeta(commentedV2, { shortName: 'Deliver', maxRounds: 20 })
    expect(patchedMeta).toContain('# V2 header')
    const patchedStep = patchWorkflowStep(patchedMeta, 'design', {
      prefix: '02 Tech Spec',
      mode: 'review',
      output: 'note',
    })
    const inspected = inspectWorkflowYaml(patchedStep)
    expect(inspected.syntaxError).toBeNull()
    expect(inspected.view!.problems).toEqual([])
    expect(inspected.view!.workflow!.shortName).toBe('Deliver')
    expect(inspected.view!.workflow!.maxRounds).toBe(20)
    expect(inspected.view!.workflow!.steps[1]!.prefix).toBe('02 Tech Spec')
    expect(stepModeOf(inspected.view!.workflow!.steps[1]!)).toBe('review')
    expect(stepOutputOf(inspected.view!.workflow!.steps[1]!)).toBe('note')

    const diff = diffWorkflows(wf, inspected.view!.workflow!)
    expect(diff.metaChanged).toEqual(expect.arrayContaining(['short_name', 'max_rounds']))
    expect(diff.stepsModified[0]!.changes).toEqual(
      expect.arrayContaining(['prefix', 'mode', 'output']),
    )

    // format: 1 upgrades losslessly to format: 2 with identical flow graph (`sameFlow`).
    const v1 = workflow(STEPS)
    const v1Parsed = parseWorkflow(v1)
    expect(v1Parsed.problems).toEqual([])
    const upgradedYaml = upgradeWorkflowYamlToV2(v1)
    const v2Upgraded = parseWorkflow(upgradedYaml)
    expect(v2Upgraded.problems).toEqual([])
    expect(v2Upgraded.workflow!.format).toBe(2)
    expect(sameFlow(v1Parsed.workflow!, v2Upgraded.workflow!)).toBe(true)
  })

  it('#6854: keeps step targets named done or dropped as list next entries instead of task ends', () => {
    for (const targetId of ['done', 'dropped'] as const) {
      const v1Yaml = `format: 1
name: Preserve ${targetId} step target
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: ${targetId}
  - id: ${targetId}
    name: Finish
    prompt: Finish it.
    outcomes:
      - name: Done
        end: ${targetId}
`
      const parsedV1 = parseWorkflow(v1Yaml)
      expect(parsedV1.problems).toEqual([])

      for (const emitted of [
        upgradeWorkflowYamlToV2(v1Yaml),
        serializeWorkflowToYamlV2(parsedV1.workflow!),
      ]) {
        expect(emitted).toMatch(new RegExp(`next:\\s*\\[\\s*${targetId}\\s*\\]`))
        expect(emitted).toContain(`next: ${targetId}`)
        const reparsed = parseWorkflow(emitted)
        expect(reparsed.problems).toEqual([])
        expect(reparsed.workflow!.steps[0]!.outcomes).toEqual([
          { name: 'Done', to: [targetId], end: null, limit: null },
        ])
        expect(reparsed.workflow!.steps[1]!.outcomes).toEqual([
          { name: 'Done', to: [], end: targetId, limit: null },
        ])
        expect(sameFlow(parsedV1.workflow!, reparsed.workflow!)).toBe(true)

        const inspected = inspectWorkflowYaml(emitted)
        expect(inspected.syntaxError).toBeNull()
        expect(inspected.view!.problems).toEqual([])
        expect(inspected.view!.steps[0]!.outcomes).toEqual([
          { name: 'Done', to: [targetId], end: null, limit: null },
        ])
        expect(inspected.view!.steps[1]!.outcomes).toEqual([
          { name: 'Done', to: [], end: targetId, limit: null },
        ])
      }

      // Editing a v2 step's routing to target a step named `done` or `dropped` preserves list form.
      const baseV2 = `format: 2
name: Edit v2 routing to ${targetId}
steps:
  - id: build
    name: Build
    prompt: Build it.
    next: ${targetId === 'done' ? 'dropped' : 'done'}
  - id: ${targetId}
    name: Finish
    prompt: Finish it.
    next: ${targetId}
`
      const patched = patchWorkflowStep(baseV2, 'build', {
        outcomes: [{ name: 'Done', to: [targetId], end: null, limit: null }],
      })
      expect(patched).toMatch(new RegExp(`next:\\s*\\[\\s*${targetId}\\s*\\]`))
      const reparsedPatched = parseWorkflow(patched)
      expect(reparsedPatched.problems).toEqual([])
      expect(reparsedPatched.workflow!.steps[0]!.outcomes).toEqual([
        { name: 'Done', to: [targetId], end: null, limit: null },
      ])
    }
  })

  it('#7709: parses options.permission caps and options.allowed_paths while rejecting full-access and unsafe paths', () => {
    const validYaml = `format: 2
name: Scoped Audit & Docs
steps:
  - id: audit
    name: Audit
    prompt: Inspect code without changing files.
    next: docs
    options:
      role: security-reviewer
      permission: read-only
  - id: docs
    name: Update docs
    prompt: Update only documentation files.
    next: done
    options:
      role: tech-writer
      permission: accept-edits
      allowed_paths:
        - ./docs/guide.md
        - README.md
        - docs\\sub\\intro.md
`
    const parsed = parseWorkflow(validYaml)
    expect(parsed.problems).toEqual([])
    expect(parsed.workflow).not.toBeNull()
    expect(parsed.workflow!.steps[0]).toMatchObject({
      id: 'audit',
      role: 'security-reviewer',
      permission: 'read-only',
    })
    expect(parsed.workflow!.steps[0]!.allowedPaths).toBeUndefined()
    expect(parsed.workflow!.steps[1]).toMatchObject({
      id: 'docs',
      role: 'tech-writer',
      permission: 'accept-edits',
      allowedPaths: ['docs/guide.md', 'README.md', 'docs/sub/intro.md'],
    })

    // Round-trip through serializeWorkflowToYamlV2 and inspectWorkflowYaml preserves permission & allowed_paths.
    const serialized = serializeWorkflowToYamlV2(parsed.workflow!)
    const reparsed = parseWorkflow(serialized)
    expect(reparsed.problems).toEqual([])
    expect(reparsed.workflow!.steps[0]!.permission).toBe('read-only')
    expect(reparsed.workflow!.steps[1]!.permission).toBe('accept-edits')
    expect(reparsed.workflow!.steps[1]!.allowedPaths).toEqual([
      'docs/guide.md',
      'README.md',
      'docs/sub/intro.md',
    ])
    const inspected = inspectWorkflowYaml(serialized)
    expect(inspected.syntaxError).toBeNull()
    expect(inspected.view!.problems).toEqual([])
    expect(inspected.view!.steps[0]!.permission).toBe('read-only')
    expect(inspected.view!.steps[1]!.permission).toBe('accept-edits')
    expect(inspected.view!.steps[1]!.allowedPaths).toEqual([
      'docs/guide.md',
      'README.md',
      'docs/sub/intro.md',
    ])

    // Reject full-access as a step permission cap (workflow YAML can only narrow, never grant full-access).
    const fullAccessBad = parseWorkflow(`format: 2
name: Bad Full Access
steps:
  - id: run
    name: Run
    prompt: Do work.
    next: done
    options:
      permission: full-access
`)
    expect(fullAccessBad.workflow).toBeNull()
    expect(fullAccessBad.problems.some((p) => p.at === 'steps[0].options.permission')).toBe(true)

    // Reject unsafe allowed_paths (traversal, absolute POSIX/Windows paths, home dir, non-list).
    for (const badPath of ['../secret.env', '/etc/passwd', '~/notes.md', 'C:\\Windows\\win.ini']) {
      const bad = parseWorkflow(`format: 2
name: Bad Paths
steps:
  - id: edit
    name: Edit
    prompt: Edit files.
    next: done
    options:
      allowed_paths:
        - "${badPath.replace(/\\/g, '\\\\')}"
`)
      expect(bad.workflow).toBeNull()
      expect(bad.problems.some((p) => p.at.startsWith('steps[0].options.allowed_paths'))).toBe(true)
    }

    // Reject too many allowed_paths (> 20) and manual input step setting options.permission.
    const manyPaths = Array.from({ length: 21 }, (_, i) => `        - file-${i}.ts`).join('\n')
    const tooMany = parseWorkflow(`format: 2
name: Too Many Paths
steps:
  - id: edit
    name: Edit
    prompt: Edit files.
    next: done
    options:
      allowed_paths:
${manyPaths}
`)
    expect(tooMany.workflow).toBeNull()
    expect(tooMany.problems.some((p) => p.at === 'steps[0].options.allowed_paths')).toBe(true)

    const inputWithOptions = parseWorkflow(`format: 2
name: Input With Permission
steps:
  - id: ask
    name: Ask
    mode: input
    prompt: Ask user.
    next: done
    options:
      permission: read-only
`)
    expect(inputWithOptions.workflow).toBeNull()
    expect(inputWithOptions.problems.length).toBeGreaterThan(0)
  })

  it('parses limits.parallel (1..12), omits default 3 on write, ignores unknown keys inside limits with one log line, and strips parallel for older hosts', () => {
    const withParallel = parseWorkflow(`format: 2
name: Parallel workflow
limits:
  parallel: 5
steps:
  - id: run
    name: Run
    prompt: Work.
    next: done
`)
    expect(withParallel.problems).toEqual([])
    expect(withParallel.workflow!.parallel).toBe(5)
    expect(effectiveTaskParallelLimit(withParallel.workflow!, 12)).toBe(5)
    expect(effectiveTaskParallelLimit(withParallel.workflow!, 2)).toBe(2)
    expect(workflowParallelMinKettuVersion(withParallel.workflow)).toBe(WORKFLOW_PARALLEL_SINCE)
    expect(WORKFLOW_PARALLEL_SINCE).toBe('0.1.109')

    // Invalid parallel values (0, 13, float, non-number) are rejected.
    for (const badVal of ['0', '13', '2.5', '"five"']) {
      const bad = parseWorkflow(`format: 2
name: Bad parallel
limits:
  parallel: ${badVal}
steps:
  - id: run
    name: Run
    prompt: Work.
    next: done
`)
      expect(bad.workflow).toBeNull()
      expect(bad.problems.some((p) => p.at === 'limits.parallel')).toBe(true)
    }

    // Default value (3) is never written into YAML; non-3 values are written and round-trip.
    const baseYaml = defaultWorkflowYaml()
    expect(baseYaml).not.toContain('parallel:')
    expect(workflowYamlMinKettuVersion(baseYaml)).toBeNull()

    const setToFive = patchWorkflowMeta(baseYaml, { parallel: 5 })
    expect(setToFive).toContain('parallel: 5')
    expect(inspectWorkflowYaml(setToFive).view!.parallel).toBe(5)
    expect(workflowYamlMinKettuVersion(setToFive)).toBe('0.1.109')

    const resetToDefault = patchWorkflowMeta(setToFive, { parallel: MAX_TASK_STEPS })
    expect(resetToDefault).not.toContain('parallel:')
    expect(resetToDefault).not.toContain('limits:')
    expect(inspectWorkflowYaml(resetToDefault).view!.parallel).toBeNull()
    expect(workflowYamlMinKettuVersion(resetToDefault)).toBeNull()

    const serializedDefault = serializeWorkflowToYamlV2({
      ...withParallel.workflow!,
      parallel: MAX_TASK_STEPS,
    })
    expect(serializedDefault).not.toContain('parallel:')
    expect(serializedDefault).not.toContain('limits:')

    const serializedFive = serializeWorkflowToYamlV2(withParallel.workflow!)
    expect(serializedFive).toContain('parallel: 5')

    // diffWorkflows surfaces metadata changes on limits.parallel.
    const defaultParsed = parseWorkflow(baseYaml).workflow!
    const fiveParsed = parseWorkflow(setToFive).workflow!
    expect(diffWorkflows(defaultParsed, fiveParsed).metaChanged).toContain('parallel')

    // Unknown keys inside `limits` are ignored with a single log line; outer unknown keys stay rejected.
    const log = vi.fn()
    const withUnknownLimit = parseWorkflow(
      `format: 2
name: Future limit
limits:
  send_back: 4
  future_cap: 99
  another_cap: true
steps:
  - id: run
    name: Run
    prompt: Work.
    next: done
`,
      log,
    )
    expect(withUnknownLimit.problems).toEqual([])
    expect(withUnknownLimit.workflow?.sendBackLimit).toBe(4)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('future_cap, another_cap'))

    const cleanLog = vi.fn()
    parseWorkflow(setToFive, cleanLog)
    expect(cleanLog).not.toHaveBeenCalled()

    const withUnknownOuter = parseWorkflow(`format: 2
name: Bad outer
future_top: 1
steps:
  - id: run
    name: Run
    prompt: Work.
    next: done
`)
    expect(withUnknownOuter.workflow).toBeNull()
    expect(withUnknownOuter.problems.some((p) => p.at === 'future_top')).toBe(true)

    // Saving to an older computer (< 0.1.109) strips `limits.parallel` while keeping other limits and comments.
    expect(hostSupportsWorkflowParallel('0.1.108')).toBe(false)
    expect(hostSupportsWorkflowParallel('0.1.109')).toBe(true)
    expect(hostSupportsWorkflowParallel(null)).toBe(true)
    expect(hostSupportsWorkflowParallel('0.0.0')).toBe(true)

    const withCommentAndSendBack = `# Header comment\n${patchWorkflowMeta(setToFive, { sendBackLimit: 5 })}`
    const forOldHost = prepareWorkflowYamlForHost(withCommentAndSendBack, '0.1.108')
    expect(forOldHost.strippedParallel).toBe(true)
    expect(forOldHost.previousParallel).toBe(5)
    expect(forOldHost.notice).toEqual({ hostVersion: '0.1.108', fallbackParallel: 3 })
    expect(forOldHost.text).not.toContain('parallel:')
    expect(forOldHost.text).toContain('send_back: 5')
    expect(forOldHost.text).toContain('# Header comment')
    expect(parseWorkflow(forOldHost.text).problems).toEqual([])

    const onlyParallelForOldHost = prepareWorkflowYamlForHost(setToFive, '0.1.102')
    expect(onlyParallelForOldHost.strippedParallel).toBe(true)
    expect(onlyParallelForOldHost.notice).toEqual({ hostVersion: '0.1.102', fallbackParallel: 3 })
    expect(onlyParallelForOldHost.text).not.toContain('limits:')
    expect(onlyParallelForOldHost.text).not.toContain('parallel:')

    const forNewHost = prepareWorkflowYamlForHost(setToFive, '0.1.109')
    expect(forNewHost.strippedParallel).toBe(false)
    expect(forNewHost.notice).toBeNull()
    expect(forNewHost.text).toBe(setToFive)

    // Invalid limits.parallel values must NOT be stripped for older hosts so validation reports them.
    for (const invalidVal of ['typo', '0', '13', '1.5', 'true', '[1]']) {
      const invalidYaml = `format: 2
name: Bad parallel
limits:
  parallel: ${invalidVal}
steps:
  - id: run
    name: Run
    prompt: Work.
    next: done
`
      const preparedInvalid = prepareWorkflowYamlForHost(invalidYaml, '0.1.108')
      expect(preparedInvalid.strippedParallel).toBe(false)
      expect(preparedInvalid.invalidParallel).toBe(true)
      expect(preparedInvalid.notice).toBeNull()
      expect(preparedInvalid.text).toBe(invalidYaml)
      expect(
        parseWorkflow(preparedInvalid.text).problems.some((p) => p.at === 'limits.parallel'),
      ).toBe(true)
    }

    // Pre-share version notices trigger when limits.parallel or listing minKettuVersion is present.
    expect(workflowShareNotice(setToFive)).toEqual({ minKettuVersion: '0.1.109' })
    expect(workflowShareNotice(baseYaml)).toBeNull()
    expect(workflowShareNotice(baseYaml, '0.1.109')).toEqual({ minKettuVersion: '0.1.109' })
    expect(workflowShareNotice(fiveParsed)).toEqual({ minKettuVersion: '0.1.109' })
    expect(workflowShareNotice(defaultParsed)).toBeNull()
  })
})
