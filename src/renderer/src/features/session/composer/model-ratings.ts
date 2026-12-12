// Speed, quality and cost from 1 to 5 for the model menu's bars. Illustrative only: no agent
// reports such numbers, so they come from this table by model family; unknown models get none.

export interface ModelRating {
  speed: number
  quality: number
  cost: number
}

const FAMILIES: readonly [RegExp, ModelRating][] = [
  [/fable/i, { speed: 1, quality: 5, cost: 5 }],
  [/opus/i, { speed: 2, quality: 5, cost: 4 }],
  [/sonnet/i, { speed: 4, quality: 4, cost: 3 }],
  [/haiku/i, { speed: 5, quality: 3, cost: 1 }],
  [/\bsol\b|-sol\b/i, { speed: 2, quality: 5, cost: 4 }],
  [/astra/i, { speed: 1, quality: 5, cost: 5 }],
  [/terra/i, { speed: 3, quality: 4, cost: 3 }],
  [/luna/i, { speed: 5, quality: 3, cost: 2 }],
  [/deepseek.*(?:reasoner|r1)/i, { speed: 2, quality: 4, cost: 1 }],
  [/deepseek.*(?:chat|v3)/i, { speed: 4, quality: 3, cost: 1 }],
  [/kimi.*turbo/i, { speed: 5, quality: 4, cost: 3 }],
  [/kimi|\bk2\b/i, { speed: 3, quality: 4, cost: 2 }],
  [/qwen.*coder/i, { speed: 4, quality: 4, cost: 2 }],
  [/qwen.*max/i, { speed: 3, quality: 4, cost: 2 }],
  [/glm.*air|glm.*flash/i, { speed: 5, quality: 3, cost: 1 }],
  [/glm/i, { speed: 3, quality: 4, cost: 2 }],
  [/doubao.*code|seed.*code/i, { speed: 4, quality: 4, cost: 1 }],
  [/minimax/i, { speed: 3, quality: 4, cost: 1 }],
  [/codestral|devstral/i, { speed: 4, quality: 4, cost: 1 }],
  [/mistral/i, { speed: 4, quality: 4, cost: 2 }],
  [/mimo/i, { speed: 5, quality: 3, cost: 1 }],
  [/flash|lite|turbo/i, { speed: 5, quality: 3, cost: 1 }],
  // Gemini 4 tiers (Carbon/Argon > Neon > Hydrogen) before generic /gemini/i fallback.
  [/(?:^|[^a-z0-9])(?:carbon|argon)(?:$|[^a-z0-9])/i, { speed: 2, quality: 5, cost: 4 }],
  [/(?:^|[^a-z0-9])neon(?:$|[^a-z0-9])/i, { speed: 3, quality: 4, cost: 3 }],
  [/(?:^|[^a-z0-9])hydrogen(?:$|[^a-z0-9])/i, { speed: 5, quality: 3, cost: 1 }],
  [/gemini/i, { speed: 3, quality: 5, cost: 3 }],
  [/nano/i, { speed: 5, quality: 2, cost: 1 }],
  [/mini/i, { speed: 5, quality: 3, cost: 1 }],
  [/deepseek/i, { speed: 3, quality: 4, cost: 1 }],
  [/qwen|qwq/i, { speed: 3, quality: 4, cost: 2 }],
  [/grok.*fast/i, { speed: 5, quality: 4, cost: 1 }],
  [/grok/i, { speed: 3, quality: 4, cost: 3 }],
  [/gpt-?oss/i, { speed: 4, quality: 3, cost: 1 }],
  [/codex/i, { speed: 3, quality: 4, cost: 3 }],
  [/gpt-?\d/i, { speed: 3, quality: 5, cost: 4 }],
  [/\bo[1345]\b|(?:^|[-/])o[1345](?:[-]|$)/i, { speed: 2, quality: 5, cost: 4 }],
]

const clamp = (n: number) => Math.min(5, Math.max(1, n))

/** The family's rating; an older version rates a step lower, a long context costs a step more. */
export function modelRating(
  choice: { value: string; name: string; older?: true },
  older = !!choice.older,
): ModelRating | null {
  const text = `${choice.value} ${choice.name}`
  const found = FAMILIES.find(([pattern]) => pattern.test(text))
  if (!found) return null
  const [, rating] = found
  const long = /\b1m\b|1m context|\[1m\]/i.test(text)
  return {
    speed: rating.speed,
    quality: clamp(rating.quality - (older ? 1 : 0)),
    cost: clamp(rating.cost + (long ? 1 : 0)),
  }
}
