import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import {
  AT_LIMIT_FALLBACK_WAIT_MS,
  atLimitStandInChoices,
  chooseAtLimitTakeover,
  chooseAtLimitWait,
  defaultAtLimitSteps,
  hasAtLimitSwapTargets,
  isQuotaLimitLastTurn,
  resolveAtLimitRule,
  type AtLimitCandidate,
  type SessionHome,
} from './at-limit'
import { evaluatePreSendAccountSwitch } from './limit-account-fallback'
import type { AgentId, ConfigOption } from './thread'

const NOW = Date.UTC(2026, 11, 27, 10, 0, 0)
const MIN = 60_000
const HOUR = 60 * MIN

function modelOpt(
  value: string,
  choices: NonNullable<ConfigOption['choices']>,
  id = 'model',
): ConfigOption {
  return { id, name: 'Model', category: 'model', type: 'select', value, choices }
}

function effortOpt(value: string, values: string[], id = 'thought_level'): ConfigOption {
  return {
    id,
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices: values.map((v) => ({ value: v, name: v })),
  }
}

function modeOpt(value: string, values: string[], id = 'mode'): ConfigOption {
  return {
    id,
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: values.map((v) => ({ value: v, name: v })),
  }
}

function limit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 100,
    resetsAt: NOW + 2 * HOUR,
    state: 'reached',
    observedAt: NOW - MIN,
    ...overrides,
  }
}

function candidate(
  overrides: Partial<AtLimitCandidate> & { id: AgentId; name: string },
): AtLimitCandidate {
  return {
    state: 'ready',
    registered: true,
    disabled: false,
    hidden: false,
    signIn: 'signed-in',
    startable: true,
    ...overrides,
  }
}

const CLAUDE_MODELS: NonNullable<ConfigOption['choices']> = [
  { value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
  { value: 'claude-sonnet-4-6', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
]

const CODEX_MODELS: NonNullable<ConfigOption['choices']> = [
  { value: 'gpt-5.4', name: 'GPT-5.4', modelId: 'gpt-5.4' },
  { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', modelId: 'gpt-5.3-codex' },
]

const AGY_MODELS: NonNullable<ConfigOption['choices']> = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
  { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', modelId: 'gemini-4-carbon' },
]

describe('resolveAtLimitRule', () => {
  const order: AgentId[] = ['claude-code', 'claude-code~alt', 'codex', 'antigravity']

  it('uses an agent own rule directly when set', () => {
    const rule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: {
        codex: {
          mode: 'swap',
          to: [
            { agent: 'claude-code', model: 'claude-opus-4-6' },
            { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
          ],
        },
      },
      continueAfterLimit: false,
      autoSwitchAccountOnLimit: false,
      agentOrder: order,
    })
    expect(rule).toEqual({
      mode: 'swap',
      to: [
        { agent: 'claude-code', model: 'claude-opus-4-6' },
        { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
      ],
      waitWhenAllExhausted: true,
      legacy: false,
    })
  })

  it('falls back to same-harness swap in agentOrder when legacy autoSwitchAccountOnLimit is on', () => {
    const withWait = resolveAtLimitRule({
      agentId: 'claude-code',
      atLimit: {},
      continueAfterLimit: true,
      autoSwitchAccountOnLimit: true,
      agentOrder: order,
    })
    expect(withWait).toEqual({
      mode: 'swap',
      to: [{ agent: 'claude-code~alt' }],
      waitWhenAllExhausted: true,
      legacy: true,
    })

    const withoutWait = resolveAtLimitRule({
      agentId: 'claude-code',
      atLimit: {},
      continueAfterLimit: false,
      autoSwitchAccountOnLimit: true,
      agentOrder: order,
    })
    expect(withoutWait).toEqual({
      mode: 'swap',
      to: [{ agent: 'claude-code~alt' }],
      waitWhenAllExhausted: false,
      legacy: true,
    })

    // No other same-harness account falls through to continueAfterLimit.
    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        atLimit: {},
        continueAfterLimit: false,
        autoSwitchAccountOnLimit: true,
        agentOrder: order,
      }),
    ).toEqual({
      mode: 'stop',
      to: [],
      waitWhenAllExhausted: false,
      legacy: true,
    })
  })

  it('falls back to stop when continueAfterLimit is false, else wait', () => {
    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        atLimit: {},
        continueAfterLimit: false,
        autoSwitchAccountOnLimit: false,
        agentOrder: order,
      }),
    ).toEqual({ mode: 'stop', to: [], waitWhenAllExhausted: false, legacy: true })

    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        atLimit: {},
        continueAfterLimit: true,
        autoSwitchAccountOnLimit: false,
        agentOrder: order,
      }),
    ).toEqual({ mode: 'wait', to: [], waitWhenAllExhausted: true, legacy: true })
  })

  it('resolves autoNext into agentOrder autoSteps after explicit steps and preserves onFailure only in swap mode', () => {
    const withAuto = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: {
        codex: {
          mode: 'swap',
          to: [{ agent: 'antigravity', model: 'gemini-4-neon' }],
          autoNext: true,
          onFailure: true,
        },
      },
      agentOrder: order,
    })
    expect(withAuto).toEqual({
      mode: 'swap',
      to: [{ agent: 'antigravity', model: 'gemini-4-neon' }],
      autoNext: true,
      autoSteps: [{ agent: 'claude-code' }, { agent: 'claude-code~alt' }],
      onFailure: true,
      waitWhenAllExhausted: true,
      legacy: false,
    })
    expect(hasAtLimitSwapTargets(withAuto)).toBe(true)

    const emptyExplicitWithAuto = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: { codex: { mode: 'swap', to: [], autoNext: true } },
      agentOrder: order,
    })
    expect(emptyExplicitWithAuto.autoSteps).toEqual([
      { agent: 'claude-code' },
      { agent: 'claude-code~alt' },
      { agent: 'antigravity' },
    ])
    expect(hasAtLimitSwapTargets(emptyExplicitWithAuto)).toBe(true)

    const waitMode = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: { codex: { mode: 'wait', to: [], autoNext: true, onFailure: true } },
      agentOrder: order,
    })
    expect(waitMode.autoNext).toBeUndefined()
    expect(waitMode.onFailure).toBeUndefined()
    expect(hasAtLimitSwapTargets(waitMode)).toBe(false)
  })
})

