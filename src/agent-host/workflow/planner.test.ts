import { describe, expect, it, vi } from 'vitest'
import type { HiddenRuntime } from '../reports'
import { parsePlannedWorkflow, planWorkflowPrompt, writePlannedWorkflow } from './planner'

function fakeRuntime(replies: string[]): { runtime: HiddenRuntime; prompts: string[] } {
  const prompts: string[] = []
  let idx = 0
  const connection = {
    hiddenSessions: true,
    newSession: vi.fn(async () => ({ sessionId: `hidden-${idx}`, config: [] })),
    setConfigOption: vi.fn(async () => []),
    collect: vi.fn(async (_id: string, prompt: string) => {
      prompts.push(prompt)
      return [replies[idx++] ?? '']
    }),
    cancel: vi.fn(async () => {}),
    removeHidden: vi.fn(async () => {}),
  } as unknown as HiddenRuntime['connection']
  return { runtime: { connection }, prompts }
}

const VALID_V2_REPLY = `Planned a 3-step feature delivery flow with user brief, collaborative design, and reviewable implementation.

\`\`\`yaml
format: 2
name: Feature Delivery
short_name: Feature
description: Collect requirements, design together, and implement with final review.
steps:
  - id: brief
    name: Brief
    mode: input
    prompt: Share target scope and references.
    input:
      placeholder: Describe the feature
      allow_attachments: true
      required: true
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
    prompt: Implement and summarize verification.
    next: done
\`\`\`
`

describe('workflow planner (#6221)', () => {
  it('builds a format: 2 planning prompt with preferences, history, and existing YAML', () => {
    const prompt = planWorkflowPrompt({
      prompt: 'Add a human review before release',
      currentYaml: 'format: 2\nname: Ship\ndescription: Ship code\nsteps: []',
      history: [
        { role: 'user', text: 'Create a ship workflow' },
        { role: 'assistant', text: 'Created 2 steps.' },
      ],
      prefs: { addReview: true, allowParallel: true },
      language: 'zh-CN',
    })
    expect(prompt).toContain('format: 2')
    expect(prompt).toContain('language "zh-CN"')
    expect(prompt).toContain('Current workflow YAML to refine')
    expect(prompt).toContain('Earlier planning turns')
    expect(prompt).toContain('Add a human review before release')
  })

  it('extracts summary and parses valid format: 2 workflow YAML', () => {
    const parsed = parsePlannedWorkflow(VALID_V2_REPLY)
    expect(parsed.problems).toEqual([])
    expect(parsed.workflow?.format).toBe(2)
    expect(parsed.workflow?.shortName).toBe('Feature')
    expect(parsed.workflow?.steps).toHaveLength(3)
    expect(parsed.summary).toContain('3-step feature delivery flow')
  })

  it('runs one automatic repair pass when the initial YAML has validation problems', async () => {
    const brokenReply = `Drafted initial flow.

\`\`\`yaml
format: 2
name: Broken Flow
description: Missing next target
steps:
  - id: build
    name: Build
    mode: auto
    prompt: Build it.
    next: missing_step
\`\`\`
`
    const { runtime, prompts } = fakeRuntime([brokenReply, VALID_V2_REPLY])
    const result = await writePlannedWorkflow(runtime, {
      dir: '/tmp',
      model: { small: true, model: null },
      prompt: 'Build a feature delivery workflow',
      log: () => {},
    })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('missing_step')
    expect(result.problems).toEqual([])
    expect(result.workflow?.format).toBe(2)
    expect(result.workflow?.steps.map((s) => s.id)).toEqual(['brief', 'design', 'build'])
  })
})
