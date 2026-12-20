// Core storage invariants for AgentOptionsStore: preserving cached model catalogs against
// degraded Antigravity mode-only configs emitted during transient network failures.

import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import {
  agentOptionsFile,
  AgentOptionsStore,
  mergeStartValues,
  preValidateStartValues,
  wantedStartOptions,
} from './agent-options'
import { lostValues } from './config-notice'
import { tempFolder } from './testing/temp'

const MODE_OPTION: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'default',
  choices: [
    { value: 'default', name: 'Default' },
    { value: 'auto', name: 'Auto' },
  ],
}

const AGY_MODEL_OPTION: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  value: 'gemini-4-neon',
  choices: [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  ],
}

const AGY_EFFORT_OPTION: ConfigOption = {
  id: 'thought_level',
  name: 'Reasoning',
  category: 'thought_level',
  type: 'select',
  value: 'high',
  choices: [
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
}

describe('AgentOptionsStore degraded Antigravity config guard (#6524)', () => {
  it('preserves cached Antigravity models, pins, recents, and remembered choices when started receives degraded configs', async () => {
    const root = await tempFolder('kettu-agent-options-guard-')
    let changedCalls = 0
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {
        changedCalls++
      },
    })

    const initialConfig = [MODE_OPTION, AGY_MODEL_OPTION, AGY_EFFORT_OPTION]
    store.started('antigravity', initialConfig, '/repo')
    store.chose('antigravity', AGY_MODEL_OPTION, 'gemini-4-neon', initialConfig)
    store.pin('antigravity', 'gemini-4-neon', true)
    const callsAfterSeed = changedCalls

    // 1. Mode-only config (missing model option during loadCodeAssist EOF) must not wipe cache.
    expect(store.started('antigravity', [MODE_OPTION], '/repo')).toEqual([])
    expect(changedCalls).toBe(callsAfterSeed)

    // 2. Empty model choice list must not wipe cache.
    const emptyModelChoices: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [],
    }
    expect(store.started('antigravity', [MODE_OPTION, emptyModelChoices], '/repo')).toEqual([])
    expect(changedCalls).toBe(callsAfterSeed)

    // 3. Invalid placeholder model with no valid fallback choice must not wipe cache.
    const placeholderOnly: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'MODEL_PLACEHOLDER_M999',
      choices: [{ value: 'MODEL_PLACEHOLDER_M999', name: 'Placeholder' }],
    }
    expect(store.started('antigravity', [MODE_OPTION, placeholderOnly], '/repo')).toEqual([])
    expect(changedCalls).toBe(callsAfterSeed)

    const preserved = store.get('antigravity')
    expect(preserved?.config.find((o) => o.category === 'model')?.choices).toEqual(
      AGY_MODEL_OPTION.choices,
    )
    expect(preserved?.pinned).toEqual(['gemini-4-neon'])
    expect(preserved?.recent).toEqual(['gemini-4-neon'])
    expect(store.rememberedOf('antigravity')).toEqual({ model: 'gemini-4-neon' })

    // 4. Once a healthy model list returns, started updates the cache normally.
    const refreshedModel: ConfigOption = {
      ...AGY_MODEL_OPTION,
      choices: [
        ...AGY_MODEL_OPTION.choices!,
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    }
    store.started('antigravity', [MODE_OPTION, refreshedModel, AGY_EFFORT_OPTION], '/repo')
    expect(changedCalls).toBe(callsAfterSeed + 1)
    expect(
      store.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toHaveLength(3)
  })

  it('guards added Antigravity accounts (antigravity~*) identically while leaving non-Antigravity agents unchanged', async () => {
    const root = await tempFolder('kettu-agent-options-added-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })

    store.started('antigravity~work', [MODE_OPTION, AGY_MODEL_OPTION], '/repo')
    store.started('antigravity~work', [MODE_OPTION], '/repo')
    expect(
      store.get('antigravity~work')?.config.find((o) => o.category === 'model')?.choices,
    ).toEqual(AGY_MODEL_OPTION.choices)

    // Non-Antigravity agents keep normal started() replacement semantics.
    store.started('codex', [MODE_OPTION, AGY_MODEL_OPTION], '/repo')
    store.started('codex', [MODE_OPTION], '/repo')
    expect(store.get('codex')?.config).toEqual([MODE_OPTION])
  })

  it('preserves multi-model Antigravity catalogs against transient single-model Hydrogen fallback in started() and opened() while allowing explicit shrink (#6339)', async () => {
    const root = await tempFolder('kettu-agent-options-shrink-')
    let changedCalls = 0
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {
        changedCalls++
      },
    })

    const fullModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    }
    const hydrogenOnly: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-hydrogen',
      choices: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
    }

    store.started('antigravity', [MODE_OPTION, fullModels, AGY_EFFORT_OPTION], '/repo')
    store.pin('antigravity', 'claude-opus-5-5', true)
    const callsAfterSeed = changedCalls

    // 1. Transient Hydrogen-only started() or opened() must NOT overwrite the full catalog.
    expect(store.started('antigravity', [MODE_OPTION, hydrogenOnly], '/repo')).toEqual([])
    store.opened('antigravity', [MODE_OPTION, hydrogenOnly])
    store.opened('antigravity', [MODE_OPTION])
    expect(changedCalls).toBe(callsAfterSeed)
    expect(store.get('antigravity')?.config.find((o) => o.category === 'model')?.choices).toEqual(
      fullModels.choices,
    )
    expect(store.get('antigravity')?.pinned).toEqual(['claude-opus-5-5'])

    // 2. Explicit allowAgyShrink (account switch or confirmed plan downgrade) updates cleanly.
    store.started('antigravity', [MODE_OPTION, hydrogenOnly], '/repo', undefined, undefined, {
      allowAgyShrink: true,
    })
    expect(changedCalls).toBe(callsAfterSeed + 1)
    expect(store.get('antigravity')?.config.find((o) => o.category === 'model')?.choices).toEqual(
      hydrogenOnly.choices,
    )

    // 3. Subsequent upgrade from Hydrogen-only back to full catalog replaces immediately.
    store.started('antigravity', [MODE_OPTION, fullModels, AGY_EFFORT_OPTION], '/repo')
    expect(changedCalls).toBe(callsAfterSeed + 2)
    expect(store.get('antigravity')?.config.find((o) => o.category === 'model')?.choices).toEqual(
      fullModels.choices,
    )
  })

  it('preserves cached CodeBuddy models against degraded model-less started() and opened() updates (#6241)', async () => {
    const root = await tempFolder('kettu-codebuddy-options-')
    let changedCalls = 0
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {
        changedCalls++
      },
    })

    const codebuddyModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'default-model',
      choices: [
        { value: 'default-model', name: 'Auto' },
        { value: 'fast-model', name: 'Fast' },
      ],
    }
    const emptyModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: '',
      choices: [],
    }

    store.started('codebuddy', [MODE_OPTION, codebuddyModels], '/repo')
    const callsAfterSeed = changedCalls

    expect(store.started('codebuddy', [MODE_OPTION, emptyModels], '/repo')).toEqual([])
    expect(store.started('codebuddy', [MODE_OPTION], '/repo')).toEqual([])
    store.opened('codebuddy', [MODE_OPTION, emptyModels])
    store.opened('codebuddy', [MODE_OPTION])

    expect(changedCalls).toBe(callsAfterSeed)
    expect(store.get('codebuddy')?.config.find((o) => o.category === 'model')?.choices).toEqual(
      codebuddyModels.choices,
    )
  })

  it('preserves cached Devin models against empty-choice started() and opened() updates (#6684)', async () => {
    const root = await tempFolder('kettu-devin-options-')
    let changedCalls = 0
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {
        changedCalls++
      },
    })

    const devinModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'swe-2-1-max',
      choices: [
        { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
        { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
      ],
    }
    const emptyModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: '',
      choices: [],
    }

    store.started('devin', [MODE_OPTION, devinModels], '/repo')
    const callsAfterSeed = changedCalls

    expect(store.started('devin', [MODE_OPTION, emptyModels], '/repo')).toEqual([])
    expect(store.started('devin', [MODE_OPTION], '/repo')).toEqual([])
    store.opened('devin', [MODE_OPTION, emptyModels])
    store.opened('devin', [MODE_OPTION])

    expect(changedCalls).toBe(callsAfterSeed)
    expect(store.get('devin')?.config.find((o) => o.category === 'model')?.choices).toEqual(
      devinModels.choices,
    )
  })
})

