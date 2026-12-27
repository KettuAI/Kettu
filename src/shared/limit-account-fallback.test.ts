import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import {
  evaluatePreSendAccountSwitch,
  findMatchingModelChoice,
  isCandidateAccountReady,
  normalizeCanonicalModelId,
  resolveSourceModelIdentity,
  selectLimitBackupAccount,
  type LimitBackupAccountCandidate,
} from './limit-account-fallback'
import type { AgentId, ConfigOption } from './thread'

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0)
const HOUR = 60 * 60_000

function modelOption(
  value: string,
  choices: NonNullable<ConfigOption['choices']> = [],
  id = 'model',
): ConfigOption {
  return {
    id,
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices,
  }
}

function effortOption(value: string, values: string[], id = 'thought_level'): ConfigOption {
  return {
    id,
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices: values.map((v) => ({ value: v, name: v })),
  }
}

function modeOption(value: string, values: string[], id = 'mode'): ConfigOption {
  return {
    id,
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: values.map((v) => ({ value: v, name: v })),
  }
}

function planLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 10,
    resetsAt: NOW + 2 * HOUR,
    state: 'ok',
    observedAt: NOW - 60_000,
    ...overrides,
  }
}

function candidate(
  overrides: Partial<LimitBackupAccountCandidate> & { id: AgentId; name: string },
): LimitBackupAccountCandidate {
  return {
    state: 'ready',
    signIn: 'signed-in',
    registered: true,
    disabled: false,
    hidden: false,
    startable: true,
    ...overrides,
  }
}

describe('normalizeCanonicalModelId', () => {
  it('normalizes casing, context brackets, effort suffixes, and snapshot dates', () => {
    expect(normalizeCanonicalModelId('Gemini-4-Neon')).toBe('gemini-4-neon')
    expect(normalizeCanonicalModelId('gemini-4-neon-high')).toBe('gemini-4-neon')
    expect(normalizeCanonicalModelId('gemini-4-neon/xhigh')).toBe('gemini-4-neon')
    expect(normalizeCanonicalModelId('gemini-4-neon-20260301/high')).toBe('gemini-4-neon')
    expect(normalizeCanonicalModelId('claude-sonnet-4-6[1m]')).toBe('claude-sonnet-4-6')
    expect(normalizeCanonicalModelId('claude-sonnet-4-6-2026-03-01[1m]')).toBe('claude-sonnet-4-6')
    expect(normalizeCanonicalModelId('gpt-5.4/max')).toBe('gpt-5.4')
  })

  it('preserves provider prefixes and tier names like qwen-max', () => {
    expect(normalizeCanonicalModelId('openai/gpt-5.4/high')).toBe('openai/gpt-5.4')
    expect(normalizeCanonicalModelId('openrouter/gpt-5.4/high')).toBe('openrouter/gpt-5.4')
    expect(normalizeCanonicalModelId('openai/gpt-5.4')).not.toBe(
      normalizeCanonicalModelId('openrouter/gpt-5.4'),
    )
    expect(normalizeCanonicalModelId('qwen-max')).toBe('qwen-max')
    expect(normalizeCanonicalModelId('qwen3-max-20260101')).toBe('qwen3-max')
  })

  it('returns empty string for blank or opaque alias values', () => {
    expect(normalizeCanonicalModelId('')).toBe('')
    expect(normalizeCanonicalModelId('   ')).toBe('')
    expect(normalizeCanonicalModelId(null)).toBe('')
    expect(normalizeCanonicalModelId('default')).toBe('')
    expect(normalizeCanonicalModelId('AUTO')).toBe('')
  })
})

