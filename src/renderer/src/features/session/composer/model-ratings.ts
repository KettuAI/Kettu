// Speed, quality and cost from 1 to 5 for the model menu's bars. Illustrative only: no agent
// reports such numbers, so they come from this table by model family; unknown models get none.

export interface ModelRating {
  speed: number
  quality: number
  cost: number
}

const FAMILIES: [RegExp, ModelRating][] = [
  [/fable/i, { speed: 1, quality: 5, cost: 5 }],
  [/opus/i, { speed: 2, quality: 5, cost: 4 }],
  [/sonnet/i, { speed: 4, quality: 4, cost: 3 }],
  [/haiku/i, { speed: 5, quality: 3, cost: 1 }],
  [/\bsol\b|-sol\b/i, { speed: 2, quality: 5, cost: 4 }],
  [/astra/i, { speed: 1, quality: 5, cost: 5 }],
  [/terra/i, { speed: 3, quality: 4, cost: 3 }],
  [/luna/i, { speed: 5, quality: 3, cost: 2 }],
  // A vendor's fast tier, such as DeepSeek or Gemini Flash, before the vendor's own row.
  [/flash|lite|turbo/i, { speed: 5, quality: 3, cost: 1 }],
  // Gemini 4 系列模型分级（Carbon/Argon 旗舰顶配 > Neon 均衡中上位 > Hydrogen 高速低成本），
  // 使用非字母数字边界避免误匹配包含子串的其他模型名，并置于 /gemini/i 兜底规则之前。
  [/(?:^|[^a-z0-9])carbon(?:$|[^a-z0-9])/i, { speed: 2, quality: 5, cost: 4 }],
  [/(?:^|[^a-z0-9])argon(?:$|[^a-z0-9])/i, { speed: 2, quality: 5, cost: 4 }],
  [/(?:^|[^a-z0-9])neon(?:$|[^a-z0-9])/i, { speed: 3, quality: 4, cost: 3 }],
  [/(?:^|[^a-z0-9])hydrogen(?:$|[^a-z0-9])/i, { speed: 5, quality: 3, cost: 1 }],
  // Before the mini row, which their names contain.
  [/gemini/i, { speed: 3, quality: 5, cost: 3 }],
  [/minimax/i, { speed: 3, quality: 4, cost: 1 }],
  [/nano/i, { speed: 5, quality: 2, cost: 1 }],
  [/mini/i, { speed: 5, quality: 3, cost: 1 }],
  [/deepseek/i, { speed: 3, quality: 4, cost: 1 }],
  [/kimi|\bk2\b/i, { speed: 3, quality: 4, cost: 2 }],
  [/qwen/i, { speed: 3, quality: 4, cost: 2 }],
  [/glm/i, { speed: 3, quality: 4, cost: 2 }],
  [/grok/i, { speed: 3, quality: 4, cost: 3 }],
  [/gpt-?oss/i, { speed: 4, quality: 3, cost: 1 }],
  [/codex/i, { speed: 3, quality: 4, cost: 3 }],
  [/gpt-?\d/i, { speed: 3, quality: 4, cost: 3 }],
  [/\bo[134]\b/i, { speed: 2, quality: 5, cost: 4 }],
]

const clamp = (n: number) => Math.min(5, Math.max(1, n))

/** The family's rating; an older version rates a step lower, a long context costs a step more. */
export function modelRating(
  choice: { value: string; name: string; older?: true },
  older = !!choice.older,
): ModelRating | null {
  const text = `${choice.value} ${choice.name}`
  const found = FAMILIES.find(([pattern]) => pattern.test(text))?.[1]
  if (!found) return null
  const long = /\b1m\b|1m context|\[1m\]/i.test(text)
  return {
    speed: found.speed,
    quality: clamp(found.quality - (older ? 1 : 0)),
    cost: clamp(found.cost + (long ? 1 : 0)),
  }
}
