// Built-in model catalog metadata: speed, quality, cost (1-5) and localized one-line descriptions
// for the unified model menu. Unknown models return null so no bars are drawn.

import { currentLocale } from '@renderer/lib/i18n'

export interface ModelRating {
  speed: number
  quality: number
  cost: number
}

interface CatalogEntry {
  pattern: RegExp
  rating: ModelRating
  en: string
  zh: string
}

const CATALOG: readonly CatalogEntry[] = [
  {
    pattern: /fable/i,
    rating: { speed: 1, quality: 5, cost: 5 },
    en: 'For your toughest challenges',
    zh: '适合最复杂和高难度的任务',
  },
  {
    pattern: /opus/i,
    rating: { speed: 2, quality: 5, cost: 4 },
    en: 'For complex work and everyday tasks',
    zh: '适合复杂工作和日常任务',
  },
  {
    pattern: /sonnet/i,
    rating: { speed: 4, quality: 4, cost: 3 },
    en: 'Most efficient for everyday coding',
    zh: '日常开发与推理均衡高效',
  },
  {
    pattern: /haiku/i,
    rating: { speed: 5, quality: 3, cost: 1 },
    en: 'Fastest for quick answers',
    zh: '响应最快，适合轻量任务',
  },
  {
    pattern: /\bsol\b|-sol\b/i,
    rating: { speed: 2, quality: 5, cost: 4 },
    en: 'Frontier model for complex coding',
    zh: '适合复杂编码与深度推理',
  },
  {
    pattern: /astra/i,
    rating: { speed: 1, quality: 5, cost: 5 },
    en: 'Highest capability for hard problems',
    zh: '旗舰推理能力，应对高难问题',
  },
  {
    pattern: /terra/i,
    rating: { speed: 3, quality: 4, cost: 3 },
    en: 'Balanced speed and coding quality',
    zh: '速度与代码质量均衡',
  },
  {
    pattern: /luna/i,
    rating: { speed: 5, quality: 3, cost: 2 },
    en: 'Fast and affordable for easier tasks',
    zh: '速度快、成本低，适合轻量任务',
  },
  {
    pattern: /deepseek.*(?:reasoner|r1)/i,
    rating: { speed: 2, quality: 4, cost: 1 },
    en: 'Thinks before answering, suited for complex tasks',
    zh: '先思考再回答，适合复杂任务',
  },
  {
    pattern: /deepseek.*(?:chat|v3)/i,
    rating: { speed: 4, quality: 3, cost: 1 },
    en: 'Everyday chat and coding, fast response',
    zh: '日常对话和写代码，响应快',
  },
  {
    pattern: /kimi.*turbo/i,
    rating: { speed: 5, quality: 4, cost: 3 },
    en: 'Faster Kimi K2 with higher throughput',
    zh: '更快的 Kimi K2，响应更迅速',
  },
  {
    pattern: /kimi|\bk2\b/i,
    rating: { speed: 3, quality: 4, cost: 2 },
    en: 'Long context, strong at coding and tool use',
    zh: '长上下文，擅长写代码和调用工具',
  },
  {
    pattern: /qwen.*coder/i,
    rating: { speed: 4, quality: 4, cost: 2 },
    en: 'Tuned for repository-scale coding',
    zh: '面向代码库级开发与重构优化',
  },
  {
    pattern: /qwen.*max/i,
    rating: { speed: 3, quality: 4, cost: 2 },
    en: 'Strong general reasoning and coding',
    zh: '通用推理与编程能力均衡',
  },
  {
    pattern: /glm.*air|glm.*flash/i,
    rating: { speed: 5, quality: 3, cost: 1 },
    en: 'Fast and cost-effective GLM model',
    zh: '响应快、性价比高的 GLM 模型',
  },
  {
    pattern: /glm/i,
    rating: { speed: 3, quality: 4, cost: 2 },
    en: 'Strong at coding and agentic tool calls',
    zh: '擅长编程和工具调用',
  },
  {
    pattern: /doubao.*code|seed.*code/i,
    rating: { speed: 4, quality: 4, cost: 1 },
    en: 'Tuned for coding with long context',
    zh: '面向编程优化，支持长上下文',
  },
  {
    pattern: /minimax/i,
    rating: { speed: 3, quality: 4, cost: 1 },
    en: 'Strong coding and agentic workflows at low cost',
    zh: '擅长编码与智能体任务，成本低',
  },
  {
    pattern: /codestral|devstral/i,
    rating: { speed: 4, quality: 4, cost: 1 },
    en: 'Fast code generation and editing',
    zh: '快速代码生成与编辑',
  },
  {
    pattern: /mistral/i,
    rating: { speed: 4, quality: 4, cost: 2 },
    en: 'Balanced general reasoning and coding',
    zh: '通用推理与编程均衡',
  },
  {
    pattern: /mimo/i,
    rating: { speed: 5, quality: 3, cost: 1 },
    en: 'Fast reasoning for everyday coding',
    zh: '响应迅速，适合日常编码推理',
  },
  {
    pattern: /flash|lite|turbo/i,
    rating: { speed: 5, quality: 3, cost: 1 },
    en: 'Fast and affordable for everyday tasks',
    zh: '速度快、成本低，适合日常任务',
  },
  // Gemini 4 tiers (Carbon/Argon > Neon > Hydrogen) before generic /gemini/i fallback.
  {
    pattern: /(?:^|[^a-z0-9])(?:carbon|argon)(?:$|[^a-z0-9])/i,
    rating: { speed: 2, quality: 5, cost: 4 },
    en: 'Most capable Gemini for complex work',
    zh: '旗舰 Gemini，适合复杂工作',
  },
  {
    pattern: /(?:^|[^a-z0-9])neon(?:$|[^a-z0-9])/i,
    rating: { speed: 3, quality: 4, cost: 3 },
    en: 'Balanced Gemini for agentic coding',
    zh: '均衡高效的智能体编程模型',
  },
  {
    pattern: /(?:^|[^a-z0-9])hydrogen(?:$|[^a-z0-9])/i,
    rating: { speed: 5, quality: 3, cost: 1 },
    en: 'Fastest and lightest Gemini tier',
    zh: '最快最轻量的 Gemini 档位',
  },
  {
    pattern: /gemini/i,
    rating: { speed: 3, quality: 5, cost: 3 },
    en: 'Long context for complex coding and analysis',
    zh: '超长上下文，适合复杂编码与分析',
  },
  {
    pattern: /nano/i,
    rating: { speed: 5, quality: 2, cost: 1 },
    en: 'Ultra-fast for lightweight tasks',
    zh: '超低延迟，适合极轻量任务',
  },
  {
    pattern: /mini/i,
    rating: { speed: 5, quality: 3, cost: 1 },
    en: 'Fast and cost-effective for everyday tasks',
    zh: '快速且经济，适合日常任务',
  },
  {
    pattern: /deepseek/i,
    rating: { speed: 3, quality: 4, cost: 1 },
    en: 'Strong coding and reasoning at low cost',
    zh: '编程与推理表现均衡，成本低',
  },
  {
    pattern: /qwen|qwq/i,
    rating: { speed: 3, quality: 4, cost: 2 },
    en: 'Strong coding and multilingual reasoning',
    zh: '擅长编程与多语言推理',
  },
  {
    pattern: /grok.*fast/i,
    rating: { speed: 5, quality: 4, cost: 1 },
    en: 'Fast agentic coding with low latency',
    zh: '低延迟快速编码模型',
  },
  {
    pattern: /grok/i,
    rating: { speed: 3, quality: 4, cost: 3 },
    en: 'Strong reasoning and coding capability',
    zh: '推理与编程能力强',
  },
  {
    pattern: /gpt-?oss/i,
    rating: { speed: 4, quality: 3, cost: 1 },
    en: 'Open-weight model for fast everyday tasks',
    zh: '开源权重模型，快速经济',
  },
  {
    pattern: /codex/i,
    rating: { speed: 3, quality: 4, cost: 3 },
    en: 'Built for autonomous coding tasks',
    zh: '专为自主编程任务优化',
  },
  {
    pattern: /gpt-?\d/i,
    rating: { speed: 3, quality: 5, cost: 4 },
    en: 'Complex coding and long-horizon tasks',
    zh: '适合复杂编码和长任务',
  },
  {
    pattern: /\bo[1345]\b|(?:^|[-/])o[1345](?:[-]|$)/i,
    rating: { speed: 2, quality: 5, cost: 4 },
    en: 'Deep reasoning for hard problems',
    zh: '深度推理，适合高难度问题',
  },
]

const clamp = (n: number) => Math.min(5, Math.max(1, n))

/** The family's rating; an older version rates a step lower, a long context costs a step more. */
export function modelRating(
  choice: { value: string; name: string; older?: true },
  older = !!choice.older,
): ModelRating | null {
  const text = `${choice.value} ${choice.name}`
  const found = CATALOG.find((entry) => entry.pattern.test(text))
  if (!found) return null
  const long = /\b1m\b|1m context|\[1m\]/i.test(text)
  return {
    speed: found.rating.speed,
    quality: clamp(found.rating.quality - (older ? 1 : 0)),
    cost: clamp(found.rating.cost + (long ? 1 : 0)),
  }
}

/** Localized one-line description from Kettu's built-in model catalog; null for unknown models. */
export function modelCatalogDescription(modelId: string, name?: string): string | null {
  const text = `${modelId} ${name ?? ''}`
  const found = CATALOG.find((entry) => entry.pattern.test(text))
  if (!found) return null
  return currentLocale().toLowerCase().startsWith('zh') ? found.zh : found.en
}
