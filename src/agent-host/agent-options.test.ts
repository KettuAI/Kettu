// Core storage invariants for AgentOptionsStore: preserving cached model catalogs against
// degraded Antigravity mode-only configs emitted during transient network failures.

import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from './agent-options'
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
})
