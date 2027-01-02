// Core storage invariants for AgentOptionsStore: preserving cached model catalogs against
// degraded Antigravity mode-only configs emitted during transient network failures.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { ConfigOption } from '@shared/thread'
import {
  agentOptionsFile,
  AgentOptionsStore,
  mergeStartValues,
  parseAgentOptionsFile,
  stripKettuToolSkills,
  preValidateStartValues,
  sanitizeAgentOptionsEntry,
  wantedStartOptions,
} from './agent-options'
import { lostValues } from './config-notice'
import { offered } from './started-options'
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

it('repairs miscategorized effort in Qoder caches', () => {
  const agentId = 'qoder'
  const config = [
    AGY_MODEL_OPTION,
    { ...AGY_EFFORT_OPTION, id: 'reasoning_effort', category: 'model' as const },
  ]
  const model = String(config[0]!.value)
  const entry = { config, levels: {}, noLevels: [model, 'gemini-4-hydrogen'], remembered: {} }
  const parsed = parseAgentOptionsFile({ agents: { [agentId]: entry, grok: { ...entry } } })
  if (typeof parsed === 'string') throw new Error(parsed)
  const cached = parsed.agents[agentId]!
  const values = { model, reasoning_effort: 'high' }
  expect(preValidateStartValues(agentId, 'Qoder CLI', values, cached)).toBeNull()
  expect(cached.config).toEqual([config[0], { ...config[1], category: 'thought_level' }])
  expect(cached.noLevels).toBeUndefined()
  expect(offered(cached).models?.[0]?.efforts).toEqual(['medium', 'high'])
  expect(mergeStartValues(cached.config, values)).toEqual(values)
  expect(preValidateStartValues(agentId, 'Qoder CLI', { model: 'high' }, cached)).toContain(
    'has no model high',
  )
  expect(parsed.agents.grok?.config).toEqual(config)
})

