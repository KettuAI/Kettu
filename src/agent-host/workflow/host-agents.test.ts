import { describe, expect, it } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import { isStepPick, type StepPick } from '@shared/workflow'
import { createValidators } from '../validate'
import { optionsOfPick, pickOfOptions } from './host-agents'
import { resolveStepPick } from './picks'
import { remoteSessionOptions } from './remote'

function codexOptions(fastDefault = true): AgentOptions {
  return {
    agentId: 'codex',
    config: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        value: '6-luna',
        choices: [{ value: '6-luna', name: '6 Luna' }],
      },
      {
        id: 'reasoning_effort',
        name: 'Effort',
        type: 'select',
        category: 'thought_level',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'fast-mode',
        name: 'Fast mode',
        type: 'boolean',
        category: 'model_config',
        value: fastDefault,
      },
    ],
    levels: {},
    remembered: {},
    observedAt: 0,
  }
}

function codexMultiTierOptions(): AgentOptions {
  return {
    agentId: 'codex',
    config: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        value: '6-luna',
        choices: [{ value: '6-luna', name: '6 Luna' }],
      },
      {
        id: 'service-tier',
        name: 'Speed',
        type: 'select',
        category: 'model_config',
        value: 'priority',
        choices: [
          { value: 'default', name: 'Standard' },
          { value: 'priority', name: 'Fast' },
        ],
      },
    ],
    levels: {},
    remembered: {},
    observedAt: 0,
  }
}

describe('workflow fast-mode pin validation, resolution and launch options (#5218)', () => {
  const validators = createValidators('darwin')

  it('validates StepPick.fast in isStepPick and workflows.pin', () => {
    expect(isStepPick({ agentId: 'codex', model: '6-luna', effort: 'high', fast: true })).toBe(true)
    expect(isStepPick({ agentId: 'codex', model: '6-luna', effort: 'high', fast: false })).toBe(
      true,
    )
    expect(isStepPick({ agentId: 'codex', model: '6-luna', effort: 'high', fast: null })).toBe(true)
    expect(isStepPick({ agentId: 'codex', model: '6-luna', effort: 'high' })).toBe(true)
    expect(isStepPick({ agentId: 'codex', model: '6-luna', effort: 'high', fast: 'fast' })).toBe(
      false,
    )

    const pinTrue = validators['workflows.pin']({
      workflowId: 'wf-1',
      stepId: 'build',
      pick: { agentId: 'codex', model: '6-luna', effort: 'high', fast: true },
    })
    expect(pinTrue.pick).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: true,
    })

    const pinFalse = validators['workflows.pin']({
      workflowId: 'wf-1',
      stepId: 'build',
      pick: { agentId: 'codex', model: '6-luna', effort: 'high', fast: false },
    })
    expect(pinFalse.pick).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: false,
    })

    const pinOmitted = validators['workflows.pin']({
      workflowId: 'wf-1',
      stepId: 'build',
      pick: { agentId: 'codex', model: '6-luna', effort: 'high' },
    })
    expect(pinOmitted.pick).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
    })

    expect(() =>
      validators['workflows.pin']({
        workflowId: 'wf-1',
        stepId: 'build',
        pick: { agentId: 'codex', model: '6-luna', effort: 'high', fast: 1 },
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  })

  it('emits fast-mode / service-tier / fallback fast option from optionsOfPick and round-trips pickOfOptions', () => {
    const options = codexOptions(true)

    expect(
      optionsOfPick(options, { agentId: 'codex', model: '6-luna', effort: 'high', fast: false }),
    ).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': false,
    })
    expect(
      optionsOfPick(options, { agentId: 'codex', model: '6-luna', effort: 'high', fast: true }),
    ).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': true,
    })
    expect(optionsOfPick(options, { agentId: 'codex', model: '6-luna', effort: 'high' })).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
    })
    expect(
      optionsOfPick(options, { agentId: 'codex', model: '6-luna', effort: 'high', fast: null }),
    ).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
    })

    // Multi-tier service-tier select mapping.
    const multiTier = codexMultiTierOptions()
    expect(
      optionsOfPick(multiTier, { agentId: 'codex', model: '6-luna', effort: null, fast: false }),
    ).toEqual({
      model: '6-luna',
      'service-tier': 'default',
    })
    expect(
      optionsOfPick(multiTier, { agentId: 'codex', model: '6-luna', effort: null, fast: true }),
    ).toEqual({
      model: '6-luna',
      'service-tier': 'priority',
    })

    // Uncached options fall back to harness default fast option id.
    expect(
      optionsOfPick(null, { agentId: 'codex', model: '6-luna', effort: null, fast: false }),
    ).toEqual({
      model: '6-luna',
      'fast-mode': false,
    })
    expect(
      optionsOfPick(null, { agentId: 'claude-code', model: 'opus', effort: null, fast: true }),
    ).toEqual({
      model: 'opus',
      fast: true,
    })

    // pickOfOptions preserves explicit fast values and omits when absent.
    expect(
      pickOfOptions(options, 'codex', {
        model: '6-luna',
        reasoning_effort: 'high',
        'fast-mode': false,
      }),
    ).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: false,
    })
    expect(pickOfOptions(options, 'codex', { model: '6-luna' })).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
    })
  })

  it('preserves explicit StepPick.fast and inherits same-agent fast in resolveStepPick', () => {
    const inherited: StepPick = {
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: true,
    }

    expect(
      resolveStepPick(
        { agentId: 'codex', model: '6-luna', effort: 'high', fast: false },
        inherited,
        undefined,
      ),
    ).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: false,
    })

    expect(
      resolveStepPick({ agentId: 'codex', model: null, effort: null }, inherited, undefined),
    ).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: true,
    })

    expect(
      resolveStepPick(
        { agentId: 'codex', model: '6-luna', effort: 'high', fast: null },
        inherited,
        undefined,
      ),
    ).toEqual({
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: null,
    })

    expect(
      resolveStepPick(
        { agentId: 'claude-code', model: 'opus', effort: null },
        inherited,
        undefined,
      ),
    ).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
  })

  it('forwards fast-mode on remoteSessionOptions when set and omits when unset', () => {
    expect(
      remoteSessionOptions(
        { agentId: 'codex', model: '6-luna', effort: 'high', fast: false },
        null,
        null,
      ),
    ).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': false,
    })
    expect(
      remoteSessionOptions(
        { agentId: 'codex', model: '6-luna', effort: 'high', fast: true },
        null,
        null,
      ),
    ).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': true,
    })
    expect(
      remoteSessionOptions({ agentId: 'codex', model: '6-luna', effort: 'high' }, null, null),
    ).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
    })
  })
})
