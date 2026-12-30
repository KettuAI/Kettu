import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ContextBreakdown } from '@shared/context'
import {
  applyAutoCompactToBreakdown,
  readAutoCompactPolicy,
  resolveEffectiveAutoCompact,
} from './effective-window'

let tempDir: string | null = null

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true })
    tempDir = null
  }
})

async function makeTempFile(name: string, content: string): Promise<string> {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-compact-effective-'))
  const file = path.join(tempDir, name)
  await writeFile(file, content, 'utf8')
  return file
}

describe('resolveEffectiveAutoCompact', () => {
  it('resolves window and trigger units only when strictly below modelSize', () => {
    expect(resolveEffectiveAutoCompact({ unit: 'window', all: 500_000 }, 1_000_000)).toBe(500_000)
    expect(resolveEffectiveAutoCompact({ unit: 'window', all: 500_000 }, 500_000)).toBeNull()
    expect(resolveEffectiveAutoCompact({ unit: 'window', all: 500_000 }, 200_000)).toBeNull()

    expect(resolveEffectiveAutoCompact({ unit: 'trigger', all: 120_000 }, 258_400)).toBe(120_000)
    expect(resolveEffectiveAutoCompact({ unit: 'trigger', all: 300_000 }, 258_400)).toBeNull()
    expect(resolveEffectiveAutoCompact({ unit: 'trigger', all: null }, 258_400)).toBeNull()
  })

  it('resolves percent unit (Gemini, Qwen, DeepSeek, Antigravity, etc.) against modelSize', () => {
    expect(resolveEffectiveAutoCompact({ unit: 'percent', all: 50 }, 1_000_000)).toBe(500_000)
    expect(resolveEffectiveAutoCompact({ unit: 'percent', all: 70 }, 512_000)).toBe(358_400)
    expect(resolveEffectiveAutoCompact({ unit: 'percent', all: 100 }, 1_000_000)).toBeNull()
    expect(resolveEffectiveAutoCompact({ unit: 'percent', all: 0 }, 1_000_000)).toBeNull()
  })

  it('resolves reserve unit for numeric tokens, percent strings, and per-model overrides (OpenCode, Pi)', () => {
    expect(resolveEffectiveAutoCompact({ unit: 'reserve', all: 64_000 }, 200_000)).toBe(136_000)
    expect(resolveEffectiveAutoCompact({ unit: 'reserve', all: 200_000 }, 200_000)).toBeNull()
    expect(
      resolveEffectiveAutoCompact({ unit: 'reserve', all: null, allOther: '15%' }, 1_000_000),
    ).toBe(850_000)

    const piModels = new Map([['anthropic/claude-sonnet-4-5', { value: 150_000 }]])
    const policy = { unit: 'reserve' as const, all: 16_384, models: piModels }
    expect(resolveEffectiveAutoCompact(policy, 1_048_576, 'anthropic/claude-sonnet-4-5')).toBe(
      898_576,
    )
    expect(resolveEffectiveAutoCompact(policy, 200_000, 'openai/gpt-5')).toBe(183_616)
  })
})

describe('readAutoCompactPolicy', () => {
  it('reads file-based harness settings across JSON, TOML, YAML, and DeepSeek Cordis patch', async () => {
    const codebuddyFile = await makeTempFile(
      'settings.json',
      JSON.stringify({ autoCompactWindow: 400_000 }),
    )
    expect(await readAutoCompactPolicy('codebuddy', codebuddyFile)).toEqual({
      unit: 'window',
      all: 400_000,
    })

    const geminiFile = await makeTempFile(
      'gemini.json',
      JSON.stringify({ model: { compressionThreshold: 0.6 } }),
    )
    expect(await readAutoCompactPolicy('gemini', geminiFile)).toEqual({
      unit: 'percent',
      all: 60,
    })

    const dshFile = await makeTempFile(
      'cordis.patch.yml',
      '- id: compaction-basic\n  config:\n    thresholdRatio: 0.75\n',
    )
    expect(await readAutoCompactPolicy('deepseek', dshFile)).toEqual({
      unit: 'percent',
      all: 75,
    })
  })

  it('returns null when OpenCode or Pi explicitly disables auto-compaction', async () => {
    const opencodeDisabled = await makeTempFile(
      'opencode.json',
      JSON.stringify({ compaction: { auto: false, buffer: 32_000 } }),
    )
    expect(await readAutoCompactPolicy('opencode', opencodeDisabled)).toBeNull()

    const opencodePercent = await makeTempFile(
      'opencode-pct.json',
      JSON.stringify({ compaction: { buffer: '15%' } }),
    )
    expect(await readAutoCompactPolicy('opencode', opencodePercent)).toEqual({
      unit: 'reserve',
      all: null,
      allOther: '15%',
    })

    const piDisabled = await makeTempFile(
      'pi-disabled.json',
      JSON.stringify({ compaction: { enabled: false, reserveTokens: 64_000 } }),
    )
    expect(await readAutoCompactPolicy('pi', piDisabled)).toBeNull()

    const piPerModel = await makeTempFile(
      'pi.json',
      JSON.stringify({
        compaction: {
          enabled: true,
          reserveTokens: 32_000,
          modelOverrides: { 'anthropic/claude-opus-4': { reserveTokens: 120_000 } },
        },
      }),
    )
    const piPolicy = await readAutoCompactPolicy('pi', piPerModel)
    expect(piPolicy?.unit).toBe('reserve')
    expect(piPolicy?.all).toBe(32_000)
    expect(piPolicy?.models?.get('anthropic/claude-opus-4')).toEqual({ value: 120_000 })
  })
})

describe('applyAutoCompactToBreakdown', () => {
  it('recomputes category shares and Free space against autoCompactWindow while keeping model size', () => {
    const base: ContextBreakdown = {
      model: 'gemini-4-neon',
      used: 300_000,
      size: 512_000,
      categories: [
        { name: 'Messages', tokens: 250_000, share: 250_000 / 512_000 },
        { name: 'System tools', tokens: 50_000, share: 50_000 / 512_000 },
        { name: 'Free space', tokens: 212_000, share: 212_000 / 512_000 },
      ],
      lists: [],
      observedAt: 1000,
    }
    const narrowed = applyAutoCompactToBreakdown(base, 358_400)
    expect(narrowed.size).toBe(512_000)
    expect(narrowed.autoCompactWindow).toBe(358_400)
    expect(narrowed.categories.find((c) => c.name === 'Free space')?.tokens).toBe(58_400)
    expect(narrowed.categories.find((c) => c.name === 'Messages')?.share).toBeCloseTo(
      250_000 / 358_400,
    )

    const restored = applyAutoCompactToBreakdown(narrowed, null)
    expect(restored.autoCompactWindow).toBeUndefined()
    expect(restored.categories.find((c) => c.name === 'Free space')?.tokens).toBe(212_000)
  })
})