describe('Qoder cache migration', () => {
  it.each(['qoder', 'qoder-cn'] as const)(
    'migrates %s before an unrelated save and preserves later negative observations',
    async (agentId) => {
      const root = await tempFolder('kettu-qoder-migration-')
      const cachePath = path.join(root, 'state', 'agent-options.json')
      const entry = {
        config: [AGY_MODEL_OPTION],
        levels: {},
        noLevels: ['gemini-4-neon', 'gemini-4-hydrogen'],
        remembered: {},
      }
      await mkdir(path.dirname(cachePath), { recursive: true })
      await writeFile(cachePath, JSON.stringify({ version: 1, agents: { [agentId]: entry } }))
      const open = () =>
        new AgentOptionsStore({ file: agentOptionsFile(root, () => {}), changed: () => {} })
      const store = open()
      await store.load()
      expect(store.get(agentId)?.noLevels).toBeUndefined()
      store.setProgram('codex', 'unrelated-program')
      await store.flush()
      const saved = JSON.parse(await readFile(cachePath, 'utf8'))
      expect(saved.qoderEffortFixed).toBe(true)
      expect(saved.agents[agentId].noLevels).toBeUndefined()

      const firstReload = open()
      await firstReload.load()
      expect(firstReload.get(agentId)?.noLevels).toBeUndefined()
      firstReload.started(agentId, [AGY_MODEL_OPTION], '/repo')
      expect(firstReload.get(agentId)?.noLevels).toEqual(['gemini-4-neon'])
      await firstReload.flush()
      const observed = JSON.parse(await readFile(cachePath, 'utf8'))
      expect(observed.qoderEffortFixed).toBe(true)
      expect(observed.agents[agentId].noLevels).toEqual(['gemini-4-neon'])

      const secondReload = open()
      await secondReload.load()
      expect(secondReload.get(agentId)?.noLevels).toEqual(['gemini-4-neon'])
      expect(secondReload.get(agentId)?.noLevels).not.toContain('gemini-4-hydrogen')
    },
  )

  it.each(['qoder', 'qoder-cn'] as const)(
    'repairs %s selectors and non-current negatives while isolating other agents',
    (agentId) => {
      const effort = { ...AGY_EFFORT_OPTION, id: 'reasoning_effort', category: 'model' as const }
      const entry = {
        config: [AGY_MODEL_OPTION, effort],
        levels: {},
        noLevels: ['gemini-4-neon', 'gemini-4-hydrogen'],
        remembered: {},
      }
      const parsed = parseAgentOptionsFile({ agents: { [agentId]: entry, grok: entry } })
      if (typeof parsed === 'string') throw new Error(parsed)
      expect(parsed.agents[agentId]?.config[1]).toEqual({ ...effort, category: 'thought_level' })
      expect(parsed.agents[agentId]?.noLevels).toBeUndefined()
      expect(parsed.agents[agentId]?.levels['gemini-4-neon']).toMatchObject({
        id: 'reasoning_effort',
        category: 'thought_level',
      })
      expect(parsed.agents[agentId]?.levels['gemini-4-hydrogen']).toBeUndefined()
      expect(parsed.agents.grok?.noLevels).toEqual(entry.noLevels)
      expect(parsed.agents.grok?.config[1]).toEqual(effort)
    },
  )

  it.each([true, false, undefined, 'true'])(
    'only preserves a strict true migration marker (%s) through serialization',
    (qoderEffortFixed) => {
      const parsed = parseAgentOptionsFile({
        version: 1,
        qoderEffortFixed,
        agents: {
          'qoder-cn': {
            config: [AGY_MODEL_OPTION],
            levels: {},
            noLevels: ['gemini-4-hydrogen'],
            remembered: {},
          },
        },
      })
      if (typeof parsed === 'string') throw new Error(parsed)
      expect(parsed.qoderEffortFixed).toBe(qoderEffortFixed === true ? true : undefined)
      expect(parsed.agents['qoder-cn']?.noLevels).toEqual(
        qoderEffortFixed === true ? ['gemini-4-hydrogen'] : undefined,
      )
      expect(parseAgentOptionsFile(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
    },
  )
})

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

  it('keeps the program the options were read from over a restart', async () => {
    const root = await tempFolder('kettu-agent-options-programs-')
    const open = () =>
      new AgentOptionsStore({ file: agentOptionsFile(root, () => {}), changed: () => {} })
    const store = open()
    expect(store.programOf('codex')).toBeNull()
    store.setProgram('codex', 'runtime:0.120.0|bin:/bin/codex:1:10:100')
    await store.flush()
    const reloaded = open()
    await reloaded.load()
    expect(reloaded.programOf('codex')).toBe('runtime:0.120.0|bin:/bin/codex:1:10:100')
    expect(
      parseAgentOptionsFile({ version: 1, agents: {}, programs: { codex: 7, nobody: 'x' } }),
    ).not.toHaveProperty('programs')
  })

  it('keeps which cached commands stack', () => {
    const plan = { name: 'plan', description: 'Plan', stackable: true }
    const compact = { name: 'compact', description: 'Compact' }
    expect(stripKettuToolSkills([plan, compact])).toEqual([plan, compact])
    const parsed = parseAgentOptionsFile({
      version: 1,
      agents: {},
      commands: { antigravity: { latest: [plan, { ...compact, stackable: 'yes' }] } },
    })
    expect(parsed).toMatchObject({ commands: { antigravity: { latest: [plan, compact] } } })
    expect(JSON.stringify(parsed)).not.toContain('yes')
  })

  it('sanitizes legacy custom:kettu:* and group: "kettu" entries on load and blocks synthetic writes (#8383)', async () => {
    const pollutedEffort: ConfigOption = {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'default' },
        { value: 'none', name: 'none' },
        { value: 'low', name: 'low' },
        { value: 'medium', name: 'medium' },
        { value: 'high', name: 'high' },
      ],
    }
    const hermesMode: ConfigOption = {
      id: 'edit_approval_policy',
      name: 'Edits',
      category: 'mode',
      type: 'select',
      value: 'ask',
      choices: [
        { value: 'ask', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
      ],
    }
    const pollutedHermesModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'custom:kettu:gemini-4-hydrogen',
      choices: [
        { value: 'custom:kettu:gemini-4-hydrogen', name: 'kettu · gemini-4-hydrogen' },
        { value: 'custom:kettu:models/gemma-3-27b-it', name: 'kettu · models/gemma-3-27b-it' },
        { value: 'gemini-4-hydrogen', name: 'gemini-4-hydrogen', group: 'kettu' },
      ],
    }

    // 1. Pre-existing polluted agent-options.json from older versions is sanitized on parse.
    const parsed = parseAgentOptionsFile({
      version: 1,
      agents: {
        hermes: {
          agentId: 'hermes',
          config: [hermesMode, pollutedHermesModels, pollutedEffort],
          levels: {
            'custom:kettu:gemini-4-hydrogen': pollutedEffort,
            'gemini-4-hydrogen': pollutedEffort,
          },
          noLevels: ['custom:kettu:models/gemma-3-27b-it'],
          remembered: {
            edit_approval_policy: 'auto',
            model: 'custom:kettu:gemini-4-hydrogen',
          },
          defaults: {
            '/repo': {
              model: 'custom:kettu:gemini-4-hydrogen',
              reasoning_effort: 'high',
            },
          },
          pinned: ['custom:kettu:gemini-4-hydrogen'],
          recent: ['custom:kettu:gemini-4-hydrogen', 'gemini-4-hydrogen'],
          observedAt: 100,
        },
      },
    })
    expect(typeof parsed).toBe('object')
    if (typeof parsed !== 'string') {
      expect(parsed.agents.hermes).toEqual({
        agentId: 'hermes',
        config: [hermesMode],
        levels: {},
        remembered: { edit_approval_policy: 'auto' },
        defaults: { '/repo': { reasoning_effort: 'high' } },
        observedAt: 100,
        provisional: true,
      })
    }

    // 2. Mixed native + synthetic cache retains native models and removes only synthetic entries.
    const mixed = sanitizeAgentOptionsEntry({
      agentId: 'hermes',
      config: [
        hermesMode,
        {
          ...pollutedHermesModels,
          choices: [
            { value: 'native-model', name: 'Native Model', group: 'OpenRouter' },
            ...pollutedHermesModels.choices!,
          ],
        },
      ],
      levels: {
        'native-model': pollutedEffort,
        'custom:kettu:gemini-4-hydrogen': pollutedEffort,
      },
      remembered: { model: 'custom:kettu:gemini-4-hydrogen' },
      observedAt: 100,
    })
    expect(mixed.changed).toBe(true)
    expect(mixed.entry?.provisional).toBeUndefined()
    expect(mixed.entry?.config.find((o) => o.id === 'model')).toEqual({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'native-model',
      choices: [{ value: 'native-model', name: 'Native Model', group: 'OpenRouter' }],
    })
    expect(Object.keys(mixed.entry?.levels ?? {})).toEqual(['native-model'])
    expect(mixed.entry?.remembered).toEqual({})

    // 3. AgentOptionsStore refuses synthetic-only started/opened/chose/seen/used writes.
    const root = await tempFolder('kettu-hermes-options-guard-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    const nativeConfig: ConfigOption[] = [
      hermesMode,
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'native-model',
        choices: [{ value: 'native-model', name: 'Native Model', group: 'OpenRouter' }],
      },
    ]
    store.started('hermes', nativeConfig, '/repo')
    expect(
      store.started('hermes', [hermesMode, pollutedHermesModels, pollutedEffort], '/repo'),
    ).toEqual([])
    store.opened('hermes', [hermesMode, pollutedHermesModels, pollutedEffort])
    store.chose('hermes', pollutedHermesModels, 'custom:kettu:gemini-4-hydrogen', [
      hermesMode,
      pollutedHermesModels,
      pollutedEffort,
    ])
    store.seen('hermes', [hermesMode, pollutedHermesModels, pollutedEffort])
    store.used('hermes', [hermesMode, pollutedHermesModels, pollutedEffort])

    const kept = store.get('hermes')
    expect(kept?.config.find((o) => o.id === 'model')?.choices).toEqual([
      { value: 'native-model', name: 'Native Model', group: 'OpenRouter' },
    ])
    expect(Object.keys(kept?.levels ?? {})).toEqual([])
    expect(kept?.recent).toBeUndefined()
    expect(kept?.remembered).toEqual({})
  })

  it('keeps the cache of a native model that shares its value with a synthetic one (#8461)', async () => {
    const native = { value: 'gpt-5', name: 'GPT-5', group: 'openai' }
    const leaked = { value: 'gpt-5', name: 'gpt-5', group: 'kettu' }
    const model = (choices: NonNullable<ConfigOption['choices']>): ConfigOption => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5',
      choices,
    })
    const effort: ConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [{ value: 'high', name: 'High' }],
    }
    const cached = {
      agentId: 'hermes' as const,
      levels: { 'gpt-5': effort },
      speeds: { 'gpt-5': effort },
      remembered: { model: 'gpt-5' },
      defaults: { '/repo': { model: 'gpt-5' } },
      pinned: ['gpt-5'],
      recent: ['gpt-5'],
      observedAt: 100,
    }
    expect(sanitizeAgentOptionsEntry({ ...cached, config: [model([leaked, native])] })).toEqual({
      entry: { ...cached, config: [model([native])] },
      changed: true,
    })

    const store = new AgentOptionsStore({
      file: agentOptionsFile(await tempFolder('kettu-shared-model-value-'), () => {}),
      changed: () => {},
    })
    store.started('hermes', [model([leaked, native]), effort], '/repo')
    store.chose('hermes', model([leaked, native]), 'gpt-5', [model([leaked, native]), effort])
    expect(store.get('hermes')).toMatchObject({
      levels: { 'gpt-5': effort },
      remembered: { model: 'gpt-5' },
      recent: ['gpt-5'],
    })
  })

  it("keeps Kimi Code's own models when a session runs on a model provider (#8499)", async () => {
    const models = (...values: string[]): ConfigOption => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: values[0]!,
      choices: values.map((value) => ({ value, name: value })),
    })
    const own = models('kimi-code/k3.1-pro', 'kimi-code/k3')

    // A cache an older version overwrote is read again from the agent instead of staying as it is.
    const healed = sanitizeAgentOptionsEntry({
      agentId: 'kimi',
      config: [models('kettu-model')],
      levels: {},
      remembered: { model: 'kettu-model' },
      observedAt: 100,
    })
    expect(healed).toEqual({ entry: null, changed: true })

    const store = new AgentOptionsStore({
      file: agentOptionsFile(await tempFolder('kettu-kimi-options-'), () => {}),
      changed: () => {},
    })
    store.started('kimi', [own], '/repo')
    store.started('kimi', [models('kettu-model')], '/repo')
    store.opened('kimi', [models('kettu-model')])
    expect(store.get('kimi')?.config).toEqual([own])
  })
})

