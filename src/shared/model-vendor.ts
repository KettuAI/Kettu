// Model vendor resolution decoupled from HarnessId: matches upstream canonical_id, family,
// model ID and display name to either a harness brand mark or a standalone model vendor mark,
// falling back to a neutral model icon for unknown/stealth models on multi-vendor aggregators.

import { harnessOf, isMultiVendorAgent, type AgentId, type HarnessId } from './agents'

/** Model vendors that have a brand mark without a dedicated coding-agent harness. */
export type StandaloneModelVendorId = 'xiaomi' | 'nvidia' | 'tencent' | 'recursive' | 'subquadratic'

/** What `ModelMark` draws: a harness mark, a standalone vendor mark, or a neutral model icon. */
export type ModelMarkResolution =
  | { kind: 'harness'; harness: HarnessId }
  | { kind: 'vendor'; vendor: StandaloneModelVendorId }
  | { kind: 'neutral' }

/** Model metadata consulted to identify the upstream vendor. */
export interface ModelMarkInput {
  value: string
  name?: string
  provider?: string
  modelId?: string
  canonicalId?: string
  family?: string
  isDefault?: boolean
}

type VendorTarget =
  | { kind: 'harness'; harnesses: readonly HarnessId[] }
  | { kind: 'vendor'; vendor: StandaloneModelVendorId }

const HARNESS_TARGET = (harnesses: readonly HarnessId[]): VendorTarget => ({
  kind: 'harness',
  harnesses,
})

const VENDOR_TARGET = (vendor: StandaloneModelVendorId): VendorTarget => ({
  kind: 'vendor',
  vendor,
})

const TARGETS = {
  anthropic: HARNESS_TARGET(['claude-code']),
  deepseek: HARNESS_TARGET(['deepseek']),
  google: HARNESS_TARGET(['antigravity', 'gemini']),
  moonshot: HARNESS_TARGET(['kimi']),
  zhipu: HARNESS_TARGET(['glm']),
  xai: HARNESS_TARGET(['grok']),
  minimax: HARNESS_TARGET(['minimax']),
  qwen: HARNESS_TARGET(['qwen']),
  mistral: HARNESS_TARGET(['mistral-vibe']),
  muse: HARNESS_TARGET(['muse']),
  openai: HARNESS_TARGET(['codex']),
  xiaomi: VENDOR_TARGET('xiaomi'),
  nvidia: VENDOR_TARGET('nvidia'),
  tencent: VENDOR_TARGET('tencent'),
  recursive: VENDOR_TARGET('recursive'),
  subquadratic: VENDOR_TARGET('subquadratic'),
} as const

// Exact vendor namespace prefixes (from `canonical_id` such as `xiaomi/mimo-v2.6-flash` or
// single-vendor provider segments such as `nvidia/...`). Multi-vendor aggregators (`opencode`,
// `ollama`, `openrouter`, custom proxies) are intentionally excluded so unknown models fall back
// cleanly to the neutral icon.
const VENDOR_PREFIXES: Readonly<Record<string, VendorTarget>> = {
  anthropic: TARGETS.anthropic,
  claude: TARGETS.anthropic,
  deepseek: TARGETS.deepseek,
  google: TARGETS.google,
  gemini: TARGETS.google,
  moonshot: TARGETS.moonshot,
  moonshotai: TARGETS.moonshot,
  kimi: TARGETS.moonshot,
  zhipu: TARGETS.zhipu,
  zhipuai: TARGETS.zhipu,
  glm: TARGETS.zhipu,
  xai: TARGETS.xai,
  'x-ai': TARGETS.xai,
  grok: TARGETS.xai,
  minimax: TARGETS.minimax,
  qwen: TARGETS.qwen,
  mistral: TARGETS.mistral,
  mistralai: TARGETS.mistral,
  muse: TARGETS.muse,
  openai: TARGETS.openai,
  xiaomi: TARGETS.xiaomi,
  mimo: TARGETS.xiaomi,
  nvidia: TARGETS.nvidia,
  tencent: TARGETS.tencent,
  hunyuan: TARGETS.tencent,
  recursive: TARGETS.recursive,
  recursivesi: TARGETS.recursive,
  subquadratic: TARGETS.subquadratic,
  subq: TARGETS.subquadratic,
}

