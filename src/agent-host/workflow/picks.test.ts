// Tests workflow step harness eligibility across all harnesses, including Antigravity,
// OpenCode, Cline, and harnesses without Kettu HTTP MCP (which use structured-report fallback).

import { describe, expect, it } from 'vitest'
import { HARNESS_IDS, type AgentId, type HarnessId } from '@shared/thread'
import type { WorkflowStep } from '@shared/workflow'
import type { TaskRecord } from './model'
import {
  blockedFor,
  checkPick,
  factsFor,
  resolveStepPick,
  STEP_HARNESSES,
  type WorkflowAgent,
} from './picks'

const STEP: WorkflowStep = {
  id: 'build',
  name: 'Build',
  by: 'agent',
  handIn: 'note',
  prompt: 'Build the change',
  hint: null,
  tools: { mcp: [], skills: [] },
  youReview: false,
  reviewOf: [],
  outcomes: [{ name: 'done', end: 'done', to: [], limit: null }],
}

const TASK = {
  id: 'task-1',
  workflowId: 'wf-1',
  text: 'Ship feature',
  pace: 'balanced',
  paceReason: null,
  workflow: { steps: [STEP] },
  rounds: [],
} as unknown as TaskRecord

function makeAgent(
  id: AgentId,
  harness: HarnessId,
  overrides: Partial<WorkflowAgent> = {},
): WorkflowAgent {
  return {
    id,
    name: id,
    harness,
    disabled: false,
    missing: false,
    account: null,
    apiKey: false,
    kettu: true,
    models: [{ value: 'default', name: 'Default', note: null, efforts: null }],
    efforts: null,
    limits: () => [],
    skills: new Set(),
    mcp: new Set(),
    ...overrides,
  }
}