describe('defaultAtLimitSteps', () => {
  it('picks other accounts of the same harness first, else the first other agent with its default model', () => {
    expect(
      defaultAtLimitSteps({
        agentId: 'claude-code',
        candidates: [
          { id: 'claude-code', defaultModel: 'claude-opus-4-6' },
          { id: 'codex', defaultModel: 'gpt-5.4' },
          { id: 'claude-code~work', defaultModel: 'claude-opus-4-6' },
        ],
      }),
    ).toEqual([{ agent: 'claude-code~work' }])

    expect(
      defaultAtLimitSteps({
        agentId: 'codex',
        candidates: [
          { id: 'codex', defaultModel: 'gpt-5.4' },
          { id: 'claude-code', defaultModel: 'claude-opus-4-6' },
        ],
      }),
    ).toEqual([{ agent: 'claude-code', model: 'claude-opus-4-6' }])
  })
})

describe('chooseAtLimitTakeover', () => {
  const codexHome: SessionHome = {
    agentId: 'codex',
    model: 'gpt-5.4',
    effort: 'xhigh',
    mode: 'workspace-write',
  }
  const codexRule = resolveAtLimitRule({
    agentId: 'codex',
    atLimit: {
      codex: {
        mode: 'swap',
        to: [
          { agent: 'claude-code', model: 'claude-opus-4-6' },
          { agent: 'antigravity', model: 'gemini-4-neon' },
        ],
      },
    },
    agentOrder: ['codex', 'claude-code', 'antigravity'],
  })

  it('follows chain order, downgrades effort without raising it, and maps permissions no wider', () => {
    const result = chooseAtLimitTakeover({
      home: codexHome,
      currentAgentId: 'codex',
      rule: codexRule,
      homeConfig: [
        modelOpt('gpt-5.4', CODEX_MODELS),
        effortOpt('xhigh', ['low', 'medium', 'high', 'xhigh']),
        modeOpt('workspace-write', ['read-only', 'workspace-write', 'agent', 'agent-full-access']),
      ],
      candidates: [
        candidate({
          id: 'codex',
          name: 'Codex',
          config: [modelOpt('gpt-5.4', CODEX_MODELS)],
          limits: [limit({ resetsAt: NOW + 3 * HOUR })],
        }),
        candidate({
          id: 'claude-code',
          name: 'Claude Code',
          config: [
            modelOpt('claude-opus-4-6', CLAUDE_MODELS),
            effortOpt('medium', ['low', 'medium', 'high']),
            modeOpt('default', ['default', 'acceptEdits', 'auto', 'bypassPermissions']),
          ],
          limits: [limit({ usedPercent: 25, state: 'ok' })],
        }),
        candidate({
          id: 'antigravity',
          name: 'Google Antigravity',
          config: [modelOpt('gemini-4-neon', AGY_MODELS)],
          limits: [],
        }),
      ],
      now: NOW,
    })

    expect(result.skipped).toEqual([])
    expect(result.target).toMatchObject({
      agentId: 'claude-code',
      isHome: false,
      modelValue: 'claude-opus-4-6',
      effortValue: 'high',
      modeValue: 'acceptEdits',
      maxRank: 2,
      options: {
        model: 'claude-opus-4-6',
        thought_level: 'high',
        mode: 'acceptEdits',
      },
    })
  })

  it('never raises effort when target only offers higher levels than home', () => {
    const result = chooseAtLimitTakeover({
      home: { agentId: 'codex', model: 'gpt-5.4', effort: 'low', mode: 'read-only' },
      currentAgentId: 'codex',
      rule: codexRule,
      candidates: [
        candidate({
          id: 'claude-code',
          name: 'Claude Code',
          config: [
            modelOpt('claude-opus-4-6', CLAUDE_MODELS),
            effortOpt('high', ['medium', 'high']),
            modeOpt('default', ['default', 'acceptEdits', 'auto']),
          ],
          limits: [],
        }),
      ],
      now: NOW,
    })

    expect(result.target?.effortValue).toBeNull()
    expect(result.target?.options.thought_level).toBeUndefined()
    expect(result.target?.modeValue).toBe('default')
    expect(result.target?.maxRank).toBe(1)
  })

  it('returns to home at the next exhaustion once home has reset, restoring home model, effort, and mode', () => {
    const result = chooseAtLimitTakeover({
      home: codexHome,
      currentAgentId: 'claude-code',
      rule: codexRule,
      candidates: [
        candidate({
          id: 'codex',
          name: 'Codex',
          config: [
            modelOpt('gpt-5.3-codex', CODEX_MODELS),
            effortOpt('medium', ['low', 'medium', 'high', 'xhigh']),
            modeOpt('read-only', ['read-only', 'workspace-write', 'agent', 'agent-full-access']),
          ],
          limits: [limit({ usedPercent: 0, state: 'ok' })],
        }),
        candidate({
          id: 'claude-code',
          name: 'Claude Code',
          config: [modelOpt('claude-opus-4-6', CLAUDE_MODELS)],
          limits: [limit({ resetsAt: NOW + 4 * HOUR })],
        }),
        candidate({
          id: 'antigravity',
          name: 'Google Antigravity',
          config: [modelOpt('gemini-4-neon', AGY_MODELS)],
          limits: [],
        }),
      ],
      now: NOW,
    })

    expect(result.target).toMatchObject({
      agentId: 'codex',
      isHome: true,
      modelValue: 'gpt-5.4',
      effortValue: 'xhigh',
      modeValue: 'workspace-write',
    })
  })

  it('skips exhausted, signed-out, disabled, model-unavailable, and already-tried steps with reasons, and tries agents with unreadable limits', () => {
    const rule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: {
        codex: {
          mode: 'swap',
          to: [
            { agent: 'claude-code', model: 'claude-opus-4-6' },
            { agent: 'claude-code~alt', model: 'claude-opus-4-6' },
            { agent: 'codex~off' },
            { agent: 'codex~nomodel' },
            { agent: 'antigravity', model: 'gemini-4-neon' },
          ],
        },
      },
      agentOrder: [
        'codex',
        'claude-code',
        'claude-code~alt',
        'codex~off',
        'codex~nomodel',
        'antigravity',
      ],
    })

    const result = chooseAtLimitTakeover({
      home: codexHome,
      currentAgentId: 'codex',
      rule,
      candidates: [
        candidate({
          id: 'claude-code',
          name: 'Claude Code',
          config: [modelOpt('claude-opus-4-6', CLAUDE_MODELS)],
          limits: [limit({ resetsAt: NOW + 2 * HOUR })],
        }),
        candidate({
          id: 'claude-code~alt',
          name: 'Claude Alt',
          signIn: 'required',
          config: [modelOpt('claude-opus-4-6', CLAUDE_MODELS)],
        }),
        candidate({
          id: 'codex~off',
          name: 'Codex Off',
          disabled: true,
          config: [modelOpt('gpt-5.4', CODEX_MODELS)],
        }),
        candidate({
          id: 'codex~nomodel',
          name: 'Codex No Model',
          config: [modelOpt('gpt-5.3-codex', [{ value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }])],
        }),
        candidate({
          id: 'antigravity',
          name: 'Google Antigravity',
          config: [modelOpt('gemini-4-neon', AGY_MODELS)],
          limits: [],
        }),
      ],
      now: NOW,
    })

    expect(result.target?.agentId).toBe('antigravity')
    expect(result.target?.remainingPercent).toBeNull()
    expect(result.skipped).toEqual([
      {
        agentId: 'claude-code',
        agentName: 'Claude Code',
        reason: 'exhausted',
        resetsAt: NOW + 2 * HOUR,
      },
      { agentId: 'claude-code~alt', agentName: 'Claude Alt', reason: 'signed_out' },
      { agentId: 'codex~off', agentName: 'Codex Off', reason: 'disabled' },
      { agentId: 'codex~nomodel', agentName: 'Codex No Model', reason: 'model_unavailable' },
    ])

    // Already tried in this round is skipped and prevents loops.
    const secondPass = chooseAtLimitTakeover({
      home: codexHome,
      currentAgentId: 'antigravity',
      rule,
      candidates: [
        candidate({
          id: 'codex',
          name: 'Codex',
          config: [modelOpt('gpt-5.4', CODEX_MODELS)],
          limits: [],
        }),
      ],
      excludeAgentIds: new Set<AgentId>(['codex']),
      now: NOW,
    })
    expect(secondPass.target).toBeNull()
    expect(secondPass.skipped[0]).toMatchObject({ agentId: 'codex', reason: 'tried' })
  })

  it('returns stand-in choices in chain order without hidden quota ranking', () => {
    const standIns = atLimitStandInChoices({
      home: codexHome,
      currentAgentId: 'codex',
      rule: codexRule,
      candidates: [
        candidate({
          id: 'claude-code',
          name: 'Claude Code',
          config: [modelOpt('claude-opus-4-6', CLAUDE_MODELS)],
          limits: [limit({ usedPercent: 90, state: 'ok' })],
        }),
        candidate({
          id: 'antigravity',
          name: 'Google Antigravity',
          config: [modelOpt('gemini-4-neon', AGY_MODELS)],
          limits: [limit({ usedPercent: 5, state: 'ok' })],
        }),
      ],
      now: NOW,
    })
    expect(standIns.map((c) => c.agentId)).toEqual(['claude-code', 'antigravity'])
  })

  it('caps unranked sources fail-closed to rank 1 unless explicitly in full access (#13174, #13529)', () => {
    const openCodeToClaudeRule = resolveAtLimitRule({
      agentId: 'opencode',
      atLimit: {
        opencode: {
          mode: 'swap',
          to: [{ agent: 'claude-code', model: 'claude-opus-4-6' }],
        },
      },
      agentOrder: ['opencode', 'claude-code'],
    })
    const claudeCandidate = candidate({
      id: 'claude-code',
      name: 'Claude Code',
      config: [
        modelOpt('claude-opus-4-6', CLAUDE_MODELS),
        modeOpt('bypassPermissions', ['default', 'acceptEdits', 'auto', 'bypassPermissions']),
      ],
      limits: [],
    })

    // Path 1: OpenCode in plan mode -> Claude default bypassPermissions must clamp to rank 1 (`default`).
    const fromPlan = chooseAtLimitTakeover({
      home: { agentId: 'opencode', model: 'claude-opus-4-6', mode: 'plan' },
      currentAgentId: 'opencode',
      rule: openCodeToClaudeRule,
      homeConfig: [modeOpt('plan', ['plan', 'build'])],
      candidates: [claudeCandidate],
      now: NOW,
    })
    expect(fromPlan.target).toMatchObject({
      agentId: 'claude-code',
      maxRank: 1,
      modeValue: 'default',
      options: expect.objectContaining({ mode: 'default' }),
    })

    // Unranked source with no mode option fails closed to rank 1.
    const fromMissingMode = chooseAtLimitTakeover({
      home: { agentId: 'opencode', model: 'claude-opus-4-6' },
      currentAgentId: 'opencode',
      rule: openCodeToClaudeRule,
      homeConfig: [],
      candidates: [claudeCandidate],
      now: NOW,
    })
    expect(fromMissingMode.target).toMatchObject({
      agentId: 'claude-code',
      maxRank: 1,
      modeValue: 'default',
      options: expect.objectContaining({ mode: 'default' }),
    })

    // ZCode explicitly in known full-access `yolo` preserves rank 4 cap.
    const zcodeRule = resolveAtLimitRule({
      agentId: 'zcode',
      atLimit: {
        zcode: {
          mode: 'swap',
          to: [{ agent: 'claude-code', model: 'claude-opus-4-6' }],
        },
      },
      agentOrder: ['zcode', 'claude-code'],
    })
    const fromZcodeYolo = chooseAtLimitTakeover({
      home: { agentId: 'zcode', mode: 'yolo' },
      currentAgentId: 'zcode',
      rule: zcodeRule,
      homeConfig: [modeOpt('yolo', ['default', 'yolo'])],
      candidates: [claudeCandidate],
      now: NOW,
    })
    expect(fromZcodeYolo.target?.maxRank).toBe(4)

    // Kimi `yolo` is Ask When Needed (not full access) -> clamps to 1; Kimi `auto` is full access -> 4.
    const kimiRule = resolveAtLimitRule({
      agentId: 'kimi',
      atLimit: {
        kimi: {
          mode: 'swap',
          to: [{ agent: 'claude-code', model: 'claude-opus-4-6' }],
        },
      },
      agentOrder: ['kimi', 'claude-code'],
    })
    const fromKimiYolo = chooseAtLimitTakeover({
      home: { agentId: 'kimi', mode: 'yolo' },
      currentAgentId: 'kimi',
      rule: kimiRule,
      homeConfig: [modeOpt('yolo', ['default', 'plan', 'yolo', 'auto'])],
      candidates: [claudeCandidate],
      now: NOW,
    })
    expect(fromKimiYolo.target).toMatchObject({
      maxRank: 1,
      modeValue: 'default',
    })
    const fromKimiAuto = chooseAtLimitTakeover({
      home: { agentId: 'kimi', mode: 'auto' },
      currentAgentId: 'kimi',
      rule: kimiRule,
      homeConfig: [modeOpt('auto', ['default', 'plan', 'yolo', 'auto'])],
      candidates: [claudeCandidate],
      now: NOW,
    })
    expect(fromKimiAuto.target?.maxRank).toBe(4)

    // Claude in ask (`default`) -> OpenCode (`build`/`plan`) clamps to `plan` and sets maxRank 1.
    const claudeToOpenCodeRule = resolveAtLimitRule({
      agentId: 'claude-code',
      atLimit: {
        'claude-code': {
          mode: 'swap',
          to: [{ agent: 'opencode', model: 'claude-opus-4-6' }],
        },
      },
      agentOrder: ['claude-code', 'opencode'],
    })
    const toOpenCode = chooseAtLimitTakeover({
      home: { agentId: 'claude-code', model: 'claude-opus-4-6', mode: 'default' },
      currentAgentId: 'claude-code',
      rule: claudeToOpenCodeRule,
      homeConfig: [modeOpt('default', ['default', 'acceptEdits', 'auto', 'bypassPermissions'])],
      candidates: [
        candidate({
          id: 'opencode',
          name: 'OpenCode',
          config: [modelOpt('claude-opus-4-6', CLAUDE_MODELS), modeOpt('build', ['build', 'plan'])],
          limits: [],
        }),
      ],
      now: NOW,
    })
    expect(toOpenCode.target).toMatchObject({
      agentId: 'opencode',
      maxRank: 1,
      modeValue: 'plan',
      options: expect.objectContaining({ mode: 'plan' }),
    })
  })

  it('auto-picks the next available agent in agentOrder when autoNext is enabled, including unopened cross-harness agents (#14297)', () => {
    const autoRule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: {
        codex: {
          mode: 'swap',
          to: [{ agent: 'claude-code', model: 'claude-opus-4-6' }],
          autoNext: true,
        },
      },
      agentOrder: ['codex', 'claude-code', 'codex~alt', 'antigravity'],
    })

    // Explicit step (claude-code) is exhausted, codex~alt is disabled -> falls through to unopened antigravity.
    const result = chooseAtLimitTakeover({
      home: codexHome,
      currentAgentId: 'codex',
      rule: autoRule,
      candidates: [
        candidate({
          id: 'claude-code',
          name: 'Claude Code',
          config: [modelOpt('claude-opus-4-6', CLAUDE_MODELS)],
          limits: [limit({ resetsAt: NOW + HOUR })],
        }),
        candidate({
          id: 'codex~alt',
          name: 'Codex Alt',
          disabled: true,
        }),
        candidate({
          id: 'antigravity',
          name: 'Google Antigravity',
          // Never opened: no cached config/models yet.
          config: undefined,
          limits: [],
        }),
      ],
      now: NOW,
    })

    expect(result.target).toMatchObject({
      agentId: 'antigravity',
      modelValue: null,
      maxRank: 2,
    })
    expect(result.skipped).toEqual([
      {
        agentId: 'claude-code',
        agentName: 'Claude Code',
        reason: 'exhausted',
        resetsAt: NOW + HOUR,
      },
      { agentId: 'codex~alt', agentName: 'Codex Alt', reason: 'disabled' },
    ])

    // Explicit cross-harness step without a model (#14297) also uses the target's default official model.
    const crossNoModelRule = resolveAtLimitRule({
      agentId: 'claude-code',
      atLimit: { 'claude-code': { mode: 'swap', to: [{ agent: 'codex' }] } },
      agentOrder: ['claude-code', 'codex'],
    })
    const crossResult = chooseAtLimitTakeover({
      home: { agentId: 'claude-code', model: 'claude-opus-4-6' },
      currentAgentId: 'claude-code',
      rule: crossNoModelRule,
      candidates: [
        candidate({
          id: 'codex',
          name: 'Codex',
          config: [
            modelOpt('gpt-5.4', [
              { value: 'kettu-provider:custom:model', name: 'Custom' },
              ...CODEX_MODELS,
            ]),
          ],
          limits: [],
        }),
      ],
      now: NOW,
    })
    expect(crossResult.target).toMatchObject({
      agentId: 'codex',
      modelValue: 'gpt-5.4',
    })

    // Same-harness autoNext step falls back to target default model when exact home model is absent.
    const sameHarnessAutoRule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: { codex: { mode: 'swap', to: [], autoNext: true } },
      agentOrder: ['codex', 'codex~alt'],
    })
    const sameHarnessAuto = chooseAtLimitTakeover({
      home: codexHome,
      currentAgentId: 'codex',
      rule: sameHarnessAutoRule,
      candidates: [
        candidate({
          id: 'codex~alt',
          name: 'Codex Alt',
          config: [modelOpt('gpt-5.3-codex', [{ value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }])],
          limits: [],
        }),
      ],
      now: NOW,
    })
    expect(sameHarnessAuto.target).toMatchObject({
      agentId: 'codex~alt',
      modelValue: 'gpt-5.3-codex',
    })
  })
})

