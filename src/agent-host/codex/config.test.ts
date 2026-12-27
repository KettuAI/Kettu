import { describe, expect, it } from 'vitest'
import {
  applyOption,
  buildConfig,
  buildModelLevels,
  buildModelSpeeds,
  clampCodexMode,
  codexModeForWorkflowPermission,
  ConfigValueError,
  effortFor,
  FAST_ID,
  fastTier,
  findModel,
  initialServiceTier,
  launchEffortLevels,
  modeFromCodexConfig,
  modeFromPolicy,
  modeOf,
  modelSpeedTiers,
  peerSpeedOptionId,
  resolveCrossSpeedOption,
  resolveServiceTier,
  sandboxPolicyWithAdditionalDirs,
  SERVICE_TIER_ID,
  serviceTierParam,
  sideQuestionSettings,
  STANDARD_SERVICE_TIER,
  suggestionSettings,
  ultrafastTier,
  type Settings,
} from './config'
import type { Model } from './protocol'
import { AgentOptionsStore, parseAgentOptionsFile, type AgentOptionsFile } from '../agent-options'
import { offered, pickedValues, remotePickedValues } from '../started-options'
import type { JsonFile } from '../storage'

const MULTI_TIER_MODEL: Model = {
  id: 'gpt-6.3-ultra',
  displayName: 'gpt-6.3-ultra',
  description: 'Model with both Fast and Ultrafast',
  supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
  defaultReasoningEffort: 'medium',
  serviceTiers: [
    { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
    { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest available responses' },
  ],
  isDefault: true,
}

const FAST_ONLY_MODEL: Model = {
  id: 'gpt-6.1-sol',
  displayName: 'gpt-6.1-sol',
  description: 'Model with only Fast',
  supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
  defaultReasoningEffort: 'medium',
  serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }],
  isDefault: false,
}

