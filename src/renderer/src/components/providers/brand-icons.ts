import anthropicSvg from '@lobehub/icons-static-svg/icons/anthropic.svg?raw'
import azureUrl from '@lobehub/icons-static-svg/icons/azure-color.svg'
import baichuanUrl from '@lobehub/icons-static-svg/icons/baichuan-color.svg'
import qianfanUrl from '@lobehub/icons-static-svg/icons/baidu-color.svg'
import bailianUrl from '@lobehub/icons-static-svg/icons/bailian-color.svg'
import bedrockUrl from '@lobehub/icons-static-svg/icons/bedrock-color.svg'
import claudeUrl from '@lobehub/icons-static-svg/icons/claude-color.svg'
import deepseekUrl from '@lobehub/icons-static-svg/icons/deepseek-color.svg'
import fireworksUrl from '@lobehub/icons-static-svg/icons/fireworks-color.svg'
import geminiUrl from '@lobehub/icons-static-svg/icons/gemini-color.svg'
import groqSvg from '@lobehub/icons-static-svg/icons/groq.svg?raw'
import hunyuanUrl from '@lobehub/icons-static-svg/icons/hunyuan-color.svg'
import kimiSvg from '@lobehub/icons-static-svg/icons/kimi-color.svg?raw'
import lmstudioSvg from '@lobehub/icons-static-svg/icons/lmstudio.svg?raw'
import longcatSvg from '@lobehub/icons-static-svg/icons/longcat-color.svg?raw'
import metaUrl from '@lobehub/icons-static-svg/icons/meta-color.svg'
import minimaxUrl from '@lobehub/icons-static-svg/icons/minimax-color.svg'
import mistralUrl from '@lobehub/icons-static-svg/icons/mistral-color.svg'
import modelscopeUrl from '@lobehub/icons-static-svg/icons/modelscope-color.svg'
import novitaUrl from '@lobehub/icons-static-svg/icons/novita-color.svg'
import ollamaSvg from '@lobehub/icons-static-svg/icons/ollama.svg?raw'
import openaiSvg from '@lobehub/icons-static-svg/icons/openai.svg?raw'
import openrouterSvg from '@lobehub/icons-static-svg/icons/openrouter.svg?raw'
import ppioUrl from '@lobehub/icons-static-svg/icons/ppio-color.svg'
import qiniuUrl from '@lobehub/icons-static-svg/icons/qiniu-color.svg'
import qwenUrl from '@lobehub/icons-static-svg/icons/qwen-color.svg'
import sensenovaUrl from '@lobehub/icons-static-svg/icons/sensenova-color.svg'
import siliconflowUrl from '@lobehub/icons-static-svg/icons/siliconcloud-color.svg'
import sparkUrl from '@lobehub/icons-static-svg/icons/spark-color.svg'
import stepfunUrl from '@lobehub/icons-static-svg/icons/stepfun-color.svg'
import togetherUrl from '@lobehub/icons-static-svg/icons/together-color.svg'
import vertexUrl from '@lobehub/icons-static-svg/icons/vertexai-color.svg'
import vllmUrl from '@lobehub/icons-static-svg/icons/vllm-color.svg'
import arkUrl from '@lobehub/icons-static-svg/icons/volcengine-color.svg'
import grokSvg from '@lobehub/icons-static-svg/icons/xai.svg?raw'
import mimoSvg from '@lobehub/icons-static-svg/icons/xiaomimimo.svg?raw'
import yiSvg from '@lobehub/icons-static-svg/icons/zeroone-color.svg?raw'
import zhipuUrl from '@lobehub/icons-static-svg/icons/zhipu-color.svg'
import infistarUrl from '@renderer/assets/providers/infistar.svg'
import yuyuUrl from '@renderer/assets/providers/yuyu.svg'

export type BrandAsset =
  { kind: 'img'; src: string; tile?: boolean } | { kind: 'inline'; svg: string }