describe('AgentOptionsStore.reorderPinned (#9499)', () => {
  it('orders only the pins it has, dropping and adding none', async () => {
    const root = await tempFolder('kettu-agent-options-pins-')
    const open = () =>
      new AgentOptionsStore({ file: agentOptionsFile(root, () => {}), changed: () => {} })
    const store = open()
    store.reorderPinned('antigravity', ['a'])
    expect(store.get('antigravity')).toBeNull()

    store.started('antigravity', [AGY_MODEL_OPTION], '/repo')
    store.setPinned('antigravity', ['a', 'hidden', 'b', 'c'])
    store.reorderPinned('antigravity', ['b', 'c', 'a'])
    expect(store.get('antigravity')?.pinned).toEqual(['b', 'hidden', 'c', 'a'])

    // Another window unpinned `c` before an order that still names it arrived.
    store.pin('antigravity', 'c', false)
    store.reorderPinned('antigravity', ['a', 'c', 'b'])
    expect(store.get('antigravity')?.pinned).toEqual(['a', 'hidden', 'b'])
    store.reorderPinned('antigravity', [])
    await store.flush()

    const reloaded = open()
    await reloaded.load()
    expect(reloaded.get('antigravity')?.pinned).toEqual(['a', 'hidden', 'b'])
  })
})

