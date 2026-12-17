import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CollectOptions } from '../connection'
import { LocalizedError } from '../localized-error'
import type { HiddenRuntime } from '../reports'
import {
  parsePlannedWorkflow,
  PLAN_IDLE_TIMEOUT_MS,
  PLAN_TOTAL_TIMEOUT_MS,
  planWorkflowPrompt,
  writePlannedWorkflow,
} from './planner'

afterEach(() => {
  vi.useRealTimers()
})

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

  it('allows long streaming refinement past the idle window while activity continues (#6605)', async () => {
    vi.useFakeTimers()
    let finish!: (messages: string[]) => void
    let pulse: (() => void) | undefined
    const connection = {
      hiddenSessions: true,
      newSession: vi.fn(async () => ({ sessionId: 'hidden-refine', config: [] })),
      setConfigOption: vi.fn(async () => []),
      collect: vi.fn(
        (_id: string, _prompt: string, options?: CollectOptions) =>
          new Promise<string[]>((resolve) => {
            pulse = options?.onActivity
            finish = resolve
          }),
      ),
      cancel: vi.fn(async () => {}),
      removeHidden: vi.fn(async () => {}),
    } as unknown as HiddenRuntime['connection']

    const pending = writePlannedWorkflow(
      { connection },
      {
        dir: '/tmp',
        model: { small: true, model: null },
        prompt: 'Split tests into two parallel steps',
        currentYaml: 'format: 2\nname: Old\ndescription: Old\nsteps: []',
        log: () => {},
        timeoutMs: 10_000,
        maxTimeoutMs: 40_000,
      },
    )

    // Keep pulsing every 6 s for 24 s (> 10 s idle window, < 40 s total cap).
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(6_000)
      pulse?.()
    }
    finish([VALID_V2_REPLY])

    const result = await pending
    expect(result.problems).toEqual([])
    expect(result.workflow?.steps).toHaveLength(3)
  })

  it('shares the total deadline across initial generation and validation repair (#6605)', async () => {
    vi.useFakeTimers()
    const brokenReply = `Drafted initial flow.\n\n\`\`\`yaml\nformat: 2\nname: Broken\ndescription: Broken\nsteps:\n  - id: build\n    name: Build\n    mode: auto\n    prompt: Build.\n    next: missing\n\`\`\``
    let call = 0
    let repairPulse: (() => void) | undefined
    const cancel = vi.fn(async () => {})
    const connection = {
      hiddenSessions: true,
      newSession: vi.fn(async () => ({ sessionId: `hidden-${call}`, config: [] })),
      setConfigOption: vi.fn(async () => []),
      collect: vi.fn((_id: string, _prompt: string, options?: CollectOptions) => {
        call++
        if (call === 1) {
          return new Promise<string[]>((resolve) => {
            setTimeout(() => {
              options?.onActivity?.()
              setTimeout(() => resolve([brokenReply]), 10_000)
            }, 5_000)
          })
        }
        return new Promise<string[]>(() => {
          repairPulse = options?.onActivity
        })
      }),
      cancel,
      removeHidden: vi.fn(async () => {}),
    } as unknown as HiddenRuntime['connection']

    const pending = writePlannedWorkflow(
      { connection },
      {
        dir: '/tmp',
        model: { small: true, model: null },
        prompt: 'Build workflow',
        log: () => {},
        timeoutMs: 12_000,
        maxTimeoutMs: 25_000,
      },
    )
    const caught = pending.catch((error: unknown) => error)

    // First pass finishes at t = 15 s, leaving 10 s for the repair pass.
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.advanceTimersByTimeAsync(4_000)
    repairPulse?.()
    await vi.advanceTimersByTimeAsync(6_000)

    const error = await caught
    expect(error).toBeInstanceOf(LocalizedError)
    expect((error as LocalizedError).key).toBe('light.timedOut')
    // Reports the overall 25 s total budget rather than the partial repair remainder.
    expect((error as LocalizedError).log).toContain('25 s')
    expect(PLAN_TOTAL_TIMEOUT_MS).toBeGreaterThan(PLAN_IDLE_TIMEOUT_MS)
  })
})
