import { useEffect, useSyncExternalStore } from 'react'
import type { HarnessId } from '@shared/thread'
import type { BrandAsset } from './brand-assets'

/** The brands with an icon in brand-assets.ts. */
const BRAND_ICON_KEYS = [
  'ai2',
  'ai21',
  'ai302',
  'ai360',
  'aihubmix',
  'alibaba',
  'anthropic',
  'apophiscode',
  'arcee',
  'ark',
  'azure',
  'baai',
  'baichuan',
  'bailian',
  'baseten',
  'bedrock',
  'cerebras',
  'chutes',
  'claude',
  'cloudflare',
  'codecat',
  'codegeex',
  'cogvideo',
  'cogview',
  'cohere',
  'cometapi',
  'dalle',
  'dbrx',
  'deepcogito',
  'deepinfra',
  'deepseek',
  'dolphin',
  'elevenlabs',
  'fal',
  'fireworks',
  'fishaudio',
  'flux',
  'flymux',
  'gemini',
  'github',
  'grok',
  'groq',
  'hailuo',
  'hrouter',
  'hualong',
  'huawei',
  'huggingface',
  'hunyuan',
  'hyperbolic',
  'ibm',
  'ideogram',
  'inception',
  'infistar',
  'inflection',
  'internlm',
  'jimeng',
  'jina',
  'kimi',
  'kling',
  'kolors',
  'kwaikat',
  'leptonai',
  'lg',
  'ling',
  'liquid',
  'llava',
  'lmstudio',
  'longcat',
  'luma',
  'magpie',
  'meshy',
  'meta',
  'microsoft',
  'midjourney',
  'mimo',
  'minimax',
  'mistral',
  'modelgo',
  'modelscope',
  'morph',
  'muse',
  'nanobanana',
  'nebius',
  'newapi',
  'nexa',
  'nousresearch',
  'nova',
  'novita',
  'nvidia',
  'ollama',
  'omlx',
  'openai',
  'openchat',
  'openrouter',
  'packycode',
  'perplexity',
  'phind',
  'pika',
  'pixverse',
  'ppio',
  'qianfan',
  'qiniu',
  'qunaapi',
  'qwen',
  'recraft',
  'reka',
  'relace',
  'replicate',
  'runway',
  'rwkv',
  'sambanova',
  'sensenova',
  'siliconflow',
  'skywork',
  'snowflake',
  'sora',
  'spark',
  'stability',
  'stepfun',
  'sub2api',
  'suno',
  'tii',
  'together',
  'tripo',
  'typesafe',
  'udio',
  'upstage',
  'v0',
  'vercel',
  'vertex',
  'vidu',
  'vllm',
  'voyage',
  'yi',
  'yuyu',
  'zenmux',
  'zhipu',
] as const

export type BrandIconKey = (typeof BRAND_ICON_KEYS)[number]

const BRAND_ICONS: ReadonlySet<string> = new Set(BRAND_ICON_KEYS)

/** The brands drawn as the agent of theirs that Kettu runs. */
const BRAND_AGENTS: Readonly<Record<string, HarnessId>> = {
  antigravity: 'antigravity',
  claudecode: 'claude-code',
  cline: 'cline',
  codex: 'codex',
  copilot: 'copilot',
  cursor: 'cursor',
  devin: 'devin',
  droid: 'droid',
  geminicli: 'gemini',
  opencode: 'opencode',
  qoder: 'qoder',
  zcode: 'zcode',
}