describe('AgentOptionsStore with up to eight pins (#8687)', () => {
  const open = (root: string) =>
    new AgentOptionsStore({ file: agentOptionsFile(root, () => {}), changed: () => {} })
  const pins = (store: AgentOptionsStore) => store.get('antigravity')?.pinned

  it('keeps eight over a restart and refuses a ninth', async () => {
    const root = await tempFolder('kettu-agent-options-eight-')
    const eight = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const store = open(root)
    store.setPinned('antigravity', eight.slice(0, 7))
    store.pin('antigravity', 'h', true)
    expect(() => store.pin('antigravity', 'i', true)).toThrow()
    expect(() => store.setPinned('antigravity', [...eight, 'i'])).toThrow()
    await store.flush()

    const reloaded = open(root)
    await reloaded.load()
    expect(pins(reloaded)).toEqual(eight)
  })

  it('keeps the pins a client that shows only four leaves out of its list', async () => {
    const store = open(await tempFolder('kettu-agent-options-older-client-'))
    store.setPinned('antigravity', ['a', 'b', 'c', 'd', 'e', 'f'])
    // Dragged the second to the top.
    store.setPinned('antigravity', ['b', 'a', 'c', 'd'])
    expect(pins(store)).toEqual(['b', 'a', 'c', 'd', 'e', 'f'])
    // Turned one off.
    store.setPinned('antigravity', ['b', 'c', 'd'])
    expect(pins(store)).toEqual(['b', 'c', 'd', 'e', 'f'])
    // Reset to automatic.
    store.setPinned('antigravity', [])
    expect(pins(store)).toBeUndefined()
  })
})