const ULTRAFAST_ONLY_MODEL: Model = {
  id: 'gpt-6.3-sprint',
  displayName: 'gpt-6.3-sprint',
  description: 'Model with only Ultrafast',
  supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Quick' }],
  defaultReasoningEffort: 'low',
  serviceTiers: [
    { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest available responses' },
  ],
  isDefault: false,
}

const LEGACY_MULTI_MODEL: Model = {
  id: 'gpt-6.0-legacy',
  displayName: 'gpt-6.0-legacy',
  description: 'Legacy additionalSpeedTiers model',
  supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
  defaultReasoningEffort: 'medium',
  additionalSpeedTiers: ['fast', 'ultrafast'],
  isDefault: false,
}

const CUSTOM_TIER_MODEL: Model = {
  id: 'gpt-6.4-custom',
  displayName: 'gpt-6.4-custom',
  description: 'Model with custom tier',
  supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
  defaultReasoningEffort: 'medium',
  serviceTiers: [
    { id: 'default', name: 'Standard', description: 'Should not duplicate standard' },
    { id: 'priority', name: 'Fast', description: '2x speed' },
    { id: 'priority', name: 'Fast dup', description: 'Duplicate ignored' },
    { id: 'turbo', name: 'Turbo', description: 'Custom tier description' },
  ],
  isDefault: false,
}

const NO_SPEED_MODEL: Model = {
  id: 'gpt-5.6-luna',
  displayName: 'gpt-5.6-luna',
  description: 'No speed tiers',
  supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Quick' }],
  defaultReasoningEffort: 'low',
  serviceTiers: [],
  additionalSpeedTiers: [],
  isDefault: false,
}

const MODELS: Model[] = [
  MULTI_TIER_MODEL,
  FAST_ONLY_MODEL,
  ULTRAFAST_ONLY_MODEL,
  LEGACY_MULTI_MODEL,
  CUSTOM_TIER_MODEL,
  NO_SPEED_MODEL,
]

function baseSettings(model: string, serviceTier: string | null = null): Settings {
  return {
    mode: 'agent',
    collaboration: 'default',
    model,
    effort: 'medium',
    serviceTier,
  }
}

describe('codex speed tiers config', () => {
  it('reads all non-standard speed tiers from serviceTiers and falls back to additionalSpeedTiers', () => {
    expect(modelSpeedTiers(MULTI_TIER_MODEL)).toEqual([
      { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
      { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest available responses' },
    ])
    expect(modelSpeedTiers(CUSTOM_TIER_MODEL)).toEqual([
      { id: 'priority', name: 'Fast', description: '2x speed' },
      { id: 'turbo', name: 'Turbo', description: 'Custom tier description' },
    ])
    expect(modelSpeedTiers(LEGACY_MULTI_MODEL).map((t) => t.id)).toEqual(['fast', 'ultrafast'])
    expect(modelSpeedTiers(NO_SPEED_MODEL)).toEqual([])
    expect(fastTier(MULTI_TIER_MODEL)).toBe('priority')
    expect(ultrafastTier(MULTI_TIER_MODEL)).toBe('ultrafast')
    expect(fastTier(ULTRAFAST_ONLY_MODEL)).toBeNull()
    expect(ultrafastTier(ULTRAFAST_ONLY_MODEL)).toBe('ultrafast')
  })

  it('normalizes fast/priority and ultrafast aliases against advertised tiers', () => {
    expect(resolveServiceTier('fast', MULTI_TIER_MODEL)).toBe('priority')
    expect(resolveServiceTier('PRIORITY', MULTI_TIER_MODEL)).toBe('priority')
    expect(resolveServiceTier('ultrafast', MULTI_TIER_MODEL)).toBe('ultrafast')
    expect(resolveServiceTier('ultra_fast', MULTI_TIER_MODEL)).toBe('ultrafast')
    expect(resolveServiceTier('ultra-fast', MULTI_TIER_MODEL)).toBe('ultrafast')
    expect(resolveServiceTier('default', MULTI_TIER_MODEL)).toBeNull()
    expect(resolveServiceTier('standard', MULTI_TIER_MODEL)).toBeNull()
    expect(resolveServiceTier('ultrafast', FAST_ONLY_MODEL)).toBeNull()
    expect(resolveServiceTier('priority', LEGACY_MULTI_MODEL)).toBe('fast')
    expect(resolveServiceTier('Turbo', CUSTOM_TIER_MODEL)).toBe('turbo')
    expect(initialServiceTier('default', MULTI_TIER_MODEL)).toBeNull()
    expect(initialServiceTier('ultra_fast', MULTI_TIER_MODEL)).toBe('ultrafast')
  })

  it('emits service-tier select for multi-tier and non-fast models, and fast-mode toggle for single-fast models', () => {
    const multi = buildConfig(baseSettings(MULTI_TIER_MODEL.id, 'ultrafast'), MODELS)
    expect(multi.find((o) => o.id === FAST_ID)).toBeUndefined()
    const speedOption = multi.find((o) => o.id === SERVICE_TIER_ID)
    expect(speedOption).toMatchObject({
      id: SERVICE_TIER_ID,
      category: 'model_config',
      type: 'select',
      value: 'ultrafast',
    })
    expect(speedOption?.choices?.map((c) => c.value)).toEqual([
      STANDARD_SERVICE_TIER,
      'priority',
      'ultrafast',
    ])
    expect(speedOption?.choices?.[1]?.description).toBe('2x speed, increased usage')
    expect(speedOption?.choices?.[2]?.description).toBe('Fastest available responses')

    const fastOnly = buildConfig(baseSettings(FAST_ONLY_MODEL.id, 'priority'), MODELS)
    expect(fastOnly.find((o) => o.id === SERVICE_TIER_ID)).toBeUndefined()
    expect(fastOnly.find((o) => o.id === FAST_ID)).toMatchObject({
      id: FAST_ID,
      category: 'model_config',
      type: 'boolean',
      value: true,
    })

    const ultraOnly = buildConfig(baseSettings(ULTRAFAST_ONLY_MODEL.id, null), MODELS)
    expect(ultraOnly.find((o) => o.id === FAST_ID)).toBeUndefined()
    expect(ultraOnly.find((o) => o.id === SERVICE_TIER_ID)?.choices?.map((c) => c.value)).toEqual([
      STANDARD_SERVICE_TIER,
      'ultrafast',
    ])

    const none = buildConfig(baseSettings(NO_SPEED_MODEL.id, 'ultrafast'), MODELS)
    expect(none.find((o) => o.id === FAST_ID)).toBeUndefined()
    expect(none.find((o) => o.id === SERVICE_TIER_ID)).toBeUndefined()
  })

  it('accepts both service-tier and legacy fast-mode in applyOption and rejects unsupported tiers', () => {
    let settings = baseSettings(MULTI_TIER_MODEL.id)
    settings = applyOption(settings, MODELS, SERVICE_TIER_ID, 'ultrafast')
    expect(settings.serviceTier).toBe('ultrafast')
    settings = applyOption(settings, MODELS, SERVICE_TIER_ID, 'fast')
    expect(settings.serviceTier).toBe('priority')
    settings = applyOption(settings, MODELS, SERVICE_TIER_ID, 'default')
    expect(settings.serviceTier).toBeNull()

    // Legacy fast-mode values still work on multi-tier models.
    settings = applyOption(settings, MODELS, FAST_ID, true)
    expect(settings.serviceTier).toBe('priority')
    settings = applyOption(settings, MODELS, FAST_ID, 'off')
    expect(settings.serviceTier).toBeNull()
    settings = applyOption(settings, MODELS, FAST_ID, 'on')
    expect(settings.serviceTier).toBe('priority')

    // Rejects unknown or unsupported tiers.
    expect(() => applyOption(settings, MODELS, SERVICE_TIER_ID, 'warp')).toThrow(ConfigValueError)
    expect(() =>
      applyOption(baseSettings(FAST_ONLY_MODEL.id), MODELS, SERVICE_TIER_ID, 'ultrafast'),
    ).toThrow(ConfigValueError)
    expect(() =>
      applyOption(baseSettings(NO_SPEED_MODEL.id), MODELS, SERVICE_TIER_ID, 'priority'),
    ).toThrow(ConfigValueError)
  })

  it('omits serviceTierParam for models without speed tiers and sends default/exact tier when supported', () => {
    expect(serviceTierParam({ serviceTier: null }, NO_SPEED_MODEL)).toBeUndefined()
    expect(serviceTierParam({ serviceTier: 'priority' }, NO_SPEED_MODEL)).toBeUndefined()
    expect(serviceTierParam({ serviceTier: null }, MULTI_TIER_MODEL)).toBe('default')
    expect(serviceTierParam({ serviceTier: 'fast' }, MULTI_TIER_MODEL)).toBe('priority')
    expect(serviceTierParam({ serviceTier: 'ultrafast' }, MULTI_TIER_MODEL)).toBe('ultrafast')
    // Ultrafast is unsupported on a Fast-only model, so UI displays Off and turns send "default"
    // rather than omitting serviceTier and letting config.toml apply fast silently.
    expect(serviceTierParam({ serviceTier: 'ultrafast' }, FAST_ONLY_MODEL)).toBe('default')
  })

  it('matches models by id or underlying model slug and resolves cross-form speed options', () => {
    const aliased: Model = { ...FAST_ONLY_MODEL, id: 'custom-alias', model: 'gpt-6.1-sol-slug' }
    expect(findModel([aliased], 'gpt-6.1-sol-slug')).toEqual(aliased)
    expect(peerSpeedOptionId(SERVICE_TIER_ID)).toBe(FAST_ID)
    expect(peerSpeedOptionId(FAST_ID)).toBe(SERVICE_TIER_ID)
    expect(peerSpeedOptionId('model')).toBeNull()

    const fastConfig = buildConfig(baseSettings(FAST_ONLY_MODEL.id, null), MODELS)
    expect(resolveCrossSpeedOption(fastConfig, SERVICE_TIER_ID, 'priority')).toMatchObject({
      option: { id: FAST_ID },
      value: true,
    })
    expect(resolveCrossSpeedOption(fastConfig, 'service_tier', 'fast')).toMatchObject({
      option: { id: FAST_ID },
      value: true,
    })
    expect(resolveCrossSpeedOption(fastConfig, 'service_tier', 'priority')).toMatchObject({
      option: { id: FAST_ID },
      value: true,
    })
    expect(resolveCrossSpeedOption(fastConfig, 'service_tier', 'default')).toMatchObject({
      option: { id: FAST_ID },
      value: false,
    })
    expect(resolveCrossSpeedOption(fastConfig, 'service_tier', 'ultrafast')).toBeNull()
    expect(resolveCrossSpeedOption(fastConfig, SERVICE_TIER_ID, 'default')).toMatchObject({
      option: { id: FAST_ID },
      value: false,
    })
    expect(resolveCrossSpeedOption(fastConfig, SERVICE_TIER_ID, 'ultrafast')).toBeNull()

    const multiConfig = buildConfig(baseSettings(MULTI_TIER_MODEL.id, null), MODELS)
    expect(resolveCrossSpeedOption(multiConfig, FAST_ID, true)).toMatchObject({
      option: { id: SERVICE_TIER_ID },
      value: 'priority',
    })
    expect(resolveCrossSpeedOption(multiConfig, FAST_ID, false)).toMatchObject({
      option: { id: SERVICE_TIER_ID },
      value: STANDARD_SERVICE_TIER,
    })
    expect(resolveCrossSpeedOption(multiConfig, 'service_tier', 'fast')).toMatchObject({
      option: { id: SERVICE_TIER_ID },
      value: 'priority',
    })
    expect(resolveCrossSpeedOption(multiConfig, 'service_tier', 'ultrafast')).toMatchObject({
      option: { id: SERVICE_TIER_ID },
      value: 'ultrafast',
    })
    expect(resolveCrossSpeedOption(multiConfig, 'service_tier', 'standard')).toMatchObject({
      option: { id: SERVICE_TIER_ID },
      value: STANDARD_SERVICE_TIER,
    })
  })

  it('attaches modelId to listed and unlisted custom models including slash-delimited names', () => {
    const aliased: Model = { ...FAST_ONLY_MODEL, id: 'custom-alias', model: 'gpt-6.1-sol-slug' }
    const config = buildConfig(baseSettings('group/pro', null), [aliased])
    const modelOption = config.find((o) => o.id === 'model')
    expect(modelOption?.choices).toEqual([
      { value: 'group/pro', name: 'group/pro', modelId: 'group/pro' },
      {
        value: 'custom-alias',
        name: '6.1 Sol',
        modelId: 'gpt-6.1-sol-slug',
        description: FAST_ONLY_MODEL.description,
      },
    ])
  })

  it('derives lightweight suggestion settings with lowest effort and standard tier without mutating parent settings', () => {
    const minimalModel: Model = {
      ...MULTI_TIER_MODEL,
      id: 'gpt-6.4-minimal',
      supportedReasoningEfforts: [
        { reasoningEffort: 'minimal', description: 'Minimal' },
        { reasoningEffort: 'low', description: 'Quick' },
        { reasoningEffort: 'medium', description: 'Balanced' },
        { reasoningEffort: 'high', description: 'Deep' },
      ],
    }
    const lowModel: Model = {
      ...FAST_ONLY_MODEL,
      id: 'gpt-6.4-low',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Quick' },
        { reasoningEffort: 'medium', description: 'Balanced' },
        { reasoningEffort: 'xhigh', description: 'Deepest' },
      ],
    }

    const parent: Settings = {
      mode: 'agent-full-access',
      collaboration: 'plan',
      model: minimalModel.id,
      effort: 'high',
      serviceTier: 'ultrafast',
    }
    const snapshot = { ...parent }

    const derived = suggestionSettings(parent, [minimalModel, lowModel])
    expect(derived).toEqual({
      mode: 'read-only',
      collaboration: 'default',
      model: minimalModel.id,
      effort: 'minimal',
      serviceTier: null,
    })
    expect(parent).toEqual(snapshot)

    const derivedLow = suggestionSettings(
      { ...parent, model: lowModel.id, effort: 'xhigh', serviceTier: 'priority' },
      [minimalModel, lowModel],
    )
    expect(derivedLow).toMatchObject({
      model: lowModel.id,
      effort: 'low',
      serviceTier: null,
      mode: 'read-only',
      collaboration: 'default',
    })

    // Unknown model keeps existing effort intact instead of guessing an unsupported tier.
    const unknown = suggestionSettings(
      { ...parent, model: 'custom/unknown', effort: 'high', serviceTier: 'priority' },
      [minimalModel],
    )
    expect(unknown).toMatchObject({
      model: 'custom/unknown',
      effort: 'high',
      serviceTier: null,
      mode: 'read-only',
    })
  })

  it('pre-computes per-model levels and speed options across fast-only, multi-tier, and no-speed models', () => {
    const levels = buildModelLevels(MODELS)
    expect(levels[MULTI_TIER_MODEL.id]?.choices?.map((c) => c.value)).toEqual(['medium'])
    expect(levels[ULTRAFAST_ONLY_MODEL.id]?.choices?.map((c) => c.value)).toEqual(['low'])

    const speeds = buildModelSpeeds(MODELS)
    expect(speeds[FAST_ONLY_MODEL.id]).toMatchObject({
      id: FAST_ID,
      type: 'boolean',
      value: false,
    })
    expect(speeds[MULTI_TIER_MODEL.id]).toMatchObject({
      id: SERVICE_TIER_ID,
      type: 'select',
      value: STANDARD_SERVICE_TIER,
    })
    expect(speeds[MULTI_TIER_MODEL.id]?.choices?.map((c) => c.value)).toEqual([
      STANDARD_SERVICE_TIER,
      'priority',
      'ultrafast',
    ])
    expect(speeds[ULTRAFAST_ONLY_MODEL.id]?.choices?.map((c) => c.value)).toEqual([
      STANDARD_SERVICE_TIER,
      'ultrafast',
    ])
    expect(speeds[NO_SPEED_MODEL.id]).toBeNull()

    // Non-standard default serviceTier (e.g. config.toml service_tier = "priority") propagates to
    // every compatible model in buildModelSpeeds without marking incompatible models.
    const prioritySpeeds = buildModelSpeeds(MODELS, 'priority')
    expect(prioritySpeeds[FAST_ONLY_MODEL.id]).toMatchObject({
      id: FAST_ID,
      type: 'boolean',
      value: true,
    })
    expect(prioritySpeeds[MULTI_TIER_MODEL.id]).toMatchObject({
      id: SERVICE_TIER_ID,
      type: 'select',
      value: 'priority',
    })
    expect(prioritySpeeds[ULTRAFAST_ONLY_MODEL.id]).toMatchObject({
      id: SERVICE_TIER_ID,
      type: 'select',
      value: STANDARD_SERVICE_TIER,
    })
    expect(prioritySpeeds[NO_SPEED_MODEL.id]).toBeNull()
  })

  it('caches per-model speeds and noSpeeds in AgentOptionsStore and resolves per-model serviceTier in pickedValues', () => {
    let saved: AgentOptionsFile | null = null
    const file = {
      load: async () => ({ version: 1 as const, agents: {} }),
      save: (data: AgentOptionsFile) => {
        saved = data
      },
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>

    const store = new AgentOptionsStore({
      file,
      changed: () => {},
      now: () => 1_700_000_000_000,
    })

    // Default active model is Fast-only (fast-mode boolean), while catalog also includes a
    // Fast+Ultrafast model and a no-speed model.
    const defaultConfig = buildConfig(baseSettings(FAST_ONLY_MODEL.id), MODELS)
    store.started(
      'codex',
      defaultConfig,
      '/repo',
      buildModelLevels(MODELS),
      buildModelSpeeds(MODELS),
    )

    const entry = store.get('codex')
    expect(entry?.speeds?.[FAST_ONLY_MODEL.id]?.id).toBe(FAST_ID)
    expect(entry?.speeds?.[MULTI_TIER_MODEL.id]?.id).toBe(SERVICE_TIER_ID)
    expect(entry?.noSpeeds).toEqual([NO_SPEED_MODEL.id])

    // Persisted file round-trips speeds and noSpeeds cleanly.
    expect(saved).not.toBeNull()
    const parsed = parseAgentOptionsFile(saved! as unknown as Record<string, unknown>)
    expect(typeof parsed).toBe('object')
    const restored = (parsed as AgentOptionsFile).agents.codex
    expect(restored?.speeds?.[MULTI_TIER_MODEL.id]?.choices?.map((c) => c.value)).toEqual([
      STANDARD_SERVICE_TIER,
      'priority',
      'ultrafast',
    ])
    expect(restored?.noSpeeds).toEqual([NO_SPEED_MODEL.id])

    // start_session targeting MULTI_TIER_MODEL can select ultrafast even though default model is Fast-only.
    const multiStart = pickedValues(
      entry,
      {},
      { model: MULTI_TIER_MODEL.id, serviceTier: 'ultrafast' },
      { id: 'codex', name: 'Codex' },
    )
    expect(multiStart).toEqual({
      values: {
        model: MULTI_TIER_MODEL.id,
        'service-tier': 'ultrafast',
      },
    })

    // start_session targeting NO_SPEED_MODEL rejects serviceTier cleanly.
    const noSpeedStart = pickedValues(
      entry,
      {},
      { model: NO_SPEED_MODEL.id, serviceTier: 'fast' },
      { id: 'codex', name: 'Codex' },
    )
    expect('error' in noSpeedStart).toBe(true)
  })

  it('exposes and applies custom effort levels for third-party provider models absent from Codex catalog', () => {
    const customLevels = ['low', 'medium', 'high', 'xhigh', 'max']
    const settings: Settings = {
      mode: 'agent',
      collaboration: 'default',
      model: 'gpt-6.2-custom-provider',
      effort: 'high',
      serviceTier: null,
    }
    const config = buildConfig(settings, MODELS, customLevels)
    const effortOpt = config.find((o) => o.category === 'thought_level')
    expect(effortOpt?.id).toBe('reasoning_effort')
    expect(effortOpt?.value).toBe('high')
    expect(effortOpt?.choices?.map((c) => c.value)).toEqual(customLevels)

    const updated = applyOption(settings, MODELS, 'reasoning_effort', 'max', customLevels)
    expect(updated.effort).toBe('max')

    expect(() => applyOption(settings, MODELS, 'reasoning_effort', 'ultra', customLevels)).toThrow()

    // Explicit empty custom levels (e.g. non-reasoning provider model) omits thought_level.
    const noEffortConfig = buildConfig(settings, MODELS, [])
    expect(noEffortConfig.find((o) => o.category === 'thought_level')).toBeUndefined()
  })

  it('falls back to customEffortLevels when a catalog entry only advertises none effort on a custom provider', () => {
    const noneOnlyModel: Model = {
      id: 'gpt-6.3-astra',
      model: 'gpt-6.3-astra',
      displayName: 'gpt-6.3-astra',
      description: 'Custom relay model with placeholder effort',
      hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'none', description: 'None' }],
      defaultReasoningEffort: 'none',
      isDefault: false,
    }
    const catalog = [...MODELS, noneOnlyModel]
    const customLevels = ['low', 'medium', 'high', 'xhigh']
    const settings: Settings = {
      mode: 'agent',
      collaboration: 'default',
      model: 'gpt-6.3-astra',
      effort: 'high',
      serviceTier: null,
    }

    expect(effortFor(noneOnlyModel, 'high', customLevels)).toBe('high')
    const config = buildConfig(settings, catalog, customLevels)
    const effortOpt = config.find((o) => o.category === 'thought_level')
    expect(effortOpt?.value).toBe('high')
    expect(effortOpt?.choices?.map((c) => c.value)).toEqual(customLevels)

    const updated = applyOption(settings, catalog, 'reasoning_effort', 'xhigh', customLevels)
    expect(updated.effort).toBe('xhigh')

    // Explicit empty custom levels (reasoning: false) still disable effort even for a listed model.
    expect(effortFor(MODELS[0], 'high', [])).toBeNull()
    expect(
      buildConfig({ ...settings, model: MODELS[0]!.id }, catalog, []).find(
        (o) => o.category === 'thought_level',
      ),
    ).toBeUndefined()
    expect(() =>
      applyOption({ ...settings, model: MODELS[0]!.id }, catalog, 'reasoning_effort', 'high', []),
    ).toThrow()

    // Official built-in models (customEffortLevels omitted) keep their catalog efforts unchanged.
    const officialConfig = buildConfig(
      { ...settings, model: noneOnlyModel.id, effort: 'none' },
      catalog,
    )
    expect(
      officialConfig.find((o) => o.category === 'thought_level')?.choices?.map((c) => c.value),
    ).toEqual(['none'])
  })

  it('offers the levels the user set for a model of a provider over the ones Codex lists', () => {
    const listed = MODELS[0]!
    const settings: Settings = {
      mode: 'agent',
      collaboration: 'default',
      model: listed.id,
      effort: 'low',
      serviceTier: null,
    }
    const set = ['low', 'max', 'ultra']
    const config = buildConfig(settings, MODELS, set)
    expect(
      config.find((o) => o.category === 'thought_level')?.choices?.map((c) => c.value),
    ).toEqual(set)
    expect(applyOption(settings, MODELS, 'reasoning_effort', 'ultra', set).effort).toBe('ultra')
  })

  it("adds Codex's own modes to the levels a provider lists, not to the user's (#11973)", () => {
    const own = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
    const astra: Model = {
      ...MODELS[0]!,
      id: 'gpt-6.3-astra',
      model: 'gpt-6.3-astra',
      supportedReasoningEfforts: own.map((level) => ({ reasoningEffort: level, description: '' })),
    }
    const levels = (effortLevels: string[], model = astra.id, listedLevels = true) =>
      launchEffortLevels(
        {
          effortLevels,
          codexThreadConfig: { modelProvider: 'kettu_p', model, config: {}, listedLevels },
        },
        [...MODELS, astra],
      )
    expect(levels(['low', 'high', 'max'])).toEqual(['low', 'high', 'max', 'ultra', 'persistent'])
    expect(levels(own)).toEqual(own)
    // They stand above max, Codex has them for its own models only, and the user's list is final.
    expect(levels(['low', 'high'])).toEqual(['low', 'high'])
    expect(levels(['low', 'max'], 'glm-5.4')).toEqual(['low', 'max'])
    expect(levels(['low', 'max'], astra.id, false)).toEqual(['low', 'max'])
    expect(launchEffortLevels(undefined, [astra])).toBeUndefined()
  })

  it('respects customEffortLevels in suggestionSettings and sideQuestionSettings (#7680)', () => {
    const base: Settings = {
      mode: 'agent',
      collaboration: 'default',
      model: 'deepseek-chat',
      effort: 'high',
      serviceTier: 'priority',
    }

    expect(suggestionSettings(base, MODELS, ['minimal', 'low', 'medium'])).toEqual({
      mode: 'read-only',
      collaboration: 'default',
      model: 'deepseek-chat',
      effort: 'minimal',
      serviceTier: null,
    })
    expect(suggestionSettings(base, MODELS, [])).toEqual({
      mode: 'read-only',
      collaboration: 'default',
      model: 'deepseek-chat',
      effort: null,
      serviceTier: null,
    })

    expect(
      sideQuestionSettings(base, MODELS, { model: 'deepseek-chat', effort: 'xhigh', fast: false }, [
        'low',
        'medium',
      ]),
    ).toEqual({
      mode: 'read-only',
      collaboration: 'default',
      model: 'deepseek-chat',
      effort: 'medium',
      serviceTier: null,
    })
    expect(
      sideQuestionSettings(
        base,
        MODELS,
        { model: 'deepseek-chat', effort: 'high', fast: false },
        [],
      ),
    ).toEqual({
      mode: 'read-only',
      collaboration: 'default',
      model: 'deepseek-chat',
      effort: null,
      serviceTier: null,
    })
  })

  it('forces read-only mode and default collaboration in sideQuestionSettings regardless of parent settings (#12164)', () => {
    for (const parentMode of [
      'agent-full-access',
      'agent',
      'workspace-write',
      'danger-full-access-ask',
    ] as const) {
      const parent: Settings = {
        mode: parentMode,
        collaboration: 'plan',
        model: MODELS[0]!.id,
        effort: 'high',
        serviceTier: 'priority',
      }
      const snapshot = { ...parent }
      expect(sideQuestionSettings(parent, MODELS, {})).toEqual({
        mode: 'read-only',
        collaboration: 'default',
        model: MODELS[0]!.id,
        effort: 'high',
        serviceTier: 'priority',
      })
      expect(parent).toEqual(snapshot)
    }
  })
})

describe('Codex permission mode mapping and sandbox helpers (#7378, #8544)', () => {
  it('maps every sandbox_mode x approval_policy combination in modeFromPolicy accurately', () => {
    const readOnly = { type: 'readOnly' as const, networkAccess: false }
    const workspaceWrite = {
      type: 'workspaceWrite' as const,
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    }
    const dangerFullAccess = { type: 'dangerFullAccess' as const }
    const externalSandbox = { type: 'externalSandbox' as const, networkAccess: 'enabled' }
    const granularApproval = {
      granular: {
        sandbox_approval: true,
        rules: true,
        skill_approval: false,
        request_permissions: true,
        mcp_elicitations: true,
      },
    }

    // 1. read-only x (untrusted, on-failure, on-request, never, granular) -> read-only
    for (const approvalPolicy of [
      'untrusted',
      'on-failure',
      'on-request',
      'never',
      granularApproval,
    ] as const) {
      for (const approvalsReviewer of ['user', 'auto_review', 'guardian_subagent'] as const) {
        expect(modeFromPolicy({ approvalPolicy, approvalsReviewer, sandbox: readOnly })).toBe(
          'read-only',
        )
      }
    }

    // 2. workspace-write x (untrusted, on-failure, on-request, granular) -> workspace-write for user, agent for auto reviewers;
    //    workspace-write x never -> agent for all reviewers.
    for (const approvalPolicy of [
      'untrusted',
      'on-failure',
      'on-request',
      granularApproval,
    ] as const) {
      expect(
        modeFromPolicy({ approvalPolicy, approvalsReviewer: 'user', sandbox: workspaceWrite }),
      ).toBe('workspace-write')
      expect(
        modeFromPolicy({
          approvalPolicy,
          approvalsReviewer: 'auto_review',
          sandbox: workspaceWrite,
        }),
      ).toBe('agent')
      expect(
        modeFromPolicy({
          approvalPolicy,
          approvalsReviewer: 'guardian_subagent',
          sandbox: workspaceWrite,
        }),
      ).toBe('agent')
    }
    for (const approvalsReviewer of ['user', 'auto_review', 'guardian_subagent'] as const) {
      expect(
        modeFromPolicy({
          approvalPolicy: 'never',
          approvalsReviewer,
          sandbox: workspaceWrite,
        }),
      ).toBe('agent')
    }

    // 3. danger-full-access / externalSandbox:
    //    never -> agent-full-access;
    //    untrusted / on-failure / on-request / granular -> danger-full-access-ask (NEVER workspace-write!).
    for (const sandbox of [dangerFullAccess, externalSandbox] as const) {
      for (const approvalsReviewer of ['user', 'auto_review', 'guardian_subagent'] as const) {
        expect(modeFromPolicy({ approvalPolicy: 'never', approvalsReviewer, sandbox })).toBe(
          'agent-full-access',
        )
        for (const approvalPolicy of [
          'untrusted',
          'on-failure',
          'on-request',
          granularApproval,
        ] as const) {
          expect(modeFromPolicy({ approvalPolicy, approvalsReviewer, sandbox })).toBe(
            'danger-full-access-ask',
          )
        }
      }
    }
  })

  it('maps every sandbox_mode x approval_policy combination in modeFromCodexConfig and active profiles', () => {
    expect(modeFromCodexConfig(null)).toBe('agent')
    expect(modeFromCodexConfig({})).toBe('agent')

    // 1. read-only x (untrusted, on-failure, on-request, never, omitted) -> read-only
    for (const approval_policy of ['untrusted', 'on-failure', 'on-request', 'never', undefined]) {
      expect(
        modeFromCodexConfig({
          sandbox_mode: 'read-only',
          ...(approval_policy !== undefined ? { approval_policy } : {}),
        }),
      ).toBe('read-only')
    }

    // 2. workspace-write x (untrusted, on-failure, on-request, omitted, object) -> workspace-write
    //    when reviewer is user or omitted, agent when auto_review/guardian_subagent;
    //    workspace-write x never -> agent.
    for (const approval_policy of [
      'untrusted',
      'on-failure',
      'on-request',
      { reject: { rules: true } },
      undefined,
    ]) {
      expect(
        modeFromCodexConfig({
          sandbox_mode: 'workspace-write',
          ...(approval_policy !== undefined ? { approval_policy } : {}),
        }),
      ).toBe('workspace-write')
      expect(
        modeFromCodexConfig({
          sandbox_mode: 'workspace-write',
          approvals_reviewer: 'user',
          ...(approval_policy !== undefined ? { approval_policy } : {}),
        }),
      ).toBe('workspace-write')
      expect(
        modeFromCodexConfig({
          sandbox_mode: 'workspace-write',
          approvals_reviewer: 'auto_review',
          ...(approval_policy !== undefined ? { approval_policy } : {}),
        }),
      ).toBe('agent')
      expect(
        modeFromCodexConfig({
          sandbox_mode: 'workspace-write',
          approvals_reviewer: 'guardian_subagent',
          ...(approval_policy !== undefined ? { approval_policy } : {}),
        }),
      ).toBe('agent')
    }
    expect(
      modeFromCodexConfig({
        sandbox_mode: 'workspace-write',
        approval_policy: 'never',
        approvals_reviewer: 'user',
      }),
    ).toBe('agent')

    // 3. danger-full-access x (untrusted, on-failure, on-request, omitted, object) -> danger-full-access-ask;
    //    danger-full-access x never -> agent-full-access.
    for (const approval_policy of [
      'untrusted',
      'on-failure',
      'on-request',
      { reject: { rules: true } },
      undefined,
    ]) {
      for (const approvals_reviewer of [undefined, 'user', 'auto_review', 'guardian_subagent']) {
        expect(
          modeFromCodexConfig({
            sandbox_mode: 'danger-full-access',
            ...(approval_policy !== undefined ? { approval_policy } : {}),
            ...(approvals_reviewer !== undefined ? { approvals_reviewer } : {}),
          }),
        ).toBe('danger-full-access-ask')
      }
    }
    for (const approvals_reviewer of [undefined, 'user', 'auto_review', 'guardian_subagent']) {
      expect(
        modeFromCodexConfig({
          sandbox_mode: 'danger-full-access',
          approval_policy: 'never',
          ...(approvals_reviewer !== undefined ? { approvals_reviewer } : {}),
        }),
      ).toBe('agent-full-access')
    }

    // 4. Active profile overrides top-level sandbox_mode / approval_policy.
    expect(
      modeFromCodexConfig({
        sandbox_mode: 'read-only',
        profile: 'yolo',
        profiles: {
          yolo: {
            sandbox_mode: 'danger-full-access',
            approval_policy: 'never',
          },
        },
      }),
    ).toBe('agent-full-access')
    expect(
      modeFromCodexConfig({
        sandbox_mode: 'read-only',
        profile: 'full-ask',
        profiles: {
          'full-ask': {
            sandbox_mode: 'danger-full-access',
            approval_policy: 'on-request',
          },
        },
      }),
    ).toBe('danger-full-access-ask')
  })

  it('exposes danger-full-access-ask choice with accurate label only when active and supports modeOf/applyOption', () => {
    expect(modeOf('danger-full-access-ask')).toEqual({
      id: 'danger-full-access-ask',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: { type: 'dangerFullAccess' },
    })

    const standardConfig = buildConfig(baseSettings(MULTI_TIER_MODEL.id), MODELS)
    const standardMode = standardConfig.find((o) => o.id === 'mode')
    expect(standardMode?.choices?.map((c) => c.value)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'agent-full-access',
    ])

    const askSettings: Settings = {
      ...baseSettings(MULTI_TIER_MODEL.id),
      mode: 'danger-full-access-ask',
    }
    const askConfig = buildConfig(askSettings, MODELS)
    const askMode = askConfig.find((o) => o.id === 'mode')
    expect(askMode?.value).toBe('danger-full-access-ask')
    expect(askMode?.choices?.map((c) => c.value)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'danger-full-access-ask',
      'agent-full-access',
    ])
    const askChoice = askMode?.choices?.find((c) => c.value === 'danger-full-access-ask')
    expect(askChoice?.name).toBe('Full access (on request)')
    expect(askChoice?.description).toBe('Any file or network; ask when approval is needed')

    const switched = applyOption(askSettings, MODELS, 'mode', 'workspace-write')
    expect(switched.mode).toBe('workspace-write')
    expect(
      buildConfig(switched, MODELS)
        .find((o) => o.id === 'mode')
        ?.choices?.map((c) => c.value),
    ).toEqual(['read-only', 'workspace-write', 'agent', 'agent-full-access'])
  })

  it('clamps Codex modes against enforced workflow permission ceilings', () => {
    expect(codexModeForWorkflowPermission('ask')).toBe('read-only')
    expect(codexModeForWorkflowPermission('accept-edits')).toBe('workspace-write')
    expect(codexModeForWorkflowPermission('auto')).toBe('agent')
    expect(codexModeForWorkflowPermission('full-access')).toBe('agent-full-access')
    expect(codexModeForWorkflowPermission(undefined)).toBe('read-only')

    expect(clampCodexMode('agent-full-access', 'read-only')).toBe('read-only')
    expect(clampCodexMode('agent-full-access', 'workspace-write')).toBe('workspace-write')
    expect(clampCodexMode('agent-full-access', 'agent')).toBe('agent')
    expect(clampCodexMode('danger-full-access-ask', 'read-only')).toBe('read-only')
    expect(clampCodexMode('danger-full-access-ask', 'workspace-write')).toBe('workspace-write')
    expect(clampCodexMode('danger-full-access-ask', 'agent')).toBe('agent')
    expect(clampCodexMode('danger-full-access-ask', 'agent-full-access')).toBe(
      'danger-full-access-ask',
    )
    expect(clampCodexMode('agent-full-access', 'danger-full-access-ask')).toBe(
      'danger-full-access-ask',
    )
    expect(clampCodexMode('read-only', 'agent')).toBe('read-only')
    expect(clampCodexMode('workspace-write', 'agent-full-access')).toBe('workspace-write')
  })

  it('augments native workspaceWrite sandboxes with additionalDirectories while preserving local flags', () => {
    expect(
      sandboxPolicyWithAdditionalDirs(
        {
          type: 'workspaceWrite',
          writableRoots: ['/a'],
          networkAccess: true,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: false,
        },
        ['/a', '/b', '/b'],
      ),
    ).toEqual({
      type: 'workspaceWrite',
      writableRoots: ['/a', '/b'],
      networkAccess: true,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: false,
    })

    expect(
      sandboxPolicyWithAdditionalDirs(
        {
          type: 'workspaceWrite',
          writableRoots: ['/a'],
          networkAccess: true,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
        ['/a'],
      ),
    ).toBeNull()
    expect(sandboxPolicyWithAdditionalDirs({ type: 'dangerFullAccess' }, ['/b'])).toBeNull()
    expect(
      sandboxPolicyWithAdditionalDirs({ type: 'readOnly', networkAccess: false }, ['/b']),
    ).toBeNull()
    expect(
      sandboxPolicyWithAdditionalDirs(
        {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
        [],
      ),
    ).toBeNull()
  })

  it('exposes per-model serviceTiers in offered() and remotePickedValues() when default model lacks Fast (#12284)', () => {
    const store = new AgentOptionsStore({
      file: {
        load: async () => ({ version: 1 as const, agents: {} }),
        save: () => {},
        flush: async () => {},
      } as unknown as JsonFile<AgentOptionsFile>,
      changed: () => {},
      now: () => 1_700_000_000_000,
    })

    // Default model has no speed tiers, while other models in the catalog declare Fast / Ultrafast.
    const defaultConfig = buildConfig(baseSettings(NO_SPEED_MODEL.id), MODELS)
    store.started(
      'codex',
      defaultConfig,
      '/repo',
      buildModelLevels(MODELS),
      buildModelSpeeds(MODELS),
    )

    const offer = offered(store.get('codex'))
    expect(offer.serviceTiers?.map((t) => t.id)).toContain('fast')
    const noSpeedModel = offer.models?.find((m) => m.id === NO_SPEED_MODEL.id)
    const fastModel = offer.models?.find((m) => m.id === FAST_ONLY_MODEL.id)
    const multiModel = offer.models?.find((m) => m.id === MULTI_TIER_MODEL.id)
    expect(noSpeedModel?.serviceTiers).toBeUndefined()
    expect(fastModel?.serviceTiers?.map((t) => t.id)).toEqual(['standard', 'fast'])
    expect(multiModel?.serviceTiers?.map((t) => t.id)).toEqual([
      STANDARD_SERVICE_TIER,
      'priority',
      'ultrafast',
    ])

    const catalogEntry = {
      id: 'codex' as const,
      name: 'Codex',
      models: offer.models,
      efforts: offer.efforts,
      serviceTiers: offer.serviceTiers,
    }
    expect(
      remotePickedValues(catalogEntry, { model: FAST_ONLY_MODEL.id, serviceTier: 'fast' }, 'Desk'),
    ).toEqual({
      options: { model: FAST_ONLY_MODEL.id, service_tier: 'fast' },
    })
    expect(
      remotePickedValues(
        catalogEntry,
        { model: MULTI_TIER_MODEL.id, serviceTier: 'ultrafast' },
        'Desk',
      ),
    ).toEqual({
      options: { model: MULTI_TIER_MODEL.id, service_tier: 'ultrafast' },
    })
    expect(
      remotePickedValues(catalogEntry, { model: NO_SPEED_MODEL.id, serviceTier: 'fast' }, 'Desk'),
    ).toEqual({
      error: `Codex's model ${NO_SPEED_MODEL.id} on "Desk" offers no choice of service_tier. Leave service_tier out.`,
    })
  })
})