describe('STEP_HARNESSES and workflow pick checks', () => {
  it('allows every harness including Antigravity, OpenCode, Cline, and non-MCP agents while blocking disabled or missing ones', () => {
    expect([...STEP_HARNESSES].sort()).toEqual([...HARNESS_IDS].sort())

    const agents = [
      makeAgent('claude-code', 'claude-code'),
      makeAgent('codex', 'codex'),
      makeAgent('pi', 'pi'),
      makeAgent('pi~old', 'pi', { kettu: false }),
      makeAgent('antigravity', 'antigravity'),
      makeAgent('opencode', 'opencode'),
      makeAgent('cline', 'cline'),
      makeAgent('gemini', 'gemini', { kettu: false }),
      makeAgent('codex~off', 'codex', { disabled: true }),
      makeAgent('antigravity~gone', 'antigravity', { missing: true }),
    ]

    for (const allowed of [
      agents[2]!,
      agents[3]!,
      agents[4]!,
      agents[5]!,
      agents[6]!,
      agents[7]!,
    ]) {
      expect(
        blockedFor(allowed, { agentId: allowed.id, model: 'default', effort: null }, STEP, 0),
      ).toBeNull()
      const pick = checkPick(
        { step: 'build', agent: allowed.id, model: 'default', effort: null, reason: 'good fit' },
        STEP,
        TASK,
        agents,
        () => true,
        0,
      )
      expect(pick.lines.every((l) => l.ok)).toBe(true)
    }

    expect(
      blockedFor(agents[8], { agentId: 'codex~off', model: 'default', effort: null }, STEP, 0),
    ).toEqual({ kind: 'unusable', agentId: 'codex~off', why: 'disabled' })
    expect(
      blockedFor(
        agents[9],
        { agentId: 'antigravity~gone', model: 'default', effort: null },
        STEP,
        0,
      ),
    ).toEqual({ kind: 'unusable', agentId: 'antigravity~gone', why: 'removed' })

    const disabledPick = checkPick(
      { step: 'build', agent: 'codex~off', model: 'default', effort: null, reason: 'try' },
      STEP,
      TASK,
      agents,
      () => true,
      0,
    )
    expect(disabledPick.lines[0]?.ok).toBe(false)

    const facts = factsFor(
      TASK,
      [STEP],
      agents,
      () => true,
      () => [],
    )
    expect(facts.agents.map((a) => a.id)).toEqual([
      'claude-code',
      'codex',
      'pi',
      'pi~old',
      'antigravity',
      'opencode',
      'cline',
      'gemini',
    ])
  })

  it('resolves inherited model and effort on same agent, falls back safely cross-agent, and preserves explicit overrides', () => {
    const claude = makeAgent('claude-code', 'claude-code', {
      models: [
        { value: 'sonnet', name: 'Sonnet', note: null, efforts: ['low', 'medium'] },
        { value: 'opus', name: 'Opus', note: null, efforts: ['low', 'medium', 'high'] },
        { value: 'haiku', name: 'Haiku', note: null, efforts: null },
      ],
    })
    const claudeWork = makeAgent('claude-code~work', 'claude-code', {
      models: [{ value: 'opus', name: 'Opus', note: null, efforts: ['low', 'medium'] }],
    })
    const codex = makeAgent('codex', 'codex', {
      models: [{ value: 'gpt-5', name: 'GPT-5', note: null, efforts: ['low', 'high'] }],
    })
    const agents = [claude, claudeWork, codex]
    const inherited = { agentId: 'claude-code' as const, model: 'opus', effort: 'high' }

    // Same-agent omitted pick inherits model and effort.
    expect(
      resolveStepPick({ agentId: 'claude-code', model: null, effort: null }, inherited, claude),
    ).toEqual({ agentId: 'claude-code', model: 'opus', effort: 'high' })

    // Explicit step model override wins and does not carry the inherited model's effort.
    expect(
      resolveStepPick({ agentId: 'claude-code', model: 'sonnet', effort: null }, inherited, claude),
    ).toEqual({ agentId: 'claude-code', model: 'sonnet', effort: null })

    // Cross-agent without the inherited model safely falls back to null (agent configured/default).
    expect(
      resolveStepPick({ agentId: 'codex', model: null, effort: null }, inherited, codex),
    ).toEqual({ agentId: 'codex', model: null, effort: null })

    // Cross-account agent listing the same model inherits it and carries effort down when needed.
    expect(
      resolveStepPick(
        { agentId: 'claude-code~work', model: null, effort: null },
        inherited,
        claudeWork,
      ),
    ).toEqual({ agentId: 'claude-code~work', model: 'opus', effort: 'medium' })

    // checkPick accepts omitted model/effort and returns the resolved pick.
    const sameChecked = checkPick(
      { step: 'build', agent: 'claude-code', model: null, effort: null, reason: 'inherit' },
      STEP,
      TASK,
      agents,
      () => true,
      0,
      inherited,
    )
    expect(sameChecked.lines.every((l) => l.ok)).toBe(true)
    expect(sameChecked.resolved).toEqual({ agentId: 'claude-code', model: 'opus', effort: 'high' })

    const crossChecked = checkPick(
      { step: 'build', agent: 'codex', model: null, effort: null, reason: 'use codex default' },
      STEP,
      TASK,
      agents,
      () => true,
      0,
      inherited,
    )
    expect(crossChecked.lines.every((l) => l.ok)).toBe(true)
    expect(crossChecked.resolved).toEqual({ agentId: 'codex', model: null, effort: null })

    // Invalid explicit model override is still rejected.
    const badExplicit = checkPick(
      { step: 'build', agent: 'codex', model: 'opus', effort: null, reason: 'invalid' },
      STEP,
      TASK,
      agents,
      () => true,
      0,
      inherited,
    )
    expect(badExplicit.lines.find((l) => l.check === 'model')?.ok).toBe(false)

    // Review conflict check runs against the resolved inherited model.
    const reviewStep: WorkflowStep = { ...STEP, id: 'review', reviewOf: ['build'] }
    const reviewedTask = {
      ...TASK,
      workflow: { steps: [STEP, reviewStep] },
      rounds: [{ stepId: 'build', by: { agentId: 'claude-code', model: 'opus', effort: 'high' } }],
    } as unknown as TaskRecord
    const reviewSame = checkPick(
      { step: 'review', agent: 'claude-code', model: null, effort: null, reason: 'same' },
      reviewStep,
      reviewedTask,
      agents,
      () => true,
      0,
      inherited,
    )
    expect(reviewSame.lines.find((l) => l.check === 'review')?.ok).toBe(false)

    // factsFor exposes the inherited pick for the picking agent.
    const facts = factsFor(
      TASK,
      [STEP],
      agents,
      () => true,
      () => [],
      new Map(),
      inherited,
    )
    expect(facts.task.inherited).toEqual(inherited)
  })

  it('skips local plan-limit preflight when ignorePlanLimits is enabled while keeping other checks', () => {
    const resetsAt = 10_000
    const limitedCodex = makeAgent('codex', 'codex', {
      limits: () => [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt,
          state: 'reached',
          observedAt: 1_000,
        },
      ],
    })
    const disabledLimited = makeAgent('codex~off', 'codex', {
      disabled: true,
      limits: limitedCodex.limits,
    })
    const toolsStep: WorkflowStep = { ...STEP, tools: { mcp: ['docs'], skills: [] } }

    // 默认保留套餐窗口用尽的保护拦截。
    expect(
      blockedFor(limitedCodex, { agentId: 'codex', model: 'default', effort: null }, STEP, 1_000),
    ).toEqual({ kind: 'limit', agentId: 'codex', resetsAt })

    // 显式开启 ignorePlanLimits 后跳过本地套餐预检，但仍严格拦截禁用与缺失工具等非限额约束。
    expect(
      blockedFor(limitedCodex, { agentId: 'codex', model: 'default', effort: null }, STEP, 1_000, {
        ignorePlanLimits: true,
      }),
    ).toBeNull()
    expect(
      blockedFor(
        disabledLimited,
        { agentId: 'codex~off', model: 'default', effort: null },
        STEP,
        1_000,
        { ignorePlanLimits: true },
      ),
    ).toEqual({ kind: 'unusable', agentId: 'codex~off', why: 'disabled' })
    expect(
      blockedFor(
        limitedCodex,
        { agentId: 'codex', model: 'default', effort: null },
        toolsStep,
        1_000,
        { ignorePlanLimits: true },
      ),
    ).toEqual({ kind: 'tools', missing: ['docs'] })

    // checkPick 在默认任务上拦截套餐限额，在 task.ignorePlanLimits 为 true 时放行。
    const defaultPick = checkPick(
      { step: 'build', agent: 'codex', model: 'default', effort: null, reason: 'try' },
      STEP,
      TASK,
      [limitedCodex],
      () => true,
      1_000,
    )
    expect(defaultPick.lines.find((l) => l.check === 'limit')?.ok).toBe(false)

    const ignoredPick = checkPick(
      { step: 'build', agent: 'codex', model: 'default', effort: null, reason: 'credits' },
      STEP,
      { ...TASK, ignorePlanLimits: true },
      [limitedCodex],
      () => true,
      1_000,
    )
    expect(ignoredPick.lines.every((l) => l.ok)).toBe(true)
  })
})