const BRAND_ALIASES: Readonly<Record<string, string>> = {
  '01-ai': 'yi',
  '01ai': 'yi',
  '302ai': 'ai302',
  '360': 'ai360',
  'ai-studio': 'gemini',
  aistudio: 'gemini',
  'alibaba-token-plan': 'bailian',
  allenai: 'ai2',
  amazon: 'bedrock',
  antgroup: 'ling',
  'anwenapi-com': 'codecat',
  anwenmao: 'codecat',
  'anwenmao-api': 'codecat',
  'anwenmao-com': 'codecat',
  'apophiscode-com': 'apophiscode',
  'arcee-ai': 'arcee',
  'ark-coding': 'ark',
  aws: 'bedrock',
  'aws-bedrock': 'bedrock',
  'azure-openai': 'azure',
  baidu: 'qianfan',
  'baidu-qianfan': 'qianfan',
  'bailian-coding': 'bailian',
  'bailian-token-plan': 'bailian',
  bailing: 'ling',
  'bedrock-mantle': 'bedrock',
  bfl: 'flux',
  'black-forest-labs': 'flux',
  bytedance: 'ark',
  'bytedance-seed': 'ark',
  'catgw-com': 'codecat',
  'claude-code': 'claudecode',
  'codecat-fun': 'codecat',
  cognitivecomputations: 'dolphin',
  'cursor-local': 'cursor',
  dashscope: 'bailian',
  databricks: 'dbrx',
  'deepseek-ai': 'deepseek',
  doubao: 'ark',
  'eleven-labs': 'elevenlabs',
  factory: 'droid',
  'fal-ai': 'fal',
  'fish-audio': 'fishaudio',
  'flymux-com': 'flymux',
  'api-flymux-com': 'flymux',
  'gemini-cli': 'geminicli',
  'github-copilot': 'copilot',
  githubcopilot: 'copilot',
  glm: 'zhipu',
  'glm-code': 'zhipu',
  'glm-coding': 'zhipu',
  google: 'gemini',
  'google-ai-studio': 'gemini',
  'google-aistudio': 'gemini',
  'google-gemini': 'gemini',
  'google-vertex': 'vertex',
  hf: 'huggingface',
  'hrouter-net': 'hrouter',
  'hualong-ai': 'hualong',
  'hualong-ai-com': 'hualong',
  hualongai: 'hualong',
  huaweicloud: 'huawei',
  'hugging-face': 'huggingface',
  'ibm-granite': 'ibm',
  inclusionai: 'ling',
  'infistar-ai': 'infistar',
  'infistar-cc': 'infistar',
  internvl: 'internlm',
  jev: 'typesafe',
  'jina-ai': 'jina',
  'kimi-code': 'kimi',
  'kimi-code-cn': 'kimi',
  'kimi-coding': 'kimi',
  kuaishou: 'kling',
  kwaipilot: 'kwaikat',
  lepton: 'leptonai',
  'lg-ai': 'lg',
  'liquid-ai': 'liquid',
  'lm-studio': 'lmstudio',
  lumalabs: 'luma',
  meituan: 'longcat',
  'meta-llama': 'meta',
  'mimo-coding': 'mimo',
  'minimax-cn': 'minimax',
  'minimax-code': 'minimax',
  'minimax-coding': 'minimax',
  mistralai: 'mistral',
  'modelgo-ai': 'modelgo',
  moonshot: 'kimi',
  'moonshot-cn': 'kimi',
  moonshotai: 'kimi',
  'new-api': 'newapi',
  'nexa-api': 'nexa',
  nexaapi: 'nexa',
  'nexastore-cn': 'nexa',
  nous: 'nousresearch',
  'nous-research': 'nousresearch',
  'ollama-cloud': 'ollama',
  'one-api': 'newapi',
  oneapi: 'newapi',
  'openai-codex': 'codex',
  'quna-api': 'qunaapi',
  'qunaapi-com': 'qunaapi',
  'qwen-cn': 'qwen',
  'qwen-code': 'qwen',
  'qwen-token-plan': 'qwen',
  qwencloud: 'qwen',
  'qwencloud-token-plan': 'qwen',
  rekaai: 'reka',
  runwayml: 'runway',
  shengshu: 'vidu',
  siliconcloud: 'siliconflow',
  stabilityai: 'stability',
  'stepfun-cn': 'stepfun',
  tencent: 'hunyuan',
  'tencent-cloud': 'hunyuan',
  tripo3d: 'tripo',
  typesafeai: 'typesafe',
  volcengine: 'ark',
  'volcengine-coding': 'ark',
  voyageai: 'voyage',
  'x-ai': 'grok',
  xai: 'grok',
  xiaomi: 'mimo',
  'xiaomi-mimo': 'mimo',
  'yuyu-api': 'yuyu',
  'z-ai': 'zhipu',
  zai: 'zhipu',
  'zai-coding': 'zhipu',
  zeroone: 'yi',
  'zhipu-coding': 'zhipu',
  zhipuai: 'zhipu',
}

const hasMark = (key: string): boolean => BRAND_ICONS.has(key) || Object.hasOwn(BRAND_AGENTS, key)