describe('resolveSourceModelIdentity & findMatchingModelChoice', () => {
  it('resolves Claude default alias via choice.modelId and matches non-alias choice on target', () => {
    const sourceConfig = [
      modelOption('default', [
        { value: 'default', name: 'Default', modelId: 'claude-opus-4-6', shownAs: 'opus' },
        { value: 'opus', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
      ]),
    ]
    const source = resolveSourceModelIdentity(sourceConfig, null)
    expect(source).toEqual({
      rawValue: 'default',
      resolvedModelId: 'claude-opus-4-6',
      canonicalId: 'claude-opus-4-6',
      displayName: 'Default',
    })

    const targetOption = modelOption('sonnet', [
      { value: 'default', name: 'Default', modelId: 'claude-sonnet-4-6', shownAs: 'sonnet' },
      { value: 'opus', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
      { value: 'sonnet', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
    ])
    expect(findMatchingModelChoice(targetOption, source!)).toEqual({
      optionId: 'model',
      value: 'opus',
      modelId: 'claude-opus-4-6',
      name: 'Opus 4.6',
    })
  })

  it('refuses opaque default alias when choice lacks modelId', () => {
    const sourceConfig = [modelOption('default', [{ value: 'default', name: 'Default' }])]
    expect(resolveSourceModelIdentity(sourceConfig, null)).toBeNull()
  })

  it('prefers exact value match when both 200k and 1m variants share canonical model ID', () => {
    const source = resolveSourceModelIdentity(
      [
        modelOption('sonnet[1m]', [
          { value: 'sonnet', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
          { value: 'sonnet[1m]', name: 'Sonnet 4.6 (1M)', modelId: 'claude-sonnet-4-6[1m]' },
        ]),
      ],
      null,
    )!
    const targetOption = modelOption('sonnet', [
      { value: 'sonnet', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
      { value: 'sonnet[1m]', name: 'Sonnet 4.6 (1M)', modelId: 'claude-sonnet-4-6[1m]' },
    ])
    expect(findMatchingModelChoice(targetOption, source)?.value).toBe('sonnet[1m]')
  })
})

describe('selectLimitBackupAccount', () => {
  const agyModels: NonNullable<ConfigOption['choices']> = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', modelId: 'gemini-4-hydrogen' },
  ]

  it('selects the first same-harness, same-canonical-model ready backup account in candidate order', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [
        modelOption('gemini-4-neon', agyModels),
        effortOption('xhigh', ['low', 'medium', 'high', 'xhigh']),
        modeOption('full-access', ['default', 'auto', 'full-access']),
      ],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity',
          name: 'Antigravity',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [planLimit({ usedPercent: 100, state: 'reached' })],
        }),
        candidate({
          id: 'antigravity~2',
          name: 'Antigravity 2nd',
          config: [
            modelOption('gemini-4-hydrogen', agyModels),
            effortOption('high', ['low', 'medium', 'high', 'xhigh']),
            modeOption('default', ['default', 'auto', 'full-access']),
          ],
          limits: [planLimit({ usedPercent: 40 })],
        }),
        candidate({
          id: 'antigravity~3',
          name: 'Antigravity 3rd',
          state: 'available',
          config: [
            modelOption('gemini-4-neon', agyModels),
            effortOption('medium', ['low', 'medium', 'high']),
            modeOption('default', ['default', 'auto', 'full-access']),
          ],
          limits: [planLimit({ usedPercent: 6 })],
        }),
      ],
    })

    expect(selected).toEqual({
      agentId: 'antigravity~2',
      name: 'Antigravity 2nd',
      canonicalModelId: 'gemini-4-neon',
      modelValue: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon',
      remainingPercent: 60,
      options: {
        model: 'gemini-4-neon',
        thought_level: 'xhigh',
        mode: 'full-access',
      },
    })
  })

  it('downgrades effort cleanly to the nearest lower supported level on the chosen backup', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [
        modelOption('gemini-4-neon', agyModels),
        effortOption('xhigh', ['low', 'medium', 'high', 'xhigh']),
        modeOption('full-access', ['default', 'auto', 'full-access']),
      ],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~3',
          name: 'Antigravity 3rd',
          state: 'available',
          config: [
            modelOption('gemini-4-neon', agyModels),
            effortOption('medium', ['low', 'medium', 'high']),
            modeOption('default', ['default', 'auto', 'full-access']),
          ],
          limits: [planLimit({ usedPercent: 6 })],
        }),
      ],
    })

    expect(selected?.options).toEqual({
      model: 'gemini-4-neon',
      thought_level: 'high',
      mode: 'full-access',
    })
  })

  it('strictly rejects candidates from a different harness even if they offer the same model ID', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'claude-code',
      sourceConfig: [
        modelOption('claude-sonnet-4-6', [
          { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
        ]),
      ],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity',
          name: 'Antigravity',
          config: [
            modelOption('claude-sonnet-4-6', [
              {
                value: 'claude-sonnet-4-6',
                name: 'Claude Sonnet 4.6',
                modelId: 'claude-sonnet-4-6',
              },
            ]),
          ],
          limits: [planLimit({ usedPercent: 5 })],
        }),
      ],
    })

    expect(selected).toBeNull()
  })

  it('rejects candidates that lack cached model options or do not support the normalized model ID', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~2',
          name: 'No Options Yet',
          config: [],
        }),
        candidate({
          id: 'antigravity~3',
          name: 'Different Models Only',
          config: [
            modelOption('gemini-4-carbon', [
              { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', modelId: 'gemini-4-carbon' },
            ]),
          ],
        }),
      ],
    })

    expect(selected).toBeNull()
  })

  it('excludes candidates that are disabled, hidden, failed, sign-in required, or exhausted on the model pool', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~disabled',
          name: 'Disabled',
          disabled: true,
          config: [modelOption('gemini-4-neon', agyModels)],
        }),
        candidate({
          id: 'antigravity~signin',
          name: 'Sign In',
          signIn: 'required',
          config: [modelOption('gemini-4-neon', agyModels)],
        }),
        candidate({
          id: 'antigravity~expired',
          name: 'Expired',
          credentialExpired: true,
          config: [modelOption('gemini-4-neon', agyModels)],
        }),
        candidate({
          id: 'antigravity~exhausted',
          name: 'Exhausted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini models',
              usedPercent: 100,
              state: 'reached',
            }),
          ],
        }),
        candidate({
          id: 'antigravity~other-pool-exhausted',
          name: 'Claude Pool Exhausted Only',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'five_hour_claude_and_gpt_models',
              label: '5-hour · Claude and GPT models',
              usedPercent: 100,
              state: 'reached',
            }),
            planLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini models',
              usedPercent: 12,
              state: 'ok',
            }),
          ],
        }),
      ],
    })

    expect(selected?.agentId).toBe('antigravity~other-pool-exhausted')
    expect(selected?.remainingPercent).toBe(88)
  })

  it('respects excludeAgentIds to prevent relay loops', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity~2',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      excludeAgentIds: new Set<AgentId>(['antigravity', 'antigravity~2']),
      candidates: [
        candidate({
          id: 'antigravity',
          name: 'Antigravity',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [planLimit({ usedPercent: 0 })],
        }),
        candidate({
          id: 'antigravity~2',
          name: 'Antigravity 2nd',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [planLimit({ usedPercent: 100, state: 'reached' })],
        }),
      ],
    })

    expect(selected).toBeNull()
  })

  it('excludes officialDisabled candidates from ready backup selection (#7359)', () => {
    const models: NonNullable<ConfigOption['choices']> = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
    ]
    const officialOff = candidate({
      id: 'antigravity~official-off',
      name: 'Official Off',
      officialDisabled: true,
      config: [modelOption('gemini-4-neon', models)],
    })
    expect(isCandidateAccountReady(officialOff)).toBe(false)

    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', models)],
      now: NOW,
      candidates: [
        officialOff,
        candidate({
          id: 'antigravity~ready',
          name: 'Ready Backup',
          config: [modelOption('gemini-4-neon', models)],
          limits: [
            planLimit({
              window: 'five_hour',
              label: '5-hour',
              usedPercent: 20,
              resetsAt: NOW + HOUR,
            }),
          ],
        }),
      ],
    })
    expect(selected?.agentId).toBe('antigravity~ready')
  })

  it('keeps unknown-quota candidates in candidate order without hidden ranking', () => {
    const models: NonNullable<ConfigOption['choices']> = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
    ]
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', models)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~unknown',
          name: 'Unknown',
          config: [modelOption('gemini-4-neon', models)],
          limits: [],
        }),
        candidate({
          id: 'antigravity~known',
          name: 'Known',
          config: [modelOption('gemini-4-neon', models)],
          limits: [planLimit({ usedPercent: 5 })],
        }),
      ],
    })
    expect(selected?.agentId).toBe('antigravity~unknown')
    expect(selected?.remainingPercent).toBeNull()
  })
})

