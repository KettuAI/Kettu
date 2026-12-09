import { describe, expect, it } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import {
  matchServiceTier,
  offered,
  offeredServiceTierMeta,
  offeredServiceTiers,
  pickedValues,
  unrankedModesOf,
} from './started-options'

function agentOptions(config: AgentOptions['config']): AgentOptions {
  return {
    agentId: 'codex',
    config,
    levels: {},
    remembered: {},
    observedAt: 1,
  }
}

describe('started-options service_tier and unranked mode helpers (#3089, #3460)', () => {
  it('exposes boolean Codex fast-mode as standard/fast service tiers and maps pickedValues to booleans', () => {
    const opts = agentOptions([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-5',
        choices: [{ value: 'gpt-5', name: 'GPT-5' }],
      },
      {
        id: 'fast-mode',
        name: 'Fast mode',
        description: '1.5x faster inference',
        category: 'model_config',
        type: 'boolean',
        value: false,
      },
    ])

    expect(offeredServiceTierMeta(opts)).toEqual({
      optionId: 'fast-mode',
      type: 'boolean',
      tiers: [
        { id: 'standard', name: 'Standard' },
        { id: 'fast', name: 'Fast mode', description: '1.5x faster inference' },
      ],
    })
    expect(offered(opts).serviceTiers).toEqual([
      { id: 'standard', name: 'Standard' },
      { id: 'fast', name: 'Fast mode', description: '1.5x faster inference' },
    ])

    expect(pickedValues(opts, {}, { serviceTier: 'fast' }, { id: 'codex', name: 'Codex' })).toEqual(
      { values: { 'fast-mode': true } },
    )
    expect(pickedValues(opts, {}, { serviceTier: '1.5x' }, { id: 'codex', name: 'Codex' })).toEqual(
      { values: { 'fast-mode': true } },
    )
    expect(
      pickedValues(
        opts,
        { 'fast-mode': true },
        { serviceTier: 'standard' },
        { id: 'codex', name: 'Codex' },
      ),
    ).toEqual({ values: { 'fast-mode': false } })
  })

  it('exposes multi-tier proxy service_tier selects and matches ids, names, and multiplier tokens', () => {
    const opts = agentOptions([
      {
        id: 'service_tier',
        name: 'Speed tier',
        category: 'model_config',
        type: 'select',
        value: 'standard',
        choices: [
          { value: 'standard', name: 'Standard (1x)' },
          { value: 'priority', name: 'Priority (1.5x)', description: '1.5x faster' },
          { value: 'turbo', name: 'Turbo (2x)' },
        ],
      },
    ])

    const tiers = offeredServiceTiers(opts)
    expect(tiers).toEqual([
      { id: 'standard', name: 'Standard (1x)' },
      { id: 'priority', name: 'Priority (1.5x)', description: '1.5x faster' },
      { id: 'turbo', name: 'Turbo (2x)' },
    ])

    expect(matchServiceTier(tiers!, 'priority')?.id).toBe('priority')
    expect(matchServiceTier(tiers!, '1.5x')?.id).toBe('priority')
    expect(matchServiceTier(tiers!, '1.5倍速')?.id).toBe('priority')
    expect(matchServiceTier(tiers!, '2x')?.id).toBe('turbo')
    expect(matchServiceTier(tiers!, 'default')?.id).toBe('standard')
    expect(matchServiceTier(tiers!, 'unknown')).toBeNull()

    expect(pickedValues(opts, {}, { serviceTier: '1.5x' }, { id: 'codex', name: 'Codex' })).toEqual(
      { values: { service_tier: 'priority' } },
    )

    const invalid = pickedValues(opts, {}, { serviceTier: '10x' }, { id: 'codex', name: 'Codex' })
    expect('error' in invalid && invalid.error).toContain('has no service_tier 10x')
  })

  it('returns an actionable error when service_tier is requested on an agent with no speed option', () => {
    const opts = agentOptions([])
    const invalid = pickedValues(
      opts,
      {},
      { serviceTier: 'fast' },
      { id: 'claude-code', name: 'Claude Code' },
    )
    expect('error' in invalid && invalid.error).toContain('offers no choice of service_tier')
  })

  it('extracts native select modes for unranked harnesses only when unambiguous', () => {
    const opencodeOpts: AgentOptions = {
      agentId: 'opencode',
      config: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          value: 'build',
          choices: [
            { value: 'build', name: 'Build', description: 'Apply changes' },
            { value: 'plan', name: 'Plan', description: 'Read-only planning' },
          ],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    expect(unrankedModesOf(opencodeOpts)).toEqual({
      optionId: 'mode',
      modes: [
        { id: 'build', name: 'Build', description: 'Apply changes' },
        { id: 'plan', name: 'Plan', description: 'Read-only planning' },
      ],
    })

    // Ambiguous multiple mode select options return null.
    const ambiguous: AgentOptions = {
      ...opencodeOpts,
      config: [
        ...opencodeOpts.config,
        {
          id: 'mode_extra',
          name: 'Extra Mode',
          category: 'mode',
          type: 'select',
          value: 'a',
          choices: [{ value: 'a', name: 'A' }],
        },
      ],
    }
    expect(unrankedModesOf(ambiguous)).toBeNull()
  })

  it('将 noLevels 模型标记为无可用思考等级并拒绝显式传入 effort', () => {
    const agyOpts: AgentOptions = {
      agentId: 'antigravity',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gemini-4-neon',
          choices: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      levels: {},
      noLevels: ['gemini-pro-orchestrator-neon'],
      remembered: {},
      observedAt: 1,
    }

    expect(offered(agyOpts).models).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
    ])

    // 未显式传 effort 时，继承的 thought_level 会被自动剥离。
    expect(
      pickedValues(
        agyOpts,
        { model: 'gemini-4-neon', thought_level: 'high' },
        { model: 'gemini-pro-orchestrator-neon' },
        { id: 'antigravity', name: 'Google Antigravity' },
      ),
    ).toEqual({ values: { model: 'gemini-pro-orchestrator-neon' } })

    // 显式指定 effort 时直接报错提示不要传 effort。
    const invalid = pickedValues(
      agyOpts,
      {},
      { model: 'gemini-pro-orchestrator-neon', effort: 'high' },
      { id: 'antigravity', name: 'Google Antigravity' },
    )
    expect('error' in invalid && invalid.error).toContain('offers no choice of effort')
  })

  it('does not treat context_window model_config selects as speed service_tier (#4321)', () => {
    const cbOpts: AgentOptions = {
      agentId: 'codebuddy',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'glm-5.3-flash',
          choices: [{ value: 'glm-5.3-flash', name: 'GLM-5.3 Flash' }],
        },
        {
          id: 'context_window',
          name: 'Context',
          category: 'model_config',
          type: 'select',
          value: '300000',
          choices: [
            { value: '300000', name: '300K' },
            { value: '1000000', name: '1M' },
          ],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    expect(offeredServiceTierMeta(cbOpts)).toBeNull()
    expect(offeredServiceTiers(cbOpts)).toBeNull()
    expect(offered(cbOpts).serviceTiers).toBeNull()
  })

  it('excludes Cursor context model_config from speed tiers while recognizing normalized fast boolean', () => {
    const cursorOpts: AgentOptions = {
      agentId: 'cursor',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'claude-fable-5-2',
          choices: [{ value: 'claude-fable-5-2', name: 'Claude Fable 5.2' }],
        },
        {
          id: 'context',
          name: 'Context',
          category: 'model_config',
          type: 'select',
          value: '300k',
          choices: [
            { value: '300k', name: '300K' },
            { value: '1m', name: '1M' },
          ],
        },
        {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          value: 'medium',
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
        {
          id: 'fast',
          name: 'Fast',
          category: 'model_config',
          type: 'boolean',
          value: false,
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }

    expect(offeredServiceTierMeta(cursorOpts)).toEqual({
      optionId: 'fast',
      type: 'boolean',
      tiers: [
        { id: 'standard', name: 'Standard' },
        { id: 'fast', name: 'Fast' },
      ],
    })
    expect(offered(cursorOpts).models).toEqual([
      { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', efforts: ['low', 'medium', 'high'] },
    ])
    expect(
      pickedValues(
        cursorOpts,
        {},
        { model: 'claude-fable-5-2', effort: 'high', serviceTier: 'fast' },
        { id: 'cursor', name: 'Cursor' },
      ),
    ).toEqual({
      values: { model: 'claude-fable-5-2', effort: 'high', fast: true },
    })

    // 仅含 context 且无 fast 时不应误识别为速度档位。
    const contextOnly: AgentOptions = {
      ...cursorOpts,
      config: cursorOpts.config.filter((o) => o.id !== 'fast'),
    }
    expect(offeredServiceTierMeta(contextOnly)).toBeNull()
  })
})