export function resolveBrandKey(raw: string | null | undefined): string | null {
  const key = (raw ?? '').trim().toLowerCase()
  if (!key) return null
  if (hasMark(key)) return key
  const aliased = BRAND_ALIASES[key]
  if (aliased && hasMark(aliased)) return aliased
  return null
}

/** The agent a brand is drawn as, if it is. */
export function brandAgent(key: string): HarnessId | null {
  return Object.hasOwn(BRAND_AGENTS, key) ? BRAND_AGENTS[key]! : null
}

type BrandAssets = Readonly<Record<string, BrandAsset>>

let assets: BrandAssets | null = null
let reading: Promise<void> | null = null
const listeners = new Set<() => void>()

/** Reads the icons, once. A failed read is tried again by the next call. */
export function loadBrandAssets(): Promise<void> {
  if (assets) return Promise.resolve()
  reading ??= import('./brand-assets')
    .then((module) => {
      assets = module.BRAND_ASSETS
      for (const listener of listeners) listener()
    })
    .finally(() => {
      reading = null
    })
  return reading
}

function onBrandAssets(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

const brandAssets = () => assets

/** The icons by brand, read for the first mark that needs them; null until they are here. */
export function useBrandAssets(needed: boolean): BrandAssets | null {
  useEffect(() => {
    if (!needed) return
    loadBrandAssets().catch((error: unknown) =>
      console.warn('Could not read the brand icons', error),
    )
  }, [needed])
  return useSyncExternalStore(onBrandAssets, brandAssets, brandAssets)
}

const MODEL_FAMILY_BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  // OpenAI & dedicated OpenAI media families
  [/^sora(?:-|$|\d)/i, 'sora'],
  [/^dall-?e/i, 'dalle'],
  [
    /^(?:gpt|o[1-9](?:-|$)|chatgpt|codex|whisper|tts-|text-embedding-(?!v\d)|omni-moderation|computer-use-preview)/i,
    'openai',
  ],
  // Anthropic
  [/^claude/i, 'claude'],
  // Google
  [/^nano-?banana/i, 'nanobanana'],
  [/^(?:gemini|gemma|codegemma|learnlm|imagen|veo(?:-|$|\d)|lyria|palm|embedding-00\d)/i, 'gemini'],
  // Alibaba / Qwen / Bailian / DAMO
  [/^(?:qwen|qwq|qvq)/i, 'qwen'],
  [/^(?:gte(?:-|$)|wan(?:x|\d|\.)|cosyvoice|paraformer|sensevoice|text-embedding-v\d)/i, 'alibaba'],
  // xAI
  [/^grok/i, 'grok'],
  // Zhipu / GLM
  [/^cogvideo/i, 'cogvideo'],
  [/^cogview/i, 'cogview'],
  [/^codegeex/i, 'codegeex'],
  [/^(?:glm|chatglm|autoglm|charglm|emohaa|embedding-[23]\b|rerank$)/i, 'zhipu'],
  // DeepSeek
  [/^(?:deepseek|r1v\d)/i, 'deepseek'],
  // Kimi / Moonshot
  [/^(?:kimi|moonshot)/i, 'kimi'],
  // MiniMax / Hailuo
  [/^hailuo/i, 'hailuo'],
  [/^(?:minimax|abab|speech-(?:0[12]|2\.)|t2a-|music-(?:0[12]|1\.|2\.))/i, 'minimax'],
  // Mistral
  [
    /^(?:mistral|mixtral|codestral|pixtral|ministral|devstral|magistral|voxtral|mathstral|open-mistral|open-mixtral)/i,
    'mistral',
  ],
  // Meta (Llama & Muse)
  [/^muse(?:-|$)/i, 'muse'],
  [/^(?:llama|codellama|llamaguard|l3(?:\.|1-))/i, 'meta'],
  // ByteDance / Volcengine Ark / Jimeng
  [/^jimeng/i, 'jimeng'],
  [/^(?:doubao|seed(?:ance|ream|edit|-\d)|ep-20\d\d)/i, 'ark'],
  // Tencent
  [/^(?:hunyuan|hy-?\d|hy-(?:flash|turbo|pro|lite|vision|large|mini|reasoning|think))/i, 'hunyuan'],
  // Baidu
  [/^(?:ernie|wenxin|paddleocr)/i, 'qianfan'],
  // StepFun
  [/^step/i, 'stepfun'],
  // iFlytek Spark
  [/^(?:spark|generalv)/i, 'spark'],
  // Baichuan
  [/^baichuan/i, 'baichuan'],
  // 01.AI
  [/^yi(?:\b|-)/i, 'yi'],
  // SenseTime
  [/^sense(?:nova|chat|mirage)/i, 'sensenova'],
  // Meituan LongCat
  [/^longcat/i, 'longcat'],
  // Xiaomi MiMo
  [/^mimo/i, 'mimo'],
  // Ant Group / InclusionAI Ling
  [/^(?:ling|ring|ming|bailing)(?:-|$)/i, 'ling'],
  // Kuaishou Kling / Kolors / KwaiKAT
  [/^kling/i, 'kling'],
  [/^kolors/i, 'kolors'],
  [/^(?:kat-|kwaikat|kwaipilot)/i, 'kwaikat'],
  // ShengShu Vidu
  [/^vidu/i, 'vidu'],
  // TypeSafe AI Jev
  [/^(?:jev|typesafe)(?:-|$)/i, 'typesafe'],
  // BAAI / BGE
  [/^(?:baai|bge)(?:-|$)/i, 'baai'],
  // Cohere
  [
    /^(?:command(?:-|$)|c4ai-|aya(?:-|$)|embed-(?:english|multilingual|v\d)|rerank-(?:v\d|english|multilingual))/i,
    'cohere',
  ],
  // NVIDIA
  [/^(?:nemotron|nvidia|cosmos)/i, 'nvidia'],
  // Perplexity
  [/^(?:sonar|pplx|r1-1776)/i, 'perplexity'],
  // Microsoft
  [/^(?:phi[-_0-9]|mai[-_0-9]|wizardlm)/i, 'microsoft'],
  // Amazon Nova & Titan
  [/^nova(?:-|$)/i, 'nova'],
  [/^(?:titan|amazon)/i, 'bedrock'],
  // AI21 / IBM / Databricks / Snowflake / Upstage
  [/^(?:jamba|j2-)/i, 'ai21'],
  [/^granite/i, 'ibm'],
  [/^(?:dbrx|databricks)/i, 'dbrx'],
  [/^(?:snowflake|arctic)/i, 'snowflake'],
  [/^solar(?:-|$)/i, 'upstage'],
  // Chinese & Asian research labs
  [/^(?:internlm|internvl)/i, 'internlm'],
  [/^skywork/i, 'skywork'],
  [/^(?:pangu|huawei)/i, 'huawei'],
  [/^(?:360gpt|ai360)/i, 'ai360'],
  [/^exaone/i, 'lg'],
  // Embeddings & retrieval
  [/^voyage/i, 'voyage'],
  [/^jina/i, 'jina'],
  // Image / Video / Audio / 3D generation
  [/^flux/i, 'flux'],
  [/^(?:sd3|sdxl|stable-?diffusion|stable-?code|stable-?image|stable-?video)/i, 'stability'],
  [/^(?:midjourney|mj-)/i, 'midjourney'],
  [/^ideogram/i, 'ideogram'],
  [/^recraft/i, 'recraft'],
  [/^(?:runway|gen-?[234](?:-|$))/i, 'runway'],
  [/^(?:luma|ray-?[12](?:-|$))/i, 'luma'],
  [/^pika(?:-|$|\d)/i, 'pika'],
  [/^pixverse/i, 'pixverse'],
  [/^(?:suno|chirp-)/i, 'suno'],
  [/^udio/i, 'udio'],
  [/^(?:eleven|elevenlabs)/i, 'elevenlabs'],
  [/^fish-?(?:speech|audio)/i, 'fishaudio'],
  [/^tripo/i, 'tripo'],
  [/^meshy/i, 'meshy'],
  // Open-source & specialized labs
  [/^(?:hermes|openhermes|nous)/i, 'nousresearch'],
  [/^cogito/i, 'deepcogito'],
  [/^mercury/i, 'inception'],
  [/^morph/i, 'morph'],
  [/^(?:olmo|molmo|olmocr|tulu)/i, 'ai2'],
  [/^lfm(?:-|$|\d)/i, 'liquid'],
  [/^(?:arcee|trinity|virtuoso|maestro)/i, 'arcee'],
  [/^(?:dolphin|chatdolphin)/i, 'dolphin'],
  [/^rwkv/i, 'rwkv'],
  [/^reka/i, 'reka'],
  [/^relace/i, 'relace'],
  [/^v0(?:-|$)/i, 'v0'],
  [/^phind/i, 'phind'],
  [/^(?:llava|firellava)/i, 'llava'],
  [/^(?:starcoder|zephyr|smollm)/i, 'huggingface'],
  [/^inflection/i, 'inflection'],
  [/^openchat/i, 'openchat'],
  [/^falcon/i, 'tii'],
]