describe('AgentOptionsStore choices without cached options (#9550)', () => {
  const open = (root: string) =>
    new AgentOptionsStore({ file: agentOptionsFile(root, () => {}), changed: () => {} })

  it('keeps the favorites of an agent without options over a restart', async () => {
    const root = await tempFolder('kettu-agent-options-choices-')
    const store = open(root)
    store.setPinned('antigravity', ['a', 'b'])
    await store.flush()

    const reloaded = open(root)
    await reloaded.load()
    expect(reloaded.get('antigravity')?.pinned).toEqual(['a', 'b'])
    // The agent's own options are still to be read.
    expect(reloaded.known('antigravity')).toBe(false)

    // A resumed session's options stand in, as they do for an agent with no entry.
    reloaded.opened('antigravity', [MODE_OPTION, AGY_MODEL_OPTION, AGY_EFFORT_OPTION])
    expect(reloaded.get('antigravity')).toMatchObject({
      config: [AGY_MODEL_OPTION, AGY_EFFORT_OPTION],
      pinned: ['a', 'b'],
      provisional: true,
    })
    reloaded.started('antigravity', [MODE_OPTION, AGY_MODEL_OPTION])
    expect(reloaded.known('antigravity')).toBe(true)
    expect(reloaded.get('antigravity')?.pinned).toEqual(['a', 'b'])
  })

  it('keeps what the user chose when the options kept with it are dropped', () => {
    const synthetic: ConfigOption = {
      ...AGY_MODEL_OPTION,
      value: 'kettu-model',
      choices: [{ value: 'kettu-model', name: 'kettu-model' }],
    }
    const parse = (entry: object) =>
      parseAgentOptionsFile({
        version: 1,
        agents: { kimi: { levels: {}, observedAt: 1, ...entry } },
      })
    const kept = { remembered: { effort: 'high' }, pinned: ['a'], recent: ['b'] }
    for (const config of [[], [synthetic], [{ id: 'unreadable' }]]) {
      expect(parse({ config, ...kept })).toMatchObject({
        agents: { kimi: { config: [], ...kept, provisional: true } },
      })
      expect(parse({ config, remembered: {} })).toMatchObject({ agents: {} })
      expect(parse({ config, remembered: {} })).not.toHaveProperty('agents.kimi')
    }
  })
})

describe('models that Cursor names before a session lists them', () => {
  const model = (...values: string[]): ConfigOption => ({
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: values[0]!,
    choices: values.map((value) => ({ value, name: value })),
  })
  const open = (root: string) =>
    new AgentOptionsStore({ file: agentOptionsFile(root, () => {}), changed: () => {} })

  it('notes them beside the options of a session, until the next one is opened', async () => {
    const root = await tempFolder('kettu-agent-options-cursor-')
    const store = open(root)
    const config = [model('composer-2'), AGY_EFFORT_OPTION]
    store.started('cursor', config, '/repo')
    store.modelsNamed('cursor', ['composer-2-fast', 'composer-3', 'composer-4'])
    expect(store.get('cursor')).toMatchObject({ config, newModels: ['composer-3', 'composer-4'] })

    await store.flush()
    const reloaded = open(root)
    await reloaded.load()
    expect(reloaded.get('cursor')?.newModels).toEqual(['composer-3', 'composer-4'])

    // The session lists one of them; the other is not said to come with a session again.
    reloaded.started('cursor', [model('composer-2', 'composer-3'), AGY_EFFORT_OPTION], '/repo')
    expect(reloaded.get('cursor')?.newModels).toBeUndefined()
    reloaded.modelsNamed('cursor', ['composer-3', 'composer-4'])
    expect(reloaded.get('cursor')?.newModels).toBeUndefined()
    reloaded.modelsNamed('cursor', ['composer-4', 'composer-5'])
    expect(reloaded.get('cursor')?.newModels).toEqual(['composer-5'])
  })

  it("lets a resumed session's options take the place of the names alone", async () => {
    const store = open(await tempFolder('kettu-agent-options-cursor-'))
    store.started('cursor', [model('composer-2-fast')], '/repo')
    store.opened('cursor', [model('composer-2'), AGY_EFFORT_OPTION])
    expect(store.get('cursor')?.config).toEqual([model('composer-2'), AGY_EFFORT_OPTION])
  })
})