// Pattern rules matched against canonical_id, family, bare model id and display name.
// DeepSeek comes before OpenAI, since a route's name can end in "Codex".
const VENDOR_PATTERNS: readonly [RegExp, VendorTarget][] = [
  [/claude|\bfable\b|\bopus\b|\bsonnet\b|\bhaiku\b/i, TARGETS.anthropic],
  [/deepseek/i, TARGETS.deepseek],
  [/gemini|gemma/i, TARGETS.google],
  [/kimi|moonshot/i, TARGETS.moonshot],
  [/\bglm|zhipu/i, TARGETS.zhipu],
  [/grok/i, TARGETS.xai],
  [/minimax/i, TARGETS.minimax],
  [/qwen/i, TARGETS.qwen],
  [/mistral|devstral|codestral|magistral/i, TARGETS.mistral],
  [/\bmuse\b/i, TARGETS.muse],
  [/\bxiaomi\b|\bmimo(?:\d|v\d|\b)/i, TARGETS.xiaomi],
  [/\bnvidia\b|nemotron/i, TARGETS.nvidia],
  [
    /\btencent\b|hunyuan|\bhy-?\d|\bhy-(?:flash|turbo|pro|lite|vision|large|mini|reasoning|think)\b/i,
    TARGETS.tencent,
  ],
  [/\brecursive(?:si)?\b|\bflint(?:\d|\b)/i, TARGETS.recursive],
  [/\bsubquadratic\b|\bsubq\b/i, TARGETS.subquadratic],
  [/gpt|openai|codex|\bo[1-9]\b|\bastra\b|\bsol\b|\bterra\b|\bluna\b/i, TARGETS.openai],
]

function realizeTarget(
  target: VendorTarget,
  own: HarnessId,
): Exclude<ModelMarkResolution, { kind: 'neutral' }> {
  if (target.kind === 'vendor') return { kind: 'vendor', vendor: target.vendor }
  return {
    kind: 'harness',
    harness: target.harnesses.includes(own) ? own : target.harnesses[0]!,
  }
}

function matchPattern(text: string | undefined): VendorTarget | null {
  const trimmed = text?.trim()
  if (!trimmed) return null
  return VENDOR_PATTERNS.find(([pattern]) => pattern.test(trimmed))?.[1] ?? null
}

function matchNamespacePrefix(raw: string | undefined, includeLeaf = false): VendorTarget | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const parts = trimmed
    .split('/')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  const namespaces = includeLeaf ? parts : parts.slice(0, -1)
  for (let i = namespaces.length - 1; i >= 0; i--) {
    const found = VENDOR_PREFIXES[namespaces[i]!]
    if (found) return found
  }
  return null
}

function bareModelId(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return ''
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

function baseModelName(name: string | undefined): string {
  if (!name) return ''
  const withoutQualifier = name.split(/\s+[·(]/)[0]?.trim() ?? ''
  return bareModelId(withoutQualifier)
}

/**
 * Matches a model's upstream vendor using priority order:
 * 1. `canonicalId` (exact vendor prefix, then pattern)
 * 2. upstream `family`
 * 3. bare model ID (`modelId`, then `value` after last `/`)
 * 4. display `name` (without qualifier)
 * 5. explicit vendor namespace prefix in `modelId`, `value`, or `provider`
 */
export function matchModelVendor(
  input: ModelMarkInput,
  own: HarnessId,
): Exclude<ModelMarkResolution, { kind: 'neutral' }> | null {
  const target =
    matchNamespacePrefix(input.canonicalId) ??
    matchPattern(input.canonicalId) ??
    matchPattern(input.family) ??
    matchPattern(bareModelId(input.modelId)) ??
    matchPattern(bareModelId(input.value)) ??
    matchPattern(baseModelName(input.name)) ??
    matchNamespacePrefix(input.modelId) ??
    matchNamespacePrefix(input.value) ??
    matchNamespacePrefix(input.provider, true)

  return target ? realizeTarget(target, own) : null
}

/**
 * Resolves the mark for a model row or button:
 * - Known model vendor -> its vendor mark (harness mark or standalone brand mark).
 * - Unknown / stealth model on a multi-vendor aggregator (OpenCode, Ollama, Pi, ...) -> neutral
 *   model icon, avoiding misleading fallback to the host agent's mark.
 * - Single-vendor agent (or unset / agent-default entry) -> the agent's own harness mark.
 */
export function resolveModelMark(
  input: ModelMarkInput | null,
  agentId: AgentId,
): ModelMarkResolution {
  const own = harnessOf(agentId)
  if (!input) return { kind: 'harness', harness: own }
  const matched = matchModelVendor(input, own)
  if (matched) return matched
  if (input.isDefault) return { kind: 'harness', harness: own }
  return isMultiVendorAgent(agentId) ? { kind: 'neutral' } : { kind: 'harness', harness: own }
}