// Multi-vendor aggregators, local gateways, and harnesses whose prefix must not override
// unknown/stealth model brand resolution inside `brandKeyForModelFamily`.
const AGGREGATOR_BRAND_KEYS = new Set([
  'ai302',
  'aihubmix',
  'antigravity',
  'azure',
  'baseten',
  'bedrock',
  'cerebras',
  'chutes',
  'cline',
  'cloudflare',
  'cometapi',
  'copilot',
  'cursor',
  'deepinfra',
  'devin',
  'droid',
  'fal',
  'fireworks',
  'flymux',
  'github',
  'groq',
  'hualong',
  'hyperbolic',
  'infistar',
  'leptonai',
  'lmstudio',
  'magpie',
  'modelgo',
  'modelscope',
  'nebius',
  'newapi',
  'nexa',
  'novita',
  'ollama',
  'omlx',
  'opencode',
  'openrouter',
  'ppio',
  'qiniu',
  'qoder',
  'qunaapi',
  'replicate',
  'sambanova',
  'siliconflow',
  'sub2api',
  'together',
  'vercel',
  'vertex',
  'vllm',
  'yuyu',
  'zcode',
  'zenmux',
])

function brandKeyForLeaf(leaf: string): string | null {
  const stripped = leaf.replace(/^(?:us|eu|apac|global|au|jp)\./i, '')
  const dot = stripped.indexOf('.')
  if (dot > 0) {
    const dotVendor = resolveBrandKey(stripped.slice(0, dot))
    if (dotVendor) {
      const afterDot = stripped.slice(dot + 1)
      const byModel = MODEL_FAMILY_BRANDS.find(([re]) => re.test(afterDot))
      if (byModel) return byModel[1]
      if (!AGGREGATOR_BRAND_KEYS.has(dotVendor)) return dotVendor
    }
  }
  const match = MODEL_FAMILY_BRANDS.find(([re]) => re.test(stripped))
  return match ? match[1] : null
}