describe('chooseAtLimitWait', () => {
  const codexHome: SessionHome = { agentId: 'codex', model: 'gpt-5.4', effort: 'high' }
  const swapRule = resolveAtLimitRule({
    agentId: 'codex',
    atLimit: {
      codex: {
        mode: 'swap',
        to: [
          { agent: 'claude-code', model: 'claude-opus-4-6' },
          { agent: 'antigravity', model: 'gemini-4-neon' },
        ],
      },
    },
    agentOrder: ['codex', 'claude-code', 'antigravity'],
  })

  it('waits for whichever step in [home, ...steps] resets earliest', () => {
    const wait = chooseAtLimitWait({
      home: codexHome,
      currentAgentId: 'antigravity',
      rule: swapRule,
      candidates: [
        candidate({
          id: 'codex',
          name: 'Codex',
          config: [modelOpt('gpt-5.4', CODEX_MODELS)],
          limits: [limit({ resetsAt: NOW + 3 * HOUR })],
        }),
        candidate({
          id: 'claude-code',
          name: 'Claude Code',
          config: [modelOpt('claude-opus-4-6', CLAUDE_MODELS)],
          limits: [limit({ resetsAt: NOW + HOUR })],
        }),
        candidate({
          id: 'antigravity',
          name: 'Google Antigravity',
          config: [modelOpt('gemini-4-neon', AGY_MODELS)],
          limits: [limit({ resetsAt: NOW + 4 * HOUR })],
        }),
      ],
      now: NOW,
    })

    expect(wait).toMatchObject({
      agentId: 'claude-code',
      isHome: false,
      resetsAt: NOW + HOUR,
      source: 'limit',
      modelValue: 'claude-opus-4-6',
    })
  })

  it('uses retryAt when limit reset is absent, else falls back to 30 minutes', () => {
    const waitRule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: { codex: { mode: 'wait', to: [] } },
      agentOrder: ['codex'],
    })

    const fromRetryAt = chooseAtLimitWait({
      home: codexHome,
      currentAgentId: 'codex',
      rule: waitRule,
      candidates: [
        candidate({ id: 'codex', name: 'Codex', config: [modelOpt('gpt-5.4', CODEX_MODELS)] }),
      ],
      currentRetryAt: NOW + 45 * MIN,
      now: NOW,
    })
    expect(fromRetryAt).toMatchObject({
      agentId: 'codex',
      resetsAt: NOW + 45 * MIN,
      source: 'retry_at',
    })

    const fallback = chooseAtLimitWait({
      home: codexHome,
      currentAgentId: 'codex',
      rule: waitRule,
      candidates: [
        candidate({ id: 'codex', name: 'Codex', config: [modelOpt('gpt-5.4', CODEX_MODELS)] }),
      ],
      now: NOW,
    })
    expect(fallback).toMatchObject({
      agentId: 'codex',
      resetsAt: NOW + AT_LIMIT_FALLBACK_WAIT_MS,
      source: 'fallback_30m',
    })
  })

  it('waits for the current agent whatever its status and model list say meanwhile', () => {
    const rule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: { codex: { mode: 'wait', to: [] } },
      agentOrder: ['codex'],
    })
    const wait = (current: Partial<AtLimitCandidate>) =>
      chooseAtLimitWait({
        home: { ...codexHome, model: 'my-own-model' },
        currentAgentId: 'codex',
        rule,
        candidates: [candidate({ id: 'codex', name: 'Codex', ...current })],
        currentLimitResetsAt: NOW + HOUR,
        now: NOW,
      })?.resetsAt ?? null

    expect(wait({ config: [modelOpt('gpt-5.4', CODEX_MODELS)] })).toBe(NOW + HOUR)
    expect(wait({ state: 'starting' })).toBe(NOW + HOUR)
    expect(wait({ disabled: true })).toBeNull()
  })

  it('returns null for stop unless forceWait is set', () => {
    const stopRule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: { codex: { mode: 'stop', to: [] } },
      agentOrder: ['codex'],
    })
    const candidates = [
      candidate({
        id: 'codex',
        name: 'Codex',
        config: [modelOpt('gpt-5.4', CODEX_MODELS)],
        limits: [limit({ resetsAt: NOW + HOUR })],
      }),
    ]
    expect(
      chooseAtLimitWait({
        home: codexHome,
        currentAgentId: 'codex',
        rule: stopRule,
        candidates,
        now: NOW,
      }),
    ).toBeNull()

    expect(
      chooseAtLimitWait({
        home: codexHome,
        currentAgentId: 'codex',
        rule: stopRule,
        candidates,
        forceWait: true,
        now: NOW,
      }),
    ).toMatchObject({
      agentId: 'codex',
      resetsAt: NOW + HOUR,
      source: 'limit',
    })
  })
})

describe('isQuotaLimitLastTurn', () => {
  it('matches limit and failed usage_limit, never out_of_credit or auth failures', () => {
    expect(isQuotaLimitLastTurn({ reason: 'limit' })).toBe(true)
    expect(isQuotaLimitLastTurn({ reason: 'failed', failureReason: 'usage_limit' })).toBe(true)
    expect(isQuotaLimitLastTurn({ reason: 'failed', failureReason: 'out_of_credit' })).toBe(false)
    expect(isQuotaLimitLastTurn({ reason: 'failed', failureReason: 'auth_required' })).toBe(false)
    expect(isQuotaLimitLastTurn({ reason: 'end_turn' })).toBe(false)
  })
})

describe('evaluatePreSendAccountSwitch with switchOnFailure', () => {
  it('flags failed or uninstalled agents only when switchOnFailure is enabled', () => {
    const failedStatus = { state: 'failed' as const, limits: [] }
    expect(
      evaluatePreSendAccountSwitch({ registered: true, status: failedStatus, now: NOW }),
    ).toBeNull()
    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        status: failedStatus,
        switchOnFailure: true,
        now: NOW,
      }),
    ).toEqual({ reason: 'unresponsive', limit: null })
  })
})