describe('evaluatePreSendAccountSwitch (#7359)', () => {
  const agyModels: NonNullable<ConfigOption['choices']> = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
    { value: 'claude-opus-4-6', name: 'Claude Opus 4.6', modelId: 'claude-opus-4-6' },
  ]

  it('triggers on disabled, officialDisabled, revoked/expired credentials, auth_required session, or exhausted active limit windows', () => {
    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        disabled: true,
        status: { disabled: true, signIn: 'signed-in', limits: [] },
        model: modelOption('gemini-4-neon', agyModels),
        now: NOW,
      }),
    ).toEqual({ reason: 'disabled', limit: null })

    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        disabled: false,
        status: { officialDisabled: true, signIn: 'signed-in', limits: [] },
        model: modelOption('gemini-4-neon', agyModels),
        now: NOW,
      }),
    ).toEqual({ reason: 'disabled', limit: null })

    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        status: { signIn: 'required', limits: [] },
        model: modelOption('gemini-4-neon', agyModels),
        now: NOW,
      }),
    ).toEqual({ reason: 'revoked', limit: null })

    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        status: { signIn: 'signed-in', credentialExpired: true, limits: [] },
        model: modelOption('gemini-4-neon', agyModels),
        now: NOW,
      }),
    ).toEqual({ reason: 'revoked', limit: null })

    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        status: { signIn: 'signed-in', limits: [] },
        sessionStatus: 'auth_required',
        model: modelOption('gemini-4-neon', agyModels),
        now: NOW,
      }),
    ).toEqual({ reason: 'revoked', limit: null })

    const reached5h = planLimit({
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW + 2 * HOUR,
      models: ['Gemini 4 Neon'],
    })
    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        status: { signIn: 'signed-in', limits: [reached5h] },
        model: modelOption('gemini-4-neon', agyModels),
        now: NOW,
      }),
    ).toEqual({ reason: 'limit', limit: reached5h })
  })

  it('ignores expired windows, extraUsage-covered windows, unrelated model pools, healthy accounts, and unregistered agents', () => {
    const expired = planLimit({
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW - 1_000,
    })
    const extraUsage = planLimit({
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW + HOUR,
      extraUsage: true,
    })
    const otherPool = planLimit({
      window: 'five_hour_claude_models',
      label: '5-hour · Claude Models',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW + HOUR,
      models: ['Claude Opus 4.6'],
    })
    const healthy = planLimit({
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 45,
      state: 'ok',
      resetsAt: NOW + HOUR,
      models: ['Gemini 4 Neon'],
    })
    expect(
      evaluatePreSendAccountSwitch({
        registered: true,
        status: { signIn: 'signed-in', limits: [expired, extraUsage, otherPool, healthy] },
        model: modelOption('gemini-4-neon', agyModels),
        now: NOW,
      }),
    ).toBeNull()

    expect(
      evaluatePreSendAccountSwitch({
        registered: false,
        disabled: true,
        status: null,
        now: NOW,
      }),
    ).toBeNull()
  })
})
