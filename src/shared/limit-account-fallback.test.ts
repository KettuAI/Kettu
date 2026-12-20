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
const DAY = 24 * HOUR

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

  it('selects the same-harness, same-canonical-model ready backup account with highest remaining quota', () => {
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
      agentId: 'antigravity~3',
      name: 'Antigravity 3rd',
      canonicalModelId: 'gemini-4-neon',
      modelValue: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon',
      remainingPercent: 94,
      options: {
        model: 'gemini-4-neon',
        // xhigh downgrades cleanly to nearest lower supported effort level on backup account.
        thought_level: 'high',
        mode: 'full-access',
      },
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

  it('prefers healthy accounts with an already-started weekly countdown over untouched 100% accounts', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity',
          name: 'Antigravity 1st',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini models',
              usedPercent: 100,
              state: 'reached',
            }),
            planLimit({
              window: 'seven_day_gemini_models',
              label: 'Weekly · Gemini models',
              usedPercent: 45,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~unstarted',
          name: 'Unstarted 100%',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini models',
              usedPercent: 0,
              resetsAt: null,
            }),
            planLimit({
              window: 'seven_day_gemini_models',
              label: 'Weekly · Gemini models',
              usedPercent: 0,
              resetsAt: null,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~started',
          name: 'Started Healthy',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini models',
              usedPercent: 15,
              resetsAt: NOW + 3 * HOUR,
            }),
            planLimit({
              window: 'seven_day_gemini_models',
              label: 'Weekly · Gemini models',
              usedPercent: 40,
              resetsAt: NOW + 4 * DAY,
            }),
          ],
        }),
      ],
    })

    expect(selected?.agentId).toBe('antigravity~started')
    expect(selected?.remainingPercent).toBe(60)
  })

  it('does not treat another model pool weekly countdown as started for the active model', () => {
    const selected = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~claude-only-started',
          name: 'Claude Started Only',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day_claude_and_gpt_models',
              label: 'Weekly · Claude and GPT models',
              usedPercent: 35,
              resetsAt: NOW + 2 * DAY,
            }),
            planLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini models',
              usedPercent: 10,
              resetsAt: NOW + 4 * HOUR,
            }),
            planLimit({
              window: 'seven_day_gemini_models',
              label: 'Weekly · Gemini models',
              usedPercent: 0,
              resetsAt: null,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~gemini-unstarted-full',
          name: 'Gemini Full Unstarted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini models',
              usedPercent: 0,
              resetsAt: null,
            }),
            planLimit({
              window: 'seven_day_gemini_models',
              label: 'Weekly · Gemini models',
              usedPercent: 0,
              resetsAt: null,
            }),
          ],
        }),
      ],
    })

    expect(selected?.agentId).toBe('antigravity~gemini-unstarted-full')
    expect(selected?.remainingPercent).toBe(100)
  })

  it('distinguishes ticking 0%-rounded weekly countdowns from full 7-day placeholder resets', () => {
    // Full 7-day placeholder resets at 0% used stay in the unstarted tier behind started accounts.
    const preferStartedOverPlaceholder = selectLimitBackupAccount({
      currentAgentId: 'codex',
      sourceConfig: [
        modelOption('gpt-5.4', [{ value: 'gpt-5.4', name: 'GPT-5.4', modelId: 'gpt-5.4' }]),
      ],
      now: NOW,
      candidates: [
        candidate({
          id: 'codex~placeholder-live',
          name: 'Codex Unstarted Placeholder',
          config: [
            modelOption('gpt-5.4', [{ value: 'gpt-5.4', name: 'GPT-5.4', modelId: 'gpt-5.4' }]),
          ],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: NOW + 5 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 0,
              resetsAt: NOW + 7 * DAY,
              observedAt: NOW - 60_000,
            }),
          ],
        }),
        candidate({
          id: 'codex~placeholder-cached',
          name: 'Codex Cached Unstarted Placeholder',
          config: [
            modelOption('gpt-5.4', [{ value: 'gpt-5.4', name: 'GPT-5.4', modelId: 'gpt-5.4' }]),
          ],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 0,
              observedAt: NOW - 3 * HOUR,
              resetsAt: NOW - 3 * HOUR + 7 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'codex~started',
          name: 'Codex Started',
          config: [
            modelOption('gpt-5.4', [{ value: 'gpt-5.4', name: 'GPT-5.4', modelId: 'gpt-5.4' }]),
          ],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 20, resetsAt: NOW + 3 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 30,
              resetsAt: NOW + 5 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(preferStartedOverPlaceholder?.agentId).toBe('codex~started')
    expect(preferStartedOverPlaceholder?.remainingPercent).toBe(70)

    // A ticking reset well below 7 days (even at 0% rounded used) counts as already started.
    const tickingZeroPercent = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~unstarted',
          name: 'Unstarted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: null }),
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~ticking-zero',
          name: 'Started Tiny Usage',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 10, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 0,
              resetsAt: NOW + 4 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(tickingZeroPercent?.agentId).toBe('antigravity~ticking-zero')
    expect(tickingZeroPercent?.remainingPercent).toBe(90)

    // Positive weekly usage immediately counts as started even if reset is rounded up to 7 days.
    const justStartedWithUsage = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~unstarted',
          name: 'Unstarted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~just-started',
          name: 'Just Started',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 1,
              resetsAt: NOW + 7 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(justStartedWithUsage?.agentId).toBe('antigravity~just-started')
    expect(justStartedWithUsage?.remainingPercent).toBe(99)
  })

  it('requires both 5h and weekly remaining quota to be healthy (>= 15%) before preferring a started account', () => {
    const low5hVsUnstarted = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~low-5h',
          name: 'Low 5h',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 86, resetsAt: NOW + HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 20,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~unstarted',
          name: 'Unstarted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: null }),
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
      ],
    })
    expect(low5hVsUnstarted?.agentId).toBe('antigravity~unstarted')

    const lowWeeklyVsUnstarted = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~low-weekly',
          name: 'Low Weekly',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 10, resetsAt: NOW + 3 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 86,
              resetsAt: NOW + 2 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~unstarted',
          name: 'Unstarted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: null }),
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
      ],
    })
    expect(lowWeeklyVsUnstarted?.agentId).toBe('antigravity~unstarted')

    // Exact 15% remaining boundary on both windows still counts as healthy.
    const exactBoundaryHealthy = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~unstarted',
          name: 'Unstarted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: null }),
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~boundary-15',
          name: 'Boundary 15%',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 85, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 85,
              resetsAt: NOW + 2 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(exactBoundaryHealthy?.agentId).toBe('antigravity~boundary-15')
    expect(exactBoundaryHealthy?.remainingPercent).toBe(15)
  })

  it('handles missing weekly reset timestamps, extraUsage weekly limits, and unknown-utilization weekly windows cleanly', () => {
    // Started weekly with usedPercent > 0 and missing resetsAt still outranks unstarted 100%.
    const startedNoResetVsUnstarted = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~unstarted',
          name: 'Unstarted',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: null }),
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~started-no-reset',
          name: 'Started Missing Reset',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 20, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 25,
              resetsAt: null,
            }),
          ],
        }),
      ],
    })
    expect(startedNoResetVsUnstarted?.agentId).toBe('antigravity~started-no-reset')
    expect(startedNoResetVsUnstarted?.remainingPercent).toBe(75)

    // Known active weekly reset beats missing weekly reset within the started tier.
    const knownResetVsMissingReset = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~missing-reset',
          name: 'Missing Reset Higher Rem',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 10, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~known-reset',
          name: 'Known Reset',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 40,
              resetsAt: NOW + 4 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(knownResetVsMissingReset?.agentId).toBe('antigravity~known-reset')

    // Unknown weekly utilization (usedPercent: null) and paid extraUsage are not promoted into tier 0.
    const unknownAndExtraUsageWeekly = selectLimitBackupAccount({
      currentAgentId: 'claude-code',
      sourceConfig: [
        modelOption('claude-sonnet-4-6', [
          { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
        ]),
      ],
      now: NOW,
      candidates: [
        candidate({
          id: 'claude-code~unknown-weekly',
          name: 'Unknown Weekly Usage',
          config: [
            modelOption('claude-sonnet-4-6', [
              {
                value: 'claude-sonnet-4-6',
                name: 'Claude Sonnet 4.6',
                modelId: 'claude-sonnet-4-6',
              },
            ]),
          ],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 20, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: null,
              resetsAt: NOW + 2 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'claude-code~extra-usage',
          name: 'Extra Usage Weekly',
          config: [
            modelOption('claude-sonnet-4-6', [
              {
                value: 'claude-sonnet-4-6',
                name: 'Claude Sonnet 4.6',
                modelId: 'claude-sonnet-4-6',
              },
            ]),
          ],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 10, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 100,
              state: 'reached',
              extraUsage: true,
              resetsAt: NOW + 2 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'claude-code~unstarted',
          name: 'Unstarted 100%',
          config: [
            modelOption('claude-sonnet-4-6', [
              {
                value: 'claude-sonnet-4-6',
                name: 'Claude Sonnet 4.6',
                modelId: 'claude-sonnet-4-6',
              },
            ]),
          ],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: null }),
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
      ],
    })
    expect(unknownAndExtraUsageWeekly?.agentId).toBe('claude-code~unstarted')
  })

  it('applies deterministic tie-breaking across started weekly resets, remaining quota, and candidate order', () => {
    // 1. Earlier weekly reset wins among healthy started accounts.
    const earlierReset = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~later',
          name: 'Later Reset Higher Rem',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 10, resetsAt: NOW + 4 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 15,
              resetsAt: NOW + 5 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~earlier',
          name: 'Earlier Reset Lower Rem',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 25, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 45,
              resetsAt: NOW + 2 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(earlierReset?.agentId).toBe('antigravity~earlier')

    // 2. Equal weekly reset breaks ties by highest remaining percentage.
    const sameResetHigherRem = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~first-lower',
          name: 'Same Reset Lower Rem',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 40, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 30,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~second-higher',
          name: 'Same Reset Higher Rem',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'five_hour', usedPercent: 10, resetsAt: NOW + 2 * HOUR }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 20,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(sameResetHigherRem?.agentId).toBe('antigravity~second-higher')
    expect(sameResetHigherRem?.remainingPercent).toBe(80)

    // 3. Equal weekly reset and remaining percentage preserve candidate order.
    const exactTie = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~tie-a',
          name: 'Tie A',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 30,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~tie-b',
          name: 'Tie B',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 30,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(exactTie?.agentId).toBe('antigravity~tie-a')

    // 4. Both missing weekly reset timestamps break ties by higher remaining percentage.
    const missingResetTie = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~no-reset-a',
          name: 'No Reset A',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 35, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~no-reset-b',
          name: 'No Reset B',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 15, resetsAt: null }),
          ],
        }),
      ],
    })
    expect(missingResetTie?.agentId).toBe('antigravity~no-reset-b')
    expect(missingResetTie?.remainingPercent).toBe(85)
  })

  it('falls back cleanly when all accounts are unstarted, low-remaining, or have unknown quota', () => {
    // All unstarted 100%: preserves candidate order deterministically.
    const allUnstarted = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~u1',
          name: 'Unstarted 1',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~u2',
          name: 'Unstarted 2',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
          ],
        }),
      ],
    })
    expect(allUnstarted?.agentId).toBe('antigravity~u1')

    // Only low-remaining (< 15%) and unknown (null) accounts left: highest known remaining beats unknown.
    const lowVsUnknown = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~unknown',
          name: 'Unknown Quota',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [],
        }),
        candidate({
          id: 'antigravity~low-8',
          name: 'Low 8%',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 92,
              resetsAt: NOW + DAY,
            }),
          ],
        }),
        candidate({
          id: 'antigravity~low-12',
          name: 'Low 12%',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 88,
              resetsAt: NOW + 4 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(lowVsUnknown?.agentId).toBe('antigravity~low-12')
    expect(lowVsUnknown?.remainingPercent).toBe(12)

    // Expired weekly windows do not count as started; active expired 5h does not block healthy started weekly.
    const expiredWindows = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', agyModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'antigravity~expired-weekly',
          name: 'Expired Weekly',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 70,
              resetsAt: NOW - 1_000,
            }),
            planLimit({ window: 'five_hour', usedPercent: 0, resetsAt: null }),
          ],
        }),
        candidate({
          id: 'antigravity~started-after-5h-reset',
          name: 'Started Weekly With Reset 5h',
          config: [modelOption('gemini-4-neon', agyModels)],
          limits: [
            planLimit({
              window: 'five_hour',
              usedPercent: 100,
              state: 'reached',
              resetsAt: NOW - 1_000,
            }),
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 35,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(expiredWindows?.agentId).toBe('antigravity~started-after-5h-reset')
    expect(expiredWindows?.remainingPercent).toBe(65)
  })

  it('recognizes suffixed weekly pool ids and uses the earliest started reset across multiple weekly windows', () => {
    const claudeOpusModels: NonNullable<ConfigOption['choices']> = [
      { value: 'claude-opus-4-6', name: 'Claude Opus 4.6', modelId: 'claude-opus-4-6' },
    ]
    const claudeSelected = selectLimitBackupAccount({
      currentAgentId: 'claude-code',
      sourceConfig: [modelOption('claude-opus-4-6', claudeOpusModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'claude-code~single-later',
          name: 'Single Later',
          config: [modelOption('claude-opus-4-6', claudeOpusModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 20,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
        candidate({
          id: 'claude-code~multi-earlier-opus',
          name: 'Multi Weekly Earlier Opus',
          config: [modelOption('claude-opus-4-6', claudeOpusModels)],
          limits: [
            planLimit({
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 25,
              resetsAt: NOW + 4 * DAY,
            }),
            planLimit({
              window: 'seven_day_opus',
              label: 'Weekly · Opus',
              usedPercent: 30,
              resetsAt: NOW + 2 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(claudeSelected?.agentId).toBe('claude-code~multi-earlier-opus')

    const sparkModels: NonNullable<ConfigOption['choices']> = [
      {
        value: 'gpt-5.3-codex-spark',
        name: 'GPT-5.3 Codex Spark',
        modelId: 'gpt-5.3-codex-spark',
      },
    ]
    const codexSparkSelected = selectLimitBackupAccount({
      currentAgentId: 'codex',
      sourceConfig: [modelOption('gpt-5.3-codex-spark', sparkModels)],
      now: NOW,
      candidates: [
        candidate({
          id: 'codex~unstarted',
          name: 'Spark Unstarted',
          config: [modelOption('gpt-5.3-codex-spark', sparkModels)],
          limits: [
            planLimit({
              window: 'gpt_5_3_codex_spark_seven_day',
              label: 'Weekly · GPT-5.3 Codex Spark',
              usedPercent: 0,
              resetsAt: null,
            }),
          ],
        }),
        candidate({
          id: 'codex~started-spark',
          name: 'Spark Started',
          config: [modelOption('gpt-5.3-codex-spark', sparkModels)],
          limits: [
            planLimit({
              window: 'gpt_5_3_codex_spark_seven_day',
              label: 'Weekly · GPT-5.3 Codex Spark',
              usedPercent: 20,
              resetsAt: NOW + 3 * DAY,
            }),
          ],
        }),
      ],
    })
    expect(codexSparkSelected?.agentId).toBe('codex~started-spark')
    expect(codexSparkSelected?.remainingPercent).toBe(80)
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

  it('ranks verified available-quota personal accounts ahead of unknown-quota Workspace Team accounts and falls back to Team when verified accounts are exhausted (#7411)', () => {
    const geminiOnlyModels: NonNullable<ConfigOption['choices']> = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
    ]
    const allModels: NonNullable<ConfigOption['choices']> = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
      { value: 'claude-opus-4-6', name: 'Claude Opus 4.6', modelId: 'claude-opus-4-6' },
    ]

    const teamEmptyLimits = candidate({
      id: 'antigravity~team-std',
      name: 'Gemini Teams Standard',
      config: [modelOption('gemini-4-neon', geminiOnlyModels)],
      limits: [],
    })
    const teamUnknownPercent = candidate({
      id: 'antigravity~team-info',
      name: 'Gemini Teams Info',
      config: [modelOption('gemini-4-neon', geminiOnlyModels)],
      limits: [
        planLimit({
          window: 'gemini_models_usage',
          label: 'Usage · Gemini Models',
          usedPercent: null,
          resetsAt: null,
          state: 'ok',
        }),
      ],
    })
    const personalUltra99 = candidate({
      id: 'antigravity~ultra',
      name: 'Google AI Ultra',
      config: [modelOption('gemini-4-neon', allModels)],
      limits: [
        planLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 1,
          resetsAt: NOW + 4 * HOUR,
        }),
        planLimit({
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 1,
          resetsAt: NOW + 5 * DAY,
        }),
      ],
    })
    const personalPro5hOnly = candidate({
      id: 'antigravity~pro-5h',
      name: 'Google AI Pro 5h',
      config: [modelOption('gemini-4-neon', allModels)],
      limits: [
        planLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 10,
          resetsAt: NOW + 3 * HOUR,
        }),
      ],
    })
    const personalProLow = candidate({
      id: 'antigravity~pro-low',
      name: 'Google AI Pro Low',
      config: [modelOption('gemini-4-neon', allModels)],
      limits: [
        planLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 92,
          resetsAt: NOW + HOUR,
        }),
      ],
    })
    const personalExhausted = candidate({
      id: 'antigravity~pro-exhausted',
      name: 'Google AI Pro Exhausted',
      config: [modelOption('gemini-4-neon', allModels)],
      limits: [
        planLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 100,
          state: 'reached',
          resetsAt: NOW + 2 * HOUR,
        }),
      ],
    })

    // 1. Even when Workspace Team accounts appear first, verified Ultra (99%) wins.
    const vsUltra = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', allModels)],
      now: NOW,
      candidates: [teamEmptyLimits, teamUnknownPercent, personalUltra99],
    })
    expect(vsUltra?.agentId).toBe('antigravity~ultra')
    expect(vsUltra?.remainingPercent).toBe(99)

    // 2. Verified healthy 5h-only account (90%) also beats unknown-quota Workspace Team accounts.
    const vsPro5h = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', allModels)],
      now: NOW,
      candidates: [teamEmptyLimits, teamUnknownPercent, personalPro5hOnly],
    })
    expect(vsPro5h?.agentId).toBe('antigravity~pro-5h')
    expect(vsPro5h?.remainingPercent).toBe(90)

    // 3. Even a low-remaining verified account (8%) beats unknown-quota Workspace Team accounts.
    const vsProLow = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', allModels)],
      now: NOW,
      candidates: [teamEmptyLimits, teamUnknownPercent, personalProLow],
    })
    expect(vsProLow?.agentId).toBe('antigravity~pro-low')
    expect(vsProLow?.remainingPercent).toBe(8)

    // 4. When all verified accounts are exhausted, fallback still selects the Workspace Team account.
    const fallbackToTeam = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('gemini-4-neon', allModels)],
      now: NOW,
      candidates: [personalExhausted, teamEmptyLimits],
    })
    expect(fallbackToTeam?.agentId).toBe('antigravity~team-std')
    expect(fallbackToTeam?.remainingPercent).toBeNull()

    // 5. Team Standard without Third-Party models is never selected as a backup for Claude models.
    const thirdPartyFallback = selectLimitBackupAccount({
      currentAgentId: 'antigravity',
      sourceConfig: [modelOption('claude-opus-4-6', allModels)],
      now: NOW,
      candidates: [teamEmptyLimits],
    })
    expect(thirdPartyFallback).toBeNull()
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
