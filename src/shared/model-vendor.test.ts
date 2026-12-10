import { describe, expect, it } from 'vitest'
import { matchModelVendor, resolveModelMark } from './model-vendor'

describe('resolveModelMark — OpenCode Zen confirmed free models', () => {
  it('maps every confirmed OpenCode Zen free model with canonical_id and family metadata', () => {
    expect(
      resolveModelMark(
        {
          value: 'opencode/mimo-v2.6-flash-free',
          name: 'MiMo-V2.6-Flash Free',
          provider: 'opencode',
          canonicalId: 'xiaomi/mimo-v2.6-flash',
          family: 'mimo-flash-free',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'xiaomi' })

    expect(
      resolveModelMark(
        {
          value: 'opencode/nemotron-3.5-lightning-free',
          name: 'Nemotron 3.5 Lightning Free',
          provider: 'opencode',
          canonicalId: 'nvidia/nemotron-3.5-lightning',
          family: 'nemotron-lightning-free',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'nvidia' })

    expect(
      resolveModelMark(
        {
          value: 'opencode/nemotron-3.5-super-vl-free',
          name: 'Nemotron 3.5 Super VL Free',
          provider: 'opencode',
          canonicalId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          family: 'nemotron-super-free',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'nvidia' })

    expect(
      resolveModelMark(
        {
          value: 'opencode/hy4-flash-free',
          name: 'Hy4 flash Free',
          provider: 'opencode',
          canonicalId: 'tencent/hy4-flash',
          family: 'hy-flash-free',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'tencent' })

    expect(
      resolveModelMark(
        {
          value: 'opencode/flint-40b-free',
          name: 'Flint 40B Free',
          provider: 'opencode',
          canonicalId: 'recursive/flint',
          family: 'flint-free',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'recursive' })

    expect(
      resolveModelMark(
        {
          value: 'opencode/subq-savant-1.4-free',
          name: 'SubQ Savant 1.4 Free',
          provider: 'opencode',
          canonicalId: 'subquadratic/subq-savant-1.4',
          family: 'subq-savant',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'subquadratic' })
  })

  it('matches the same OpenCode Zen and local Ollama models even without canonical_id metadata', () => {
    const cases = [
      { value: 'opencode/mimo-v2.6-flash-free', name: 'MiMo-V2.6-Flash Free', expected: 'xiaomi' },
      { value: 'local-ollama/mimo-v2.6-pro', name: 'MiMo V2.6 Pro', expected: 'xiaomi' },
      { value: 'ollama/mimo-v2.6-pro:latest', name: 'MiMo V2.6 Pro', expected: 'xiaomi' },
      { value: 'mimo-v2-omni', name: 'MiMo V2 Omni', expected: 'xiaomi' },
      {
        value: 'opencode/nemotron-3.5-lightning-free',
        name: 'Nemotron 3.5 Lightning Free',
        expected: 'nvidia',
      },
      {
        value: 'opencode/nemotron-3.5-super-vl-free',
        name: 'Nemotron 3.5 Super VL Free',
        expected: 'nvidia',
      },
      { value: 'nvidia/llama-3.3-nemotron-super-49b', name: 'Nemotron Super', expected: 'nvidia' },
      { value: 'opencode/hy4-flash-free', name: 'Hy4 flash Free', expected: 'tencent' },
      { value: 'openrouter/tencent/hunyuan-turbos-latest', name: 'Hunyuan', expected: 'tencent' },
      { value: 'opencode/hy-4.0-pro', name: 'HY-4.0 Pro', expected: 'tencent' },
      { value: 'opencode/flint-40b-free', name: 'Flint 40B Free', expected: 'recursive' },
      {
        value: 'opencode/flint-v1.1-free',
        name: 'Flint 1.1 Free',
        family: 'flint-free',
        expected: 'recursive',
      },
      { value: 'RecursiveSI/flint', name: 'Flint', expected: 'recursive' },
      {
        value: 'opencode/subq-savant-1.4-free',
        name: 'SubQ Savant 1.4 Free',
        expected: 'subquadratic',
      },
      { value: 'subquadratic/savant', name: 'Savant', expected: 'subquadratic' },
    ] as const

    for (const item of cases) {
      expect(
        resolveModelMark(
          {
            value: item.value,
            name: item.name,
            ...('family' in item ? { family: item.family } : {}),
          },
          'opencode',
        ),
      ).toEqual({ kind: 'vendor', vendor: item.expected })
    }
  })

  it('prefers canonical_id and upstream family over display name or aggregator prefix', () => {
    expect(
      resolveModelMark(
        {
          value: 'opencode/custom-alias',
          name: 'Fast Free Model',
          provider: 'opencode',
          canonicalId: 'xiaomi/mimo-v2.6-flash',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'xiaomi' })

    expect(
      resolveModelMark(
        {
          value: 'opencode/custom-alias',
          name: 'Fast Free Model',
          provider: 'opencode',
          family: 'hy-flash-free',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'tencent' })

    expect(
      resolveModelMark(
        {
          value: 'opencode/veo-3.1',
          name: 'Veo 3.1',
          provider: 'opencode',
          canonicalId: 'google/veo-3.1-generate-preview',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'harness', harness: 'antigravity' })

    expect(
      resolveModelMark(
        {
          value: 'openrouter/nvidia/custom-endpoint',
          name: 'Custom Endpoint',
        },
        'opencode',
      ),
    ).toEqual({ kind: 'vendor', vendor: 'nvidia' })
  })
})

describe('resolveModelMark — stealth and unknown models fallback', () => {
  it('uses the neutral model mark for OpenCode Zen stealth models under multi-vendor aggregators', () => {
    const stealth = [
      { value: 'opencode/big-pickle', name: 'Big Pickle', family: 'big-pickle' },
      { value: 'opencode/tidepool-alpha-free', name: 'Tidepool Alpha Free' },
      { value: 'opencode/seaglass-alpha-free', name: 'Seaglass Alpha Free' },
      { value: 'opencode/iceman-free', name: 'Iceman Free' },
      { value: 'opencode/tinsel-alpha-free', name: 'Tinsel Alpha Free' },
      {
        value: 'opencode/jev-1.13-free',
        name: 'Jev 1.13 Free',
        canonicalId: 'typesafe/jev-1.13.0',
        family: 'jev-free',
      },
      { value: 'local-ollama/llama3.3:70b', name: 'Llama 3.3 70B' },
      { value: 'openai-compat/big-pickle', name: 'Big Pickle' },
    ]

    for (const model of stealth) {
      expect(resolveModelMark(model, 'opencode')).toEqual({ kind: 'neutral' })
      expect(resolveModelMark(model, 'pi')).toEqual({ kind: 'neutral' })
      expect(resolveModelMark(model, 'cline')).toEqual({ kind: 'neutral' })
    }
  })

  it('keeps the original vendor mark on single-vendor harnesses when a model name is unrecognized', () => {
    expect(
      resolveModelMark({ value: 'custom-preview', name: 'Custom Preview' }, 'claude-code'),
    ).toEqual({ kind: 'harness', harness: 'claude-code' })

    expect(
      resolveModelMark({ value: 'custom-preview', name: 'Custom Preview' }, 'codex~work'),
    ).toEqual({ kind: 'harness', harness: 'codex' })

    expect(
      resolveModelMark({ value: 'custom-preview', name: 'Custom Preview' }, 'deepseek'),
    ).toEqual({ kind: 'harness', harness: 'deepseek' })

    expect(resolveModelMark(null, 'opencode')).toEqual({ kind: 'harness', harness: 'opencode' })
    expect(
      resolveModelMark({ value: 'default', name: 'Default', isDefault: true }, 'opencode'),
    ).toEqual({ kind: 'harness', harness: 'opencode' })
  })
})

describe('resolveModelMark — existing vendors and false-positive guards', () => {
  it('preserves existing harness vendor mappings and own-harness preference for Google', () => {
    expect(
      resolveModelMark(
        { value: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free · Codex' },
        'opencode',
      ),
    ).toEqual({ kind: 'harness', harness: 'deepseek' })

    expect(resolveModelMark({ value: 'opencode/glm-5.3', name: 'GLM-5.3' }, 'opencode')).toEqual({
      kind: 'harness',
      harness: 'glm',
    })

    expect(resolveModelMark({ value: 'opencode/kimi-k3', name: 'Kimi K3' }, 'opencode')).toEqual({
      kind: 'harness',
      harness: 'kimi',
    })

    expect(
      resolveModelMark({ value: 'opencode/mistral-large-4', name: 'Mistral Large 4' }, 'opencode'),
    ).toEqual({ kind: 'harness', harness: 'mistral-vibe' })

    expect(
      resolveModelMark(
        { value: 'opencode/muse-ember-1.1-free', name: 'Muse Ember 1.1 Free' },
        'opencode',
      ),
    ).toEqual({ kind: 'harness', harness: 'muse' })

    expect(resolveModelMark({ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, 'gemini')).toEqual({
      kind: 'harness',
      harness: 'gemini',
    })

    expect(
      resolveModelMark({ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, 'antigravity'),
    ).toEqual({ kind: 'harness', harness: 'antigravity' })

    expect(
      resolveModelMark(
        { value: 'opencode/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        'opencode',
      ),
    ).toEqual({ kind: 'harness', harness: 'antigravity' })
  })

  it('does not misclassify hy-prefix lookalikes or unrelated words as Tencent or Xiaomi', () => {
    expect(
      matchModelVendor({ value: 'opencode/hybrid-alpha', name: 'Hybrid Alpha' }, 'opencode'),
    ).toBeNull()
    expect(matchModelVendor({ value: 'opencode/hyper-1', name: 'Hyper 1' }, 'opencode')).toBeNull()
    expect(
      matchModelVendor({ value: 'opencode/python-coder', name: 'Python Coder' }, 'opencode'),
    ).toBeNull()
    expect(
      matchModelVendor({ value: 'opencode/mimosa-1', name: 'Mimosa 1' }, 'opencode'),
    ).toBeNull()
    expect(
      matchModelVendor({ value: 'opencode/flintstone-1', name: 'Flintstone 1' }, 'opencode'),
    ).toBeNull()
    expect(
      matchModelVendor({ value: 'meta/llama-3.3-70b', name: 'Llama 3.3 70B' }, 'opencode'),
    ).toBeNull()
  })
})