describe('start option normalization, wanted deduplication, and pre-start validation (#6624)', () => {
  const claudeModel: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'opus',
    choices: [
      { value: 'default', name: 'Default', shownAs: 'opus' },
      { value: 'opus', name: 'Opus' },
      { value: 'haiku', name: 'Haiku' },
    ],
  }
  const claudeEffort: ConfigOption = {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    value: 'high',
    choices: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Xhigh' },
    ],
  }
  const claudeNarrowEffort: ConfigOption = {
    ...claudeEffort,
    choices: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  }

  it('deduplicates remembered option ids against explicit category aliases in mergeStartValues', () => {
    // Remembered real id `effort` is evicted when an explicit `thought_level` overrides it.
    expect(
      mergeStartValues(
        [MODE_OPTION, claudeModel, claudeEffort],
        { model: 'opus', effort: 'high' },
        { model: 'opus', thought_level: 'xhigh' },
      ),
    ).toEqual({ model: 'opus', thought_level: 'xhigh' })

    // Works even with an empty cache (cold host) and in reverse (thought_level -> reasoning_effort).
    expect(mergeStartValues([], { thought_level: 'high' }, { reasoning_effort: 'xhigh' })).toEqual({
      reasoning_effort: 'xhigh',
    })

    // Preserves non-thought_level boolean `thinking` alongside `effort` / `thought_level`.
    const cursorThinking: ConfigOption = {
      id: 'thinking',
      name: 'Thinking',
      category: 'other',
      type: 'boolean',
      value: true,
    }
    expect(
      mergeStartValues(
        [claudeEffort, cursorThinking],
        { thinking: true, effort: 'high' },
        { thought_level: 'xhigh' },
      ),
    ).toEqual({ thinking: true, thought_level: 'xhigh' })

    // Deduplicates mode aliases (`__mode` vs `mode`) and Codex peer speed options.
    expect(
      mergeStartValues(
        [MODE_OPTION],
        { __mode: 'default', 'fast-mode': true },
        { mode: 'auto', 'service-tier': 'standard' },
      ),
    ).toEqual({ mode: 'auto', 'service-tier': 'standard' })
  })

  it('deduplicates wantedStartOptions by resolved option id so ghost aliases do not trigger lostValues', () => {
    const finalConfig: ConfigOption[] = [
      MODE_OPTION,
      claudeModel,
      { ...claudeEffort, value: 'xhigh' },
    ]
    const wanted = wantedStartOptions(
      { model: 'opus', effort: 'high', thought_level: 'xhigh' },
      finalConfig,
      [],
    )
    expect(wanted.filter((option) => option.id === 'effort')).toHaveLength(1)
    expect(wanted.find((option) => option.id === 'effort')?.value).toBe('xhigh')
    expect(lostValues(wanted, finalConfig)).toEqual([])
  })

  it('rejects guaranteed-invalid model and uncarriable effort before launching an agent in preValidateStartValues', async () => {
    const root = await tempFolder('kettu-prevalidate-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    store.started('claude-code', [MODE_OPTION, claudeModel, claudeNarrowEffort], '/repo', {
      opus: claudeNarrowEffort,
      haiku: null,
    })
    const cached = store.get('claude-code')

    // Invalid model fails fast with offered choices.
    expect(
      preValidateStartValues('claude-code', 'Claude Code', { model: 'nonexistent-model' }, cached),
    ).toMatch(/has no model nonexistent-model.*opus/i)

    // Uncarriable effort (unknown or below minimum offered level) fails fast.
    expect(
      preValidateStartValues(
        'claude-code',
        'Claude Code',
        { model: 'opus', thought_level: 'turbo' },
        cached,
      ),
    ).toMatch(/has no effort turbo.*low, medium, high/i)
    expect(
      preValidateStartValues(
        'claude-code',
        'Claude Code',
        { model: 'opus', effort: 'minimal' },
        cached,
      ),
    ).toMatch(/has no effort minimal/i)

    // Higher ranked effort (`xhigh`) carries down to `high` smoothly, and models without effort
    // (`haiku` in noLevels) are non-fatal for host-level `lostValues`.
    expect(
      preValidateStartValues(
        'claude-code',
        'Claude Code',
        { model: 'opus', thought_level: 'xhigh' },
        cached,
      ),
    ).toBeNull()
    expect(
      preValidateStartValues(
        'claude-code',
        'Claude Code',
        { model: 'haiku', thought_level: 'high' },
        cached,
      ),
    ).toBeNull()
    expect(
      preValidateStartValues(
        'claude-code',
        'Claude Code',
        { model: 'opus', effort: 'high' },
        cached,
      ),
    ).toBeNull()
    expect(
      preValidateStartValues('claude-code', 'Claude Code', { model: 'anything' }, null),
    ).toBeNull()
  })

  it('preserves started default speed values in speeds map across chose, seen, and opened (#6953)', async () => {
    const root = await tempFolder('kettu-agent-options-speed-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
      now: () => 1_700_000_000_000,
    })

    const modelOpt: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.4',
      choices: [
        { value: 'gpt-5.4', name: '5.4' },
        { value: 'gpt-6.3-astra', name: '6.3 Astra' },
      ],
    }
    const fastOn: ConfigOption = {
      id: 'fast-mode',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      value: true,
    }
    const fastOff: ConfigOption = { ...fastOn, value: false }

    store.started('codex', [modelOpt, fastOn], '/repo', undefined, {
      'gpt-5.4': fastOn,
      'gpt-6.3-astra': fastOn,
    })
    expect(store.get('codex')?.speeds?.['gpt-6.3-astra']?.value).toBe(true)

    // Choosing fast-mode=false in a session remembers false without overwriting cached default.
    store.chose('codex', fastOn, false, [{ ...modelOpt, value: 'gpt-6.3-astra' }, fastOff])
    expect(store.rememberedOf('codex')).toEqual({ 'fast-mode': false })
    expect(store.get('codex')?.speeds?.['gpt-6.3-astra']?.value).toBe(true)

    // seen() and opened() from a session with fast-mode=false keep the started default intact.
    store.seen('codex', [{ ...modelOpt, value: 'gpt-6.3-astra' }, fastOff])
    expect(store.get('codex')?.speeds?.['gpt-6.3-astra']?.value).toBe(true)
    store.opened('codex', [{ ...modelOpt, value: 'gpt-6.3-astra' }, fastOff], undefined, {
      'gpt-5.4': fastOff,
      'gpt-6.3-astra': fastOff,
    })
    expect(store.get('codex')?.speeds?.['gpt-5.4']?.value).toBe(true)
    expect(store.get('codex')?.speeds?.['gpt-6.3-astra']?.value).toBe(true)
  })

  it('drops stale remembered speed options across peer ids, no-speed default models, and external config changes (#7270)', async () => {
    const root = await tempFolder('kettu-agent-options-speed-sync-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
      now: () => 1_700_000_000_000,
    })

    const modelOpt: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-6.3-astra',
      choices: [
        { value: 'gpt-6-luna', name: '6 Luna' },
        { value: 'gpt-6.3-astra', name: '6.3 Astra' },
        { value: 'gpt-6.2-sol', name: '6.2 Sol' },
      ],
    }
    const fastOff: ConfigOption = {
      id: 'fast-mode',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      value: false,
    }
    const fastOn: ConfigOption = { ...fastOff, value: true }
    const speedStd: ConfigOption = {
      id: 'service-tier',
      name: 'Speed',
      category: 'model_config',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Standard' },
        { value: 'priority', name: 'Fast' },
        { value: 'ultrafast', name: 'Ultrafast' },
      ],
    }
    const speedFast: ConfigOption = { ...speedStd, value: 'priority' }

    // 1. Cross-id peer remembered speed ('service-tier': 'default') is cleared when default 'fast-mode' turns on.
    store.started('codex', [modelOpt, fastOff], '/repo-a', undefined, {
      'gpt-6-luna': null,
      'gpt-6.3-astra': fastOff,
      'gpt-6.2-sol': speedStd,
    })
    store.chose('codex', speedStd, 'default', [{ ...modelOpt, value: 'gpt-6.2-sol' }, speedStd])
    expect(store.rememberedOf('codex')).toEqual({ 'service-tier': 'default' })

    const replacedCross = store.started('codex', [modelOpt, fastOn], '/repo-a', undefined, {
      'gpt-6-luna': null,
      'gpt-6.3-astra': fastOn,
      'gpt-6.2-sol': speedFast,
    })
    expect(store.rememberedOf('codex')).toEqual({})
    expect(replacedCross).toHaveLength(1)
    expect(replacedCross[0]?.option.value).toBe('priority')

    // 2. When default model has no speed option (only modelSpeeds changed) and config changes externally
    // in a previously unseen folder, stale remembered 'fast-mode': false is still dropped.
    const noSpeedModelOpt: ConfigOption = { ...modelOpt, value: 'gpt-6-luna' }
    store.started('codex', [noSpeedModelOpt], '/repo-a', undefined, {
      'gpt-6-luna': null,
      'gpt-6.3-astra': fastOff,
      'gpt-6.2-sol': speedStd,
    })
    store.chose('codex', fastOff, false, [modelOpt, fastOff])
    expect(store.rememberedOf('codex')).toEqual({ 'fast-mode': false })

    const replacedUnseen = store.started(
      'codex',
      [noSpeedModelOpt],
      '/reports-dir',
      undefined,
      {
        'gpt-6-luna': null,
        'gpt-6.3-astra': fastOn,
        'gpt-6.2-sol': speedFast,
      },
      { externalConfigChanged: true },
    )
    expect(store.rememberedOf('codex')).toEqual({})
    expect(replacedUnseen).toHaveLength(1)
    expect(replacedUnseen[0]?.option.id).toBe('fast-mode')
    expect(replacedUnseen[0]?.option.value).toBe(true)

    // 3. Explicit user pick made AFTER fast turned on is preserved on subsequent starts when config does not change.
    store.chose('codex', fastOn, false, [modelOpt, fastOff])
    expect(store.rememberedOf('codex')).toEqual({ 'fast-mode': false })
    const kept = store.started('codex', [noSpeedModelOpt], '/reports-dir', undefined, {
      'gpt-6-luna': null,
      'gpt-6.3-astra': fastOn,
      'gpt-6.2-sol': speedFast,
    })
    expect(kept).toEqual([])
    expect(store.rememberedOf('codex')).toEqual({ 'fast-mode': false })
  })

  it('drops stale remembered mode when externalConfigChanged updates the observed default mode (#7378)', async () => {
    const root = await tempFolder('kettu-codex-mode-refresh-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    const codexMode = (value: string): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'read-only', name: 'Read-only' },
        { value: 'workspace-write', name: 'Workspace' },
        { value: 'agent', name: 'Auto review' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    })

    store.started('codex', [codexMode('agent')], '/repo')
    store.chose('codex', codexMode('agent'), 'read-only', [codexMode('read-only')])
    expect(store.rememberedOf('codex')).toEqual({ mode: 'read-only' })

    // Without externalConfigChanged, the user's remembered mode stays intact.
    expect(store.started('codex', [codexMode('agent-full-access')], '/repo')).toEqual([])
    expect(store.rememberedOf('codex')).toEqual({ mode: 'read-only' })

    // When config.toml changes externally and shifts the observed default mode, stale remembered mode drops.
    store.started('codex', [codexMode('agent')], '/repo')
    store.chose('codex', codexMode('agent'), 'read-only', [codexMode('read-only')])
    const replaced = store.started(
      'codex',
      [codexMode('agent-full-access')],
      '/repo',
      undefined,
      undefined,
      { externalConfigChanged: true },
    )
    expect(store.rememberedOf('codex')).toEqual({})
    expect(replaced).toEqual([
      {
        option: codexMode('agent-full-access'),
        wanted: 'read-only',
      },
    ])
  })

  it('persists featured flags on model choices across store reloads (#7207)', async () => {
    const root = await tempFolder('kettu-pi-featured-')
    const file = agentOptionsFile(root, () => {})
    const store = new AgentOptionsStore({ file, changed: () => {} })
    const piModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'deepseek/deepseek-chat',
      choices: [
        {
          value: 'deepseek/deepseek-chat',
          name: 'deepseek/DeepSeek Chat',
          modelId: 'deepseek-chat',
          group: 'deepseek',
          featured: true,
        },
        {
          value: 'anthropic/claude-opus-4-6',
          name: 'anthropic/Claude Opus 4.6',
          modelId: 'claude-opus-4-6',
          group: 'anthropic',
        },
      ],
    }
    store.started('pi', [piModels], '/repo')
    await store.flush()

    const reloaded = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    await reloaded.load()
    const loadedModels = reloaded.get('pi')?.config.find((o) => o.id === 'model')
    expect(loadedModels?.choices).toEqual(piModels.choices)
  })
})