const BRAND_ASSETS: Readonly<Record<string, BrandAsset>> = {
  anthropic: { kind: 'inline', svg: anthropicSvg },
  ark: { kind: 'img', src: arkUrl },
  azure: { kind: 'img', src: azureUrl },
  baichuan: { kind: 'img', src: baichuanUrl },
  bailian: { kind: 'img', src: bailianUrl },
  bedrock: { kind: 'img', src: bedrockUrl },
  claude: { kind: 'img', src: claudeUrl },
  deepseek: { kind: 'img', src: deepseekUrl },
  fireworks: { kind: 'img', src: fireworksUrl },
  gemini: { kind: 'img', src: geminiUrl },
  grok: { kind: 'inline', svg: grokSvg },
  groq: { kind: 'inline', svg: groqSvg },
  hunyuan: { kind: 'img', src: hunyuanUrl },
  infistar: { kind: 'img', src: infistarUrl, tile: true },
  kimi: { kind: 'inline', svg: kimiSvg },
  lmstudio: { kind: 'inline', svg: lmstudioSvg },
  longcat: { kind: 'inline', svg: longcatSvg },
  meta: { kind: 'img', src: metaUrl },
  mimo: { kind: 'inline', svg: mimoSvg },
  minimax: { kind: 'img', src: minimaxUrl },
  mistral: { kind: 'img', src: mistralUrl },
  modelscope: { kind: 'img', src: modelscopeUrl },
  novita: { kind: 'img', src: novitaUrl },
  ollama: { kind: 'inline', svg: ollamaSvg },
  openai: { kind: 'inline', svg: openaiSvg },
  openrouter: { kind: 'inline', svg: openrouterSvg },
  ppio: { kind: 'img', src: ppioUrl },
  qianfan: { kind: 'img', src: qianfanUrl },
  qiniu: { kind: 'img', src: qiniuUrl },
  qwen: { kind: 'img', src: qwenUrl },
  sensenova: { kind: 'img', src: sensenovaUrl },
  siliconflow: { kind: 'img', src: siliconflowUrl },
  spark: { kind: 'img', src: sparkUrl },
  stepfun: { kind: 'img', src: stepfunUrl },
  together: { kind: 'img', src: togetherUrl },
  vertex: { kind: 'img', src: vertexUrl },
  vllm: { kind: 'img', src: vllmUrl },
  yi: { kind: 'inline', svg: yiSvg },
  yuyu: { kind: 'img', src: yuyuUrl, tile: true },
  zhipu: { kind: 'img', src: zhipuUrl },
}

const BRAND_ALIASES: Readonly<Record<string, string>> = {
  '01ai': 'yi',
  alibaba: 'bailian',
  aws: 'bedrock',
  'aws-bedrock': 'bedrock',
  'azure-openai': 'azure',
  baidu: 'qianfan',
  'meta-llama': 'meta',
  'bailian-coding': 'bailian',
  'ark-coding': 'ark',
  dashscope: 'bailian',
  doubao: 'ark',
  glm: 'zhipu',
  'glm-coding': 'zhipu',
  google: 'gemini',
  'google-gemini': 'gemini',
  'google-vertex': 'vertex',
  'kimi-coding': 'kimi',
  'lm-studio': 'lmstudio',
  meituan: 'longcat',
  'mimo-coding': 'mimo',
  'minimax-coding': 'minimax',
  moonshot: 'kimi',
  siliconcloud: 'siliconflow',
  tencent: 'hunyuan',
  volcengine: 'ark',
  'volcengine-coding': 'ark',
  'x-ai': 'grok',
  xai: 'grok',
  xiaomi: 'mimo',
  'xiaomi-mimo': 'mimo',
  'z-ai': 'zhipu',
  zai: 'zhipu',
  zeroone: 'yi',
  'zhipu-coding': 'zhipu',
  'infistar-ai': 'infistar',
  'infistar-cc': 'infistar',
  'yuyu-api': 'yuyu',
}

export function resolveBrandKey(raw: string | null | undefined): string | null {
  const key = (raw ?? '').trim().toLowerCase()
  if (!key) return null
  if (BRAND_ASSETS[key]) return key
  const aliased = BRAND_ALIASES[key]
  if (aliased && BRAND_ASSETS[aliased]) return aliased
  return null
}

export function getBrandAsset(raw: string | null | undefined): BrandAsset | null {
  const key = resolveBrandKey(raw)
  return key ? (BRAND_ASSETS[key] ?? null) : null
}

const MODEL_FAMILY_BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:gpt|o[1-9]|chatgpt|codex)/i, 'openai'],
  [/^claude/i, 'claude'],
  [/^gemini/i, 'gemini'],
  [/^(?:qwen|qwq)/i, 'qwen'],
  [/^grok/i, 'grok'],
  [/^(?:glm|chatglm)/i, 'zhipu'],
  [/^deepseek/i, 'deepseek'],
  [/^(?:kimi|moonshot)/i, 'kimi'],
  [/^minimax/i, 'minimax'],
  [/^(?:mistral|mixtral|codestral|pixtral|ministral)/i, 'mistral'],
  [/^doubao/i, 'ark'],
  [/^hunyuan/i, 'hunyuan'],
  [/^ernie/i, 'qianfan'],
  [/^step/i, 'stepfun'],
  [/^spark/i, 'spark'],
  [/^baichuan/i, 'baichuan'],
  [/^yi\b|^yi-/i, 'yi'],
  [/^sense/i, 'sensenova'],
  [/^longcat/i, 'longcat'],
  [/^mimo/i, 'mimo'],
]

export function brandKeyForModelFamily(nameOrId: string): string | null {
  const trimmed = nameOrId.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    const prefix = resolveBrandKey(trimmed.slice(0, slash))
    if (prefix) return prefix
  }
  const match = MODEL_FAMILY_BRANDS.find(([re]) => re.test(trimmed))
  return match ? match[1] : null
}
