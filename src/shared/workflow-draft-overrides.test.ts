import { describe, expect, it } from 'vitest'
import type { StepPick, Workflow } from './workflow'
import {
  clearProjectWorkflowDraftOverrides,
  clearScopeWorkflowStepPins,
  EMPTY_WORKFLOW_DRAFT_OVERRIDES,
  filterStepPinsForWorkflow,
  getWorkflowDraftOverrides,
  updateWorkflowDraftOverrides,
  workflowDraftScopeKey,
  type WorkflowDraftOverrides,
} from './workflow-draft-overrides'

const PIN_A: StepPick = {
  agentId: 'codex',
  model: 'gpt-5',
  effort: 'high',
  host: 'remote-mac',
  project: '/remote/proj-a',
  permissionMode: 'full-access',
}

const HOST_A = '0123456789abcdef0123456789abcdef'
const HOST_B = 'fedcba9876543210fedcba9876543210'

describe('workflow-draft-overrides (#6870)', () => {
  it('isolates temporary overrides across projects, hosts, and workflow selections', () => {
    const scopeProjAW1 = workflowDraftScopeKey('/repo/a', { kind: 'library', workflowId: 'wf-1' })
    const scopeProjBW1 = workflowDraftScopeKey('/repo/b', { kind: 'library', workflowId: 'wf-1' })
    const scopeProjAW2 = workflowDraftScopeKey('/repo/a', { kind: 'library', workflowId: 'wf-2' })
    const scopeHostA = workflowDraftScopeKey(
      `kettu-host:${HOST_A}:/repo/shared`,
      { kind: 'library', workflowId: 'wf-1' },
      HOST_A,
    )
    const scopeHostB = workflowDraftScopeKey(
      `kettu-host:${HOST_B}:/repo/shared`,
      { kind: 'library', workflowId: 'wf-1' },
      HOST_B,
    )
    const scopeLocalShared = workflowDraftScopeKey(
      '/repo/shared',
      { kind: 'library', workflowId: 'wf-1' },
      null,
    )

    expect(scopeProjAW1).not.toBeNull()
    expect(
      new Set([scopeProjAW1, scopeProjBW1, scopeProjAW2, scopeHostA, scopeHostB, scopeLocalShared])
        .size,
    ).toBe(6)

    let map: Record<string, WorkflowDraftOverrides> = {}
    map = updateWorkflowDraftOverrides(map, scopeProjAW1, (cur) => ({
      ...cur,
      permissionMode: 'full-access',
      stepPins: { build: PIN_A },
      stepModelMode: 'auto',
      autoPoolOverride: [{ agentId: 'codex', model: 'gpt-5' }],
      maxRounds: 25,
      maxDurationMinutes: 90,
    }))

    // Switching to another project with the same workflow id must not inherit project A's overrides.
    expect(getWorkflowDraftOverrides(map, scopeProjBW1)).toBe(EMPTY_WORKFLOW_DRAFT_OVERRIDES)
    // Switching to another workflow in the same project must not inherit workflow 1's overrides.
    expect(getWorkflowDraftOverrides(map, scopeProjAW2)).toBe(EMPTY_WORKFLOW_DRAFT_OVERRIDES)
    // Switching hosts with an identical raw folder path must not collide.
    map = updateWorkflowDraftOverrides(map, scopeHostA, (cur) => ({
      ...cur,
      permissionMode: 'accept-edits',
      stepPins: { build: PIN_A },
    }))
    expect(getWorkflowDraftOverrides(map, scopeHostB)).toBe(EMPTY_WORKFLOW_DRAFT_OVERRIDES)
    expect(getWorkflowDraftOverrides(map, scopeLocalShared)).toBe(EMPTY_WORKFLOW_DRAFT_OVERRIDES)
    expect(getWorkflowDraftOverrides(map, scopeHostA).permissionMode).toBe('accept-edits')
  })

  it('clears all overrides including permissionMode for one project without affecting others', () => {
    const scopeA = workflowDraftScopeKey('/repo/a', { kind: 'library', workflowId: 'wf-1' })
    const scopeB = workflowDraftScopeKey('/repo/b', { kind: 'library', workflowId: 'wf-1' })
    let map: Record<string, WorkflowDraftOverrides> = {}
    map = updateWorkflowDraftOverrides(map, scopeA, (cur) => ({
      ...cur,
      permissionMode: 'full-access',
      stepPins: { build: PIN_A },
      maxRounds: 10,
    }))
    map = updateWorkflowDraftOverrides(map, scopeB, (cur) => ({
      ...cur,
      permissionMode: 'accept-edits',
      stepModelMode: 'follow',
    }))

    const cleared = clearProjectWorkflowDraftOverrides(map, '/repo/a')
    expect(getWorkflowDraftOverrides(cleared, scopeA)).toBe(EMPTY_WORKFLOW_DRAFT_OVERRIDES)
    expect(getWorkflowDraftOverrides(cleared, scopeB)).toEqual({
      ...EMPTY_WORKFLOW_DRAFT_OVERRIDES,
      permissionMode: 'accept-edits',
      stepModelMode: 'follow',
    })
  })

  it('clears AI draft step pins only inside that project scope and prunes empty entries', () => {
    const scopeAiA = workflowDraftScopeKey('/repo/a', { kind: 'ai' })
    const scopeLibB = workflowDraftScopeKey('/repo/b', { kind: 'library', workflowId: 'wf-1' })
    let map: Record<string, WorkflowDraftOverrides> = {}
    map = updateWorkflowDraftOverrides(map, scopeAiA, (cur) => ({
      ...cur,
      stepPins: { draftStep: PIN_A },
    }))
    map = updateWorkflowDraftOverrides(map, scopeLibB, (cur) => ({
      ...cur,
      stepPins: { build: PIN_A },
    }))

    const afterClear = clearScopeWorkflowStepPins(map, scopeAiA)
    expect(scopeAiA! in afterClear).toBe(false)
    expect(getWorkflowDraftOverrides(afterClear, scopeLibB).stepPins).toEqual({ build: PIN_A })
  })

  it('filters step pins to step ids that exist on the target workflow', () => {
    const wf = {
      steps: [{ id: 'plan' }, { id: 'review' }],
    } as unknown as Workflow
    expect(filterStepPinsForWorkflow({ plan: PIN_A, stale: PIN_A }, wf)).toEqual({ plan: PIN_A })
    expect(filterStepPinsForWorkflow({ stale: PIN_A }, wf)).toBeUndefined()
    expect(filterStepPinsForWorkflow({}, wf)).toBeUndefined()
  })
})
