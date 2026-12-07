import { describe, expect, it } from 'vitest'
import { modelRating } from '@renderer/features/session/composer/model-ratings'

describe('modelRating 对 Gemini 4 系列模型的分级评分', () => {
  it('准确区分 Neon、Carbon、Argon、Hydrogen 四个档位', () => {
    expect(modelRating({ value: 'gemini-4-neon', name: 'Gemini 4 Neon' })).toEqual({
      speed: 2,
      quality: 5,
      cost: 4,
    })
    expect(modelRating({ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' })).toEqual({
      speed: 3,
      quality: 4,
      cost: 3,
    })
    expect(modelRating({ value: 'gemini-4-argon', name: 'Gemini 4 Argon' })).toEqual({
      speed: 4,
      quality: 4,
      cost: 2,
    })
    expect(modelRating({ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' })).toEqual({
      speed: 5,
      quality: 3,
      cost: 1,
    })
  })

  it('兼容大小写、effort 后缀、括号显示名、下划线及 Orchestrator 命名', () => {
    expect(modelRating({ value: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' })).toEqual({
      speed: 2,
      quality: 5,
      cost: 4,
    })
    expect(
      modelRating({ value: 'GEMINI-4-HYDROGEN-MEDIUM', name: 'Gemini 4 Hydrogen (Medium)' }),
    ).toEqual({
      speed: 5,
      quality: 3,
      cost: 1,
    })
    expect(
      modelRating({ value: 'gemini-4.0-carbon-high', name: 'Gemini 4.0 Carbon (High)' }),
    ).toEqual({
      speed: 3,
      quality: 4,
      cost: 3,
    })
    expect(modelRating({ value: 'gemini_4_argon', name: 'GEMINI 4 ARGON' })).toEqual({
      speed: 4,
      quality: 4,
      cost: 2,
    })
    expect(modelRating({ value: 'orchestrator-neon', name: 'Orchestrator (Neon)' })).toEqual({
      speed: 2,
      quality: 5,
      cost: 4,
    })
  })

  it('通过边界匹配避免误命中包含子串的其他模型名', () => {
    // 含 neon/carbon/argon/hydrogen 子串的未知模型不应被误判为 Gemini 4。
    expect(modelRating({ value: 'neonic-1', name: 'Neonic 1' })).toBeNull()
    expect(modelRating({ value: 'doneon-pro', name: 'Doneon Pro' })).toBeNull()
    expect(modelRating({ value: 'bicarbonate-v2', name: 'Bicarbonate v2' })).toBeNull()
    expect(modelRating({ value: 'hydrocarbon-7b', name: 'Hydrocarbon 7B' })).toBeNull()
    expect(modelRating({ value: 'jargon-xl', name: 'Jargon XL' })).toBeNull()
    expect(modelRating({ value: 'argon2-chat', name: 'Argon2 Chat' })).toBeNull()
    expect(modelRating({ value: 'hydrogenase-v1', name: 'Hydrogenase v1' })).toBeNull()

    // 含子串的 Gemini 变体仍应落到通用 /gemini/i 兜底，而非误命中 argon。
    expect(modelRating({ value: 'gemini-paragon', name: 'Gemini Paragon' })).toEqual({
      speed: 3,
      quality: 5,
      cost: 3,
    })
  })

  it('与 flash/lite/turbo、older 及 1m 规则组合时表现符合预期', () => {
    // 快速档关键词位于 Gemini 4 规则之前，组合变体优先按快速档评分。
    expect(modelRating({ value: 'gemini-4-carbon-lite', name: 'Gemini 4 Carbon Lite' })).toEqual({
      speed: 5,
      quality: 3,
      cost: 1,
    })
    expect(modelRating({ value: 'gemini-4-neon-flash', name: 'Gemini 4 Neon Flash' })).toEqual({
      speed: 5,
      quality: 3,
      cost: 1,
    })
    expect(modelRating({ value: 'gemini-4-argon-turbo', name: 'Gemini 4 Argon Turbo' })).toEqual({
      speed: 5,
      quality: 3,
      cost: 1,
    })

    // older 将 quality 降低一档（支持 choice.older 与显式传参）。
    expect(modelRating({ value: 'gemini-4-neon', name: 'Gemini 4 Neon', older: true })).toEqual({
      speed: 2,
      quality: 4,
      cost: 4,
    })
    expect(modelRating({ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }, true)).toEqual({
      speed: 5,
      quality: 2,
      cost: 1,
    })

    // 1M 长上下文将 cost 提高一档，并在 5 分处封顶。
    expect(modelRating({ value: 'gemini-4-neon-1m', name: 'Gemini 4 Neon (1M context)' })).toEqual({
      speed: 2,
      quality: 5,
      cost: 5,
    })
    expect(modelRating({ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon [1M]' })).toEqual({
      speed: 3,
      quality: 4,
      cost: 4,
    })
    expect(
      modelRating({ value: 'gemini-4-argon-1m', name: 'Gemini 4 Argon (1M context)' }, true),
    ).toEqual({
      speed: 4,
      quality: 3,
      cost: 3,
    })
    expect(
      modelRating({ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (1M context)' }, true),
    ).toEqual({
      speed: 5,
      quality: 2,
      cost: 2,
    })
  })

  it('不回归普通 Gemini 3 系列模型与未知模型', () => {
    expect(modelRating({ value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' })).toEqual({
      speed: 3,
      quality: 5,
      cost: 3,
    })
    expect(modelRating({ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' })).toEqual({
      speed: 5,
      quality: 3,
      cost: 1,
    })
    expect(modelRating({ value: 'unknown-model', name: 'Unknown Model' })).toBeNull()
  })
})