describe("levels OpenCode listed for a provider's model", () => {
  it('are kept by the encoded choice and dropped with the model', async () => {
    const root = await tempFolder('kettu-agent-options-opencode-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    const choice = encodeProviderModelChoice('relay', 'glm-5.3')
    const none = encodeProviderModelChoice('relay', 'plain')
    store.providerLevelsSeen('opencode', choice, AGY_EFFORT_OPTION)
    store.providerLevelsSeen('opencode', none, null)
    await store.flush()

    const reloaded = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    await reloaded.load()
    expect(reloaded.get('opencode')).toMatchObject({
      levels: { [choice]: AGY_EFFORT_OPTION },
      noLevels: [none],
    })
    // The agent's own options are still to be read.
    expect(reloaded.known('opencode')).toBe(false)

    reloaded.dropProviderLevels(({ modelId }) => modelId === 'glm-5.3')
    expect(reloaded.get('opencode')?.levels ?? {}).toEqual({})
    expect(reloaded.get('opencode')?.noLevels).toEqual([none])
  })
})

describe("what a session on one of Kettu's model providers leaves (#10794)", () => {
  // A provider's models can have plain names, as OMP lists them.
  const PROVIDER_MODEL: ConfigOption = {
    ...AGY_MODEL_OPTION,
    value: 'opencode-go/deepseek-v4.1-flash',
    choices: [{ value: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
  }
  const SPEED: ConfigOption = {
    id: 'fast-mode',
    name: 'Fast',
    category: 'model_config',
    type: 'boolean',
    value: false,
  }
  const OTHER: ConfigOption = {
    id: 'style',
    name: 'Style',
    category: 'other',
    type: 'boolean',
    value: true,
  }
  const PROVIDER_RUN = [MODE_OPTION, PROVIDER_MODEL, AGY_EFFORT_OPTION, SPEED, OTHER]
  const onProvider = (store: AgentOptionsStore, config = PROVIDER_RUN) =>
    store.started('omp', config, '/repo', undefined, undefined, { onProvider: true })
  const open = (root: string) =>
    new AgentOptionsStore({ file: agentOptionsFile(root, () => {}), changed: () => {} })

  it('keeps the mode and the other options, and none of the models or their levels', async () => {
    const root = await tempFolder('kettu-agent-options-provider-')
    const store = open(root)
    onProvider(store)
    store.chose('omp', MODE_OPTION, 'auto', PROVIDER_RUN.slice(0, 1))
    await store.flush()

    const reloaded = open(root)
    await reloaded.load()
    expect(reloaded.get('omp')).toMatchObject({
      config: [MODE_OPTION, OTHER],
      levels: {},
      remembered: { mode: 'auto' },
    })
    expect(reloaded.get('omp')?.defaults).toBeUndefined()
    // The agent's own options are still to be read.
    expect(reloaded.known('omp')).toBe(false)
    expect(reloaded.withConfig('omp')).toBeNull()
  })

  it("leaves the agent's own models, levels and values as they are", async () => {
    const store = open(await tempFolder('kettu-agent-options-provider-'))
    store.started('omp', [MODE_OPTION, AGY_MODEL_OPTION, AGY_EFFORT_OPTION], '/repo')
    const before = store.get('omp')!
    const plan = { value: 'plan', name: 'Plan' }
    const more: ConfigOption = {
      ...MODE_OPTION,
      value: 'auto',
      choices: [...MODE_OPTION.choices!, plan],
    }
    onProvider(store, [more, PROVIDER_MODEL, SPEED])
    expect(store.get('omp')).toEqual({
      ...before,
      config: [{ ...more, value: 'default' }, AGY_MODEL_OPTION, AGY_EFFORT_OPTION],
    })
    expect(store.known('omp')).toBe(true)

    // A list without the agent's own value does not replace the one that has it.
    onProvider(store, [{ ...more, value: 'plan', choices: [plan] }, PROVIDER_MODEL])
    expect(store.get('omp')?.config[0]).toEqual({ ...more, value: 'default' })
  })

  it("makes way for the agent's own options", async () => {
    const store = open(await tempFolder('kettu-agent-options-provider-'))
    onProvider(store)
    store.opened('omp', [MODE_OPTION, AGY_MODEL_OPTION, AGY_EFFORT_OPTION])
    expect(store.get('omp')?.config).toEqual([
      MODE_OPTION,
      OTHER,
      AGY_MODEL_OPTION,
      AGY_EFFORT_OPTION,
    ])
    expect(store.known('omp')).toBe(false)

    store.started('omp', [MODE_OPTION, AGY_MODEL_OPTION], '/repo')
    expect(store.get('omp')?.config).toEqual([MODE_OPTION, AGY_MODEL_OPTION])
    expect(store.known('omp')).toBe(true)
  })
})

describe('AgentOptionsStore per-(agent, model) rememberedEfforts (#10227)', () => {
  const MODELS: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'model-a',
    choices: [
      { value: 'model-a', name: 'Model A' },
      { value: 'model-b', name: 'Model B' },
    ],
  }
  const EFFORT_A: ConfigOption = {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    value: 'medium',
    choices: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'XHigh' },
    ],
  }
  const EFFORT_B: ConfigOption = {
    ...EFFORT_A,
    value: 'medium',
  }

  it('persists per-model manual efforts per agent, preserves model defaults in levels, and survives reload', async () => {
    const root = await tempFolder('kettu-remembered-efforts-store-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })

    store.started('claude-code', [MODE_OPTION, MODELS, EFFORT_A], '/repo', {
      'model-a': EFFORT_A,
      'model-b': EFFORT_B,
    })
    store.started('codex', [MODE_OPTION, MODELS, EFFORT_A], '/repo', {
      'model-a': EFFORT_A,
      'model-b': EFFORT_B,
    })

    // Pick xhigh on model-a and low on model-b for claude-code; pick high on model-a for codex.
    store.chose('claude-code', EFFORT_A, 'xhigh', [
      MODE_OPTION,
      MODELS,
      { ...EFFORT_A, value: 'xhigh' },
    ])
    store.chose('claude-code', MODELS, 'model-b', [
      MODE_OPTION,
      { ...MODELS, value: 'model-b' },
      EFFORT_B,
    ])
    store.chose('claude-code', EFFORT_B, 'low', [
      MODE_OPTION,
      { ...MODELS, value: 'model-b' },
      { ...EFFORT_B, value: 'low' },
    ])
    store.chose('codex', EFFORT_A, 'high', [MODE_OPTION, MODELS, { ...EFFORT_A, value: 'high' }])

    // Cached levels preserve the model's observed default (medium), while rememberedEfforts holds user picks.
    expect(store.get('claude-code')?.levels['model-a']?.value).toBe('medium')
    expect(store.get('claude-code')?.levels['model-b']?.value).toBe('medium')
    expect(store.get('claude-code')?.rememberedEfforts).toEqual({
      'model-a': 'xhigh',
      'model-b': 'low',
    })
    expect(store.get('codex')?.rememberedEfforts).toEqual({ 'model-a': 'high' })
    expect(store.rememberedForStart('claude-code')).toEqual({ model: 'model-b' })

    // Updating model-a's catalog without xhigh does NOT delete the saved xhigh value.
    const narrowA: ConfigOption = {
      ...EFFORT_A,
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    }
    store.started('claude-code', [MODE_OPTION, MODELS, narrowA], '/repo', {
      'model-a': narrowA,
      'model-b': EFFORT_B,
    })
    expect(store.get('claude-code')?.rememberedEfforts).toEqual({
      'model-a': 'xhigh',
      'model-b': 'low',
    })

    await store.flush()
    const reloaded = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    await reloaded.load()
    expect(reloaded.get('claude-code')?.rememberedEfforts).toEqual({
      'model-a': 'xhigh',
      'model-b': 'low',
    })
    expect(reloaded.get('codex')?.rememberedEfforts).toEqual({ 'model-a': 'high' })
  })

  it('loads legacy agent-options files without rememberedEfforts cleanly', () => {
    const parsed = parseAgentOptionsFile({
      version: 1,
      agents: {
        'claude-code': {
          agentId: 'claude-code',
          config: [MODE_OPTION, MODELS, EFFORT_A],
          levels: { 'model-a': EFFORT_A },
          remembered: { model: 'model-a', effort: 'high' },
          observedAt: 100,
        },
      },
    })
    expect(typeof parsed).toBe('object')
    if (typeof parsed !== 'string') {
      expect(parsed.agents['claude-code']?.rememberedEfforts).toBeUndefined()
      expect(parsed.agents['claude-code']?.remembered).toEqual({ model: 'model-a', effort: 'high' })
    }
  })

  it('keeps remembered effort attached to the concrete model when a Claude alias moves to a newer version', async () => {
    const root = await tempFolder('kettu-alias-effort-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })
    const modelsV1: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'opus',
      choices: [
        { value: 'default', name: 'Default', modelId: 'claude-opus-4-6', shownAs: 'opus' },
        { value: 'opus', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
        { value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6', shownAs: 'opus' },
      ],
    }
    store.started('claude-code', [MODE_OPTION, modelsV1, EFFORT_A], '/repo', {
      opus: EFFORT_A,
      'claude-opus-4-6': EFFORT_A,
    })

    // User manually picks High on opus (which currently resolves to claude-opus-4-6).
    store.chose('claude-code', EFFORT_A, 'high', [
      MODE_OPTION,
      modelsV1,
      { ...EFFORT_A, value: 'high' },
    ])
    expect(store.rememberedEffortOf('claude-code', 'claude-opus-4-6', modelsV1)).toBe('high')
    expect(store.rememberedEffortOf('claude-code', 'opus', modelsV1)).toBe('high')

    // Later catalog update points opus to claude-opus-4-7 while keeping claude-opus-4-6 selectable.
    const modelsV2: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'opus',
      choices: [
        { value: 'default', name: 'Default', modelId: 'claude-opus-4-7', shownAs: 'opus' },
        { value: 'opus', name: 'Opus 4.7', modelId: 'claude-opus-4-7' },
        { value: 'claude-opus-4-7', name: 'Opus 4.7', modelId: 'claude-opus-4-7', shownAs: 'opus' },
        { value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
      ],
    }
    store.started('claude-code', [MODE_OPTION, modelsV2, EFFORT_A], '/repo', {
      opus: EFFORT_A,
      'claude-opus-4-7': EFFORT_A,
      'claude-opus-4-6': EFFORT_A,
    })

    expect(store.rememberedEffortOf('claude-code', 'claude-opus-4-6', modelsV2)).toBe('high')
    expect(store.rememberedEffortOf('claude-code', 'claude-opus-4-7', modelsV2)).toBeUndefined()
    expect(store.rememberedEffortOf('claude-code', 'opus', modelsV2)).toBeUndefined()
  })

  it('migrates legacy alias keys in rememberedEfforts before refreshing the model list', async () => {
    const modelsV1: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'opus',
      choices: [
        { value: 'default', name: 'Default', modelId: 'claude-opus-4-6', shownAs: 'opus' },
        { value: 'opus', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
        { value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6', shownAs: 'opus' },
      ],
    }
    const modelsV2: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'opus',
      choices: [
        { value: 'default', name: 'Default', modelId: 'claude-opus-4-7', shownAs: 'opus' },
        { value: 'opus', name: 'Opus 4.7', modelId: 'claude-opus-4-7' },
        { value: 'claude-opus-4-7', name: 'Opus 4.7', modelId: 'claude-opus-4-7', shownAs: 'opus' },
        { value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
      ],
    }

    // Legacy user upgraded with `{ opus: 'high' }` saved on disk under v1 catalog.
    const root1 = await tempFolder('kettu-alias-migrate-started-')
    const file1 = agentOptionsFile(root1, () => {})
    await mkdir(path.dirname(file1.file), { recursive: true })
    await writeFile(
      file1.file,
      JSON.stringify({
        version: 1,
        agents: {
          'claude-code': {
            config: [MODE_OPTION, modelsV1, EFFORT_A],
            levels: { opus: EFFORT_A, 'claude-opus-4-6': EFFORT_A },
            remembered: { model: 'opus' },
            rememberedEfforts: { opus: 'high' },
            observedAt: 100,
          },
        },
      }),
    )
    const store1 = new AgentOptionsStore({ file: file1, changed: () => {} })
    await store1.load()

    // Refreshing via started() (including keepChoices refresh) migrates `opus` -> `claude-opus-4-6` first.
    store1.started(
      'claude-code',
      [MODE_OPTION, modelsV2, EFFORT_A],
      '/repo',
      undefined,
      undefined,
      {
        keepChoices: true,
      },
    )
    expect(store1.get('claude-code')?.rememberedEfforts).toEqual({ 'claude-opus-4-6': 'high' })
    expect(store1.rememberedEffortOf('claude-code', 'claude-opus-4-6', modelsV2)).toBe('high')
    expect(store1.rememberedEffortOf('claude-code', 'claude-opus-4-7', modelsV2)).toBeUndefined()
    expect(store1.rememberedEffortOf('claude-code', 'opus', modelsV2)).toBeUndefined()

    // Refreshing via opened() also migrates legacy alias keys, keeps existing concrete values, and leaves ambiguous aliases untouched.
    const modelsAmbiguous: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'opus',
      choices: [
        { value: 'opus', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
        { value: 'sonnet', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
        { value: 'ambig-a', name: 'Ambig A', modelId: 'shared-id' },
        { value: 'ambig-b', name: 'Ambig B', modelId: 'shared-id' },
      ],
    }
    const root2 = await tempFolder('kettu-alias-migrate-opened-')
    const file2 = agentOptionsFile(root2, () => {})
    await mkdir(path.dirname(file2.file), { recursive: true })
    await writeFile(
      file2.file,
      JSON.stringify({
        version: 1,
        agents: {
          'claude-code': {
            config: [MODE_OPTION, modelsAmbiguous, EFFORT_A],
            levels: {},
            remembered: {},
            rememberedEfforts: {
              opus: 'high',
              sonnet: 'low',
              'claude-sonnet-4-6': 'medium',
              'ambig-a': 'high',
            },
            observedAt: 100,
          },
        },
      }),
    )
    const store2 = new AgentOptionsStore({ file: file2, changed: () => {} })
    await store2.load()
    store2.opened('claude-code', [MODE_OPTION, modelsV2, EFFORT_A])

    expect(store2.get('claude-code')?.rememberedEfforts).toEqual({
      'claude-opus-4-6': 'high',
      sonnet: 'low',
      'claude-sonnet-4-6': 'medium',
      'ambig-a': 'high',
    })
  })
})