function nonAggregatorBrandKey(raw: string): string | null {
  const direct = resolveBrandKey(raw)
  if (direct) return AGGREGATOR_BRAND_KEYS.has(direct) ? null : direct
  let colon = raw.indexOf(':')
  while (colon > 0 && colon < raw.length - 1) {
    const after = resolveBrandKey(raw.slice(colon + 1))
    if (after) return AGGREGATOR_BRAND_KEYS.has(after) ? null : after
    colon = raw.indexOf(':', colon + 1)
  }
  return null
}

export function brandKeyForModelFamily(nameOrId: string): string | null {
  const trimmed = nameOrId.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  const leaf = slash >= 0 ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed

  const direct = brandKeyForLeaf(leaf)
  if (direct) return direct

  // Strip relay/channel routing prefixes like `cn:deepseek-v4.1-flash` or `vip:us:claude-opus-4-6`.
  let colon = leaf.indexOf(':')
  while (colon > 0 && colon < leaf.length - 1) {
    const byAfter = brandKeyForLeaf(leaf.slice(colon + 1))
    if (byAfter) return byAfter
    colon = leaf.indexOf(':', colon + 1)
  }
  const firstColon = leaf.indexOf(':')
  if (firstColon > 0 && firstColon < leaf.length - 1) {
    const colonVendor = nonAggregatorBrandKey(leaf.slice(0, firstColon))
    if (colonVendor) return colonVendor
  }

  if (slash > 0) {
    const prefix = nonAggregatorBrandKey(trimmed.slice(0, slash))
    if (prefix) return prefix
  }
  return null
}
