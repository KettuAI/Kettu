// Which of an agent's plan-limit windows hold back one of its models, and how full one is.

import type { PlanLimit } from './agent-host'
import type { ConfigOption } from './thread'

type ModelFamily = 'gemini' | 'claude' | 'gpt'

const EFFORT_WORDS = new Set(['low', 'medium', 'high', 'xhigh', 'minimal', 'max', 'thinking'])
const ORCHESTRATOR_CODENAMES = ['neon', 'carbon', 'argon', 'hydrogen'] as const
const PURE_FAMILY_BRANCH: Readonly<Record<string, ModelFamily>> = {
  gemini: 'gemini',
  claude: 'claude',
  gpt: 'gpt',
  chatgpt: 'gpt',
  openai: 'gpt',
}

const normalizeVersion = (text: string): string => text.replace(/(\d+)\.0(?=$|[^0-9])/g, '$1')

const wordList = (...texts: (string | undefined)[]): string[] =>
  texts
    .map((text) => (text ? normalizeVersion(text) : ''))
    .join(' ')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

const words = (...texts: (string | undefined)[]): Set<string> => new Set(wordList(...texts))

function stripEffortTokens(tokens: readonly string[]): string[] {
  let end = tokens.length
  while (end > 0 && EFFORT_WORDS.has(tokens[end - 1]!)) end -= 1
  if (end === 0 || end === tokens.length) return [...tokens]
  const core = tokens.slice(0, end)
  return core.some((word) => !/^\d+$/.test(word)) ? core : [...tokens]
}

function stripEffortValue(value: string): string {
  return value
    .replace(
      /(?:\s*\(\s*(?:low|medium|high|xhigh|minimal|max|thinking)\s*\)|[-_\s]+(?:low|medium|high|xhigh|minimal|max|thinking))+$/i,
      '',
    )
    .trim()
}

function matchesModelName(own: ReadonlySet<string>, name: string): boolean {
  const tokens = wordList(name)
  if (tokens.length === 0) return false
  if (tokens.every((word) => own.has(word))) return true
  const core = stripEffortTokens(tokens)
  return core.length < tokens.length && core.every((word) => own.has(word))
}

function modelFamilies(tokens: ReadonlySet<string>): Set<ModelFamily> {
  const families = new Set<ModelFamily>()
  if (
    tokens.has('gemini') ||
    (tokens.has('orchestrator') && ORCHESTRATOR_CODENAMES.some((code) => tokens.has(code)))
  ) {
    families.add('gemini')
  }
  if (
    tokens.has('claude') ||
    tokens.has('opus') ||
    tokens.has('sonnet') ||
    tokens.has('haiku') ||
    tokens.has('fable')
  ) {
    families.add('claude')
  }
  if (
    tokens.has('gpt') ||
    tokens.has('chatgpt') ||
    tokens.has('openai') ||
    tokens.has('codex') ||
    tokens.has('o1') ||
    tokens.has('o3') ||
    tokens.has('o4') ||
    [...tokens].some((word) => /^gpt\d/.test(word))
  ) {
    families.add('gpt')
  }
  return families
}

function hasFamilyOverlap(a: ReadonlySet<ModelFamily>, b: ReadonlySet<ModelFamily>): boolean {
  if (a.size === 0 || b.size === 0) return false
  for (const family of a) {
    if (b.has(family)) return true
  }
  return false
}

function scopeBranches(scope: string): string[][] {
  return scope
    .replace(/\s+models?$/i, '')
    .split(/\s*(?:,|\/|&|\band\b|\bor\b)\s*/i)
    .map((part) => wordList(part.replace(/\s+models?$/i, '')))
    .filter((branch) => branch.length > 0)
}

function familyPoolFamilies(branches: readonly string[][]): Set<ModelFamily> {
  const families = new Set<ModelFamily>()
  for (const branch of branches) {
    if (branch.length !== 1) continue
    const family = PURE_FAMILY_BRANCH[branch[0]!]
    if (family) families.add(family)
  }
  return families
}

function matchesScopeBranches(own: ReadonlySet<string>, branches: readonly string[][]): boolean {
  return branches.some((branch) => branch.length > 0 && branch.every((word) => own.has(word)))
}

/**
 * Builds a model ConfigOption focused on `value`, falling back to a synthetic select option when
 * the agent's cached model choices are not loaded yet so model-pool filtering still runs.
 */
export function modelOptionForValue(
  option: ConfigOption | undefined,
  value: string | null | undefined,
): ConfigOption | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  if (option) return { ...option, value }
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: [],
  }
}

/**
 * 当前模型命中哪些套餐限额窗口：
 * - 特定模型或模型池窗口（例如 Claude 的 `seven_day_fable`、Codex 专属池、Antigravity 的
 *   Gemini / Claude & GPT 分池）仅在当前模型匹配时生效，绝不跨不相交模型家族兜底；
 * - 无模型作用域的全局窗口（例如 `five_hour`、`seven_day`、`seven_day_oauth_apps`）对所有模型生效；
 * - 当会话当前模型为空（`null`/`undefined`/空串）时，仅保留全局窗口，绝不跨模型池模糊匹配到其他已耗尽的模型池限额。
 */
export function limitsForModel(
  limits: readonly PlanLimit[],
  model: ConfigOption | undefined,
): PlanLimit[] {
  const rawValue = typeof model?.value === 'string' ? model.value.trim() : ''
  const choices = model?.choices ?? []
  const known = words(rawValue, ...choices.flatMap((c) => [c.value, c.name, c.modelId]))
  if (!rawValue) {
    return limits.filter((limit) => {
      const listed = (limit.models ?? []).map((name) => name.trim()).filter(Boolean)
      if (listed.length > 0) return false
      const scope = windowParts(limit).scope
      if (scope === null) return true
      const branches = scopeBranches(scope)
      const families = modelFamilies(words(scope))
      const scopeKnown =
        branches.length > 0 && branches.some((branch) => branch.every((word) => known.has(word)))
      const isModelPoolScope = /\bmodels?$/i.test(scope.trim())
      return !(families.size > 0 || scopeKnown || isModelPoolScope)
    })
  }
  const baseValue = stripEffortValue(rawValue).toLowerCase()
  const current =
    choices.find((c) => c.value === rawValue) ??
    choices.find((c) => c.modelId === rawValue) ??
    choices.find(
      (c) => c.value.toLowerCase() === baseValue || c.modelId?.toLowerCase() === baseValue,
    )
  const ownIdentity = current
    ? words(rawValue, current.value, current.name, current.modelId)
    : words(rawValue)
  // Only inspect choice description when the model's own id and name do not establish its family
  // (e.g. a "Default" alias whose description names the resolved model).
  const own =
    modelFamilies(ownIdentity).size > 0 || !current?.description
      ? ownIdentity
      : words(rawValue, current.value, current.name, current.modelId, current.description)
  const ownFamilies = modelFamilies(own)

  const analyzed = limits.map((limit) => {
    const listed = (limit.models ?? []).map((name) => name.trim()).filter(Boolean)
    const scope = windowParts(limit).scope
    const branches = scope ? scopeBranches(scope) : []
    const families = modelFamilies(words(...listed, scope ?? undefined))
    const poolFamilies = familyPoolFamilies(branches)
    const scopeKnown =
      branches.length > 0 && branches.some((branch) => branch.every((word) => known.has(word)))
    const isModelPoolScope = scope !== null && /\bmodels?$/i.test(scope.trim())
    const isGrouped = listed.length > 0
    const isScoped =
      isGrouped || (scope !== null && (families.size > 0 || scopeKnown || isModelPoolScope))
    const exactModel = isGrouped && listed.some((name) => matchesModelName(own, name))
    const exactScope = branches.length > 0 && matchesScopeBranches(own, branches)
    const familyPool = hasFamilyOverlap(ownFamilies, poolFamilies)
    const sameFamily = hasFamilyOverlap(ownFamilies, families)
    const disjointFamily = ownFamilies.size > 0 && families.size > 0 && !sameFamily
    return {
      limit,
      families,
      isModelPoolScope,
      isGrouped,
      isScoped,
      exactModel,
      exactScope,
      familyPool,
      sameFamily,
      disjointFamily,
    }
  })

  const hasExactGroupedModel = analyzed.some((entry) => entry.isGrouped && entry.exactModel)
  const hasExactGroupedScope =
    !hasExactGroupedModel && analyzed.some((entry) => entry.isGrouped && entry.exactScope)
  const hasFamilyGrouped =
    !hasExactGroupedModel &&
    !hasExactGroupedScope &&
    analyzed.some((entry) => entry.isGrouped && (entry.familyPool || entry.sameFamily))

  return analyzed
    .filter((entry) => {
      if (!entry.isScoped) return true
      if (entry.isGrouped) {
        if (hasExactGroupedModel) return entry.exactModel
        if (hasExactGroupedScope) return entry.exactScope
        if (hasFamilyGrouped) return entry.familyPool || entry.sameFamily
        if (entry.disjointFamily) return false
        // 模型池已明确归属特定家族或带模型池作用域时，绝不向无关/未识别家族模型兜底匹配。
        if (entry.families.size > 0 || entry.isModelPoolScope) return false
        return ownFamilies.size === 0
      }
      return entry.exactScope || entry.familyPool
    })
    .map((entry) => entry.limit)
}

/** 明确的断网/网络/传输/代理/DNS/超时/EOF 类非限额报错特征。 */
const NON_LIMIT_NETWORK_ERROR_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|ERR_SOCKET_CLOSED|ERR_SSL|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)\b|\b(?:unexpected\s+eof|eof)\b|network\s+(?:error|is\s+unreachable|unreachable|changed|offline|timeout)|host\s+is\s+unreachable|no\s+route\s+to\s+host|no\s+such\s+host|temporary\s+failure\s+in\s+name\s+resolution|getaddrinfo|dns\s+(?:lookup|resolution|error|fail)|dial\s+tcp|connection\s+(?:reset|refused|closed|aborted|timed\s*out|dropped|lost|failed|terminated)|socket\s+(?:hang\s+up|closed|reset|timeout)|broken\s+pipe|fetch\s+failed|error\s+connecting\s+to|timed\s+out|i\/o\s+timeout|tls\s+handshake\s+timeout|context\s+deadline\s+exceeded|client\.timeout|request\s+timeout|gateway\s+timeout|proxyconnect|proxy\s+(?:error|connection|timeout)|tunneling\s+socket\s+could\s+not\s+be\s+established|unable\s+to\s+verify\s+the\s+first\s+certificate|self[- ]signed\s+certificate|certificate\s+has\s+expired|internet\s+connection|网络连接|网络异常|网络错误|网络不可达|连接超时|请求超时|连接中断|连接已断开|连接被拒绝|无法连接|代理连接|没有在\s*\d+\s*秒内给出回复/i

/** 明确的模型/执行器参数缺失、鉴权或上下文超限等非限额报错特征。 */
const NON_LIMIT_CONFIG_OR_AUTH_ERROR_RE =
  /plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model|failed\s+to\s+construct\s+executor|(?:plan\s+)?model\s+not\s+specified|no\s+model\s+specified|missing\s+model|invalid\s+model|unknown\s+model|authentication\s+required|\b(?:invalid_grant|unauthorized_client|invalid_client|deleted_client)\b|(?:please\s+)?sign\s+in\s+(?:again|first|with\s+your\s+account|to\s+(?:continue|use|view))|not\s+authenticated|not\s+logged\s+in|context_length_exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|mediaresolve|request\s+inline\s+media\s+budget\s+exceeded|request\s+media\s+exceeds\s+limit\s+\d+|inline\s+media\s+limit|尚未指定有效模型|未指定有效模型|缺少有效模型|模型参数无效|已登出|需要重新登录|内联媒体上限/i

/**
 * 判断回合失败报错是否属于明确的断网/网络传输、模型参数缺失、鉴权或上下文溢出等非限额故障。
 * 命中后绝不应将该次失败归类为用量限额耗尽（`reason: 'limit'`），也不应调度限额后自动继续。
 */
export function isNonLimitTurnError(message: string | null | undefined): boolean {
  if (typeof message !== 'string') return false
  const text = message.trim()
  if (!text) return false
  return NON_LIMIT_NETWORK_ERROR_RE.test(text) || NON_LIMIT_CONFIG_OR_AUTH_ERROR_RE.test(text)
}

const AGY_OUT_OF_CREDIT_RE =
  /ai\s+credits?\s+balance\s+is\s+too\s+low|credit\s+balance\s+is\s+too\s+low|insufficient\s+balance/i

const AGY_QUOTA_REACHED_RE =
  /\b(?:individual|third[- ]party|model|plan|weekly|daily|5[- ]?hour|usage)?\s*quota\s+(?:reached|exhausted|exceeded|limit\s+(?:reached|exceeded))\b/i

const AGY_RESOURCE_EXHAUSTED_RE = /\b(?:RESOURCE_EXHAUSTED|ResourceExhausted)\b/i
const AGY_RESOURCE_EXHAUSTED_QUOTA_CUE_RE =
  /\b(?:quota|resets?\s+(?:in|after)|429|upgrade\s+your\s+subscription)\b/i

const AGY_HTTP_429_RE = /\b429\b/
const AGY_HTTP_429_QUOTA_CUE_RE =
  /\b(?:quota|RESOURCE_EXHAUSTED|ResourceExhausted|resets?\s+(?:in|after))\b/i

const QUOTA_RESET_PHRASE_RE = /\b(?:resets?|reset)\s+(?:in|after)\s+([0-9a-z\s,]+?)(?=[.!\r\n]|$)/i

const DURATION_PART_RE =
  /(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi

const SIX_HOURS_MS = 6 * 60 * 60 * 1000
const MAX_QUOTA_RESET_MS = 365 * 24 * 60 * 60 * 1000

/** Parses a relative reset duration like `Resets in 4h37m44s.` or `Resets in 72h31m53s.` into ms. */
function parseQuotaResetDurationMs(text: string): number | null {
  const phrase = QUOTA_RESET_PHRASE_RE.exec(text)
  if (!phrase?.[1]) return null
  let totalMs = 0
  let matched = false
  for (const match of phrase[1].matchAll(DURATION_PART_RE)) {
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount < 0) continue
    const unit = match[2]!.toLowerCase()
    matched = true
    if (unit.startsWith('d')) totalMs += amount * 86_400_000
    else if (unit.startsWith('h')) totalMs += amount * 3_600_000
    else if (unit.startsWith('m')) totalMs += amount * 60_000
    else if (unit.startsWith('s')) totalMs += amount * 1_000
  }
  if (!matched || totalMs <= 0 || totalMs > MAX_QUOTA_RESET_MS) return null
  return totalMs
}

export interface AntigravityQuotaError {
  resetsAt: number | null
  windowKind: 'five_hour' | 'seven_day' | null
}

/**
 * Recognizes Antigravity plan-quota exhaustion errors directly from turn error text (for example
 * `Individual quota reached. ... Resets in 4h37m44s.`, `Third-party quota reached. ...`, or
 * `RESOURCE_EXHAUSTED` / HTTP 429 quota errors) so limit handling does not depend solely on cached
 * `/usage` polling catching up first.
 */
export function parseAntigravityQuotaError(
  message: string | null | undefined,
  now: number,
): AntigravityQuotaError | null {
  if (typeof message !== 'string') return null
  const text = message.trim()
  if (!text || isNonLimitTurnError(text) || AGY_OUT_OF_CREDIT_RE.test(text)) return null
  const matched =
    AGY_QUOTA_REACHED_RE.test(text) ||
    (AGY_RESOURCE_EXHAUSTED_RE.test(text) && AGY_RESOURCE_EXHAUSTED_QUOTA_CUE_RE.test(text)) ||
    (AGY_HTTP_429_RE.test(text) && AGY_HTTP_429_QUOTA_CUE_RE.test(text))
  if (!matched) return null

  const durationMs = parseQuotaResetDurationMs(text)
  const resetsAt = durationMs !== null ? now + durationMs : null
  let windowKind: 'five_hour' | 'seven_day' | null = null
  if (durationMs !== null) {
    windowKind = durationMs <= SIX_HOURS_MS ? 'five_hour' : 'seven_day'
  } else if (/\b(?:weekly|7[- ]?day|seven[- ]?day)\b/i.test(text)) {
    windowKind = 'seven_day'
  } else if (/\b(?:5[- ]?hour|five[- ]?hour|5h)\b/i.test(text)) {
    windowKind = 'five_hour'
  }
  return { resetsAt, windowKind }
}

/**
 * Synthesizes a reached `PlanLimit` from an Antigravity quota error message when cached `limits`
 * have not refreshed to `state: 'reached'` yet, preserving the matching model-pool window metadata
 * when available.
 */
export function inferredAntigravityQuotaLimit(
  limits: readonly PlanLimit[],
  model: ConfigOption | undefined,
  message: string | null | undefined,
  now: number,
): PlanLimit | null {
  const parsed = parseAntigravityQuotaError(message, now)
  if (!parsed) return null

  const applicable = limitsForModel(limits, model).filter((limit) => !limit.extraUsage)
  let matched: PlanLimit | undefined
  if (parsed.windowKind !== null) {
    const byKind = applicable.filter((limit) => {
      const kind = windowParts(limit).kind
      return kind === parsed.windowKind || limit.window.startsWith(`${parsed.windowKind}_`)
    })
    if (byKind.length === 1) {
      matched = byKind[0]
    } else if (byKind.length > 1) {
      matched = [...byKind].sort((a, b) => {
        if (parsed.resetsAt !== null) {
          const da = a.resetsAt !== null ? Math.abs(a.resetsAt - parsed.resetsAt) : Infinity
          const db = b.resetsAt !== null ? Math.abs(b.resetsAt - parsed.resetsAt) : Infinity
          if (da !== db) return da - db
        }
        return (b.usedPercent ?? -1) - (a.usedPercent ?? -1)
      })[0]
    }
  }
  if (!matched && applicable.length === 1) {
    matched = applicable[0]
  } else if (!matched && applicable.length > 1) {
    matched = [...applicable].sort((a, b) => (b.usedPercent ?? -1) - (a.usedPercent ?? -1))[0]
  }

  if (matched) {
    const resetsAt =
      parsed.resetsAt ??
      (matched.resetsAt !== null && matched.resetsAt > now ? matched.resetsAt : null)
    return {
      ...matched,
      usedPercent: 100,
      resetsAt,
      state: 'reached',
      observedAt: now,
    }
  }

  if (parsed.windowKind === 'five_hour') {
    return {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: parsed.resetsAt,
      state: 'reached',
      observedAt: now,
    }
  }
  if (parsed.windowKind === 'seven_day') {
    return {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt: parsed.resetsAt,
      state: 'reached',
      observedAt: now,
    }
  }
  return {
    window: 'quota',
    label: 'Quota',
    usedPercent: 100,
    resetsAt: parsed.resetsAt,
    state: 'reached',
    observedAt: now,
  }
}

/** What the interface names a plan window by: its length or another kind. */
export type WindowKind =
  | 'five_hour'
  | 'seven_day'
  | 'daily'
  | 'monthly'
  | 'annual'
  | 'minutes'
  | 'hours'
  | 'days'
  | 'overage'
  | 'auto'
  | 'other_models'
  | 'on_demand'
  | 'budget'
  | 'tool_calls'
  | 'tokens'
  | 'usage'
  | 'unlimited'

export interface WindowParts {
  /** The OpenCode provider a window belongs to, as it names itself; null for any other. */
  provider: string | null
  /** Null for a window the interface has no name for, which keeps its agent's own label. */
  kind: WindowKind | null
  /** The N of `minutes`, `hours` and `days`. */
  count: number | null
  /** The model, model group or pool a window counts, as its vendor names it; null for a plan's own. */
  scope: string | null
}

const SEPARATOR = ' · '

// Lengths by id; OpenCode Go's rolling window is its 5-hour one, and Devin's `1_day` the daily.
const LENGTHS: Readonly<Record<string, WindowKind>> = {
  five_hour: 'five_hour',
  rolling: 'five_hour',
  seven_day: 'seven_day',
  weekly: 'seven_day',
  daily: 'daily',
  '1_day': 'daily',
  monthly: 'monthly',
  annual: 'annual',
}

const COUNTED_KINDS = { minute: 'minutes', hour: 'hours', day: 'days' } as const

const OTHER_KINDS: Readonly<Record<string, WindowKind>> = {
  overage: 'overage',
  auto: 'auto',
  other_models: 'other_models',
  on_demand: 'on_demand',
  budget: 'budget',
  tool_calls: 'tool_calls',
  usage: 'usage',
  unlimited: 'unlimited',
  glm: 'usage',
}

// Window ids that carry a vendor's own suffix: a budget's id, a token window's unit, a GLM limit's
// type and a Kimi window's length.
const OTHER_PREFIXES: readonly (readonly [string, WindowKind])[] = [
  ['budget_', 'budget'],
  ['tokens_', 'tokens'],
  ['usage_', 'usage'],
  ['glm_', 'usage'],
  ['kimi_', 'usage'],
]

function lengthOf(id: string): Pick<WindowParts, 'kind' | 'count'> | null {
  if (Object.hasOwn(LENGTHS, id)) return { kind: LENGTHS[id]!, count: null }
  const counted = /^(\d+)_(minute|hour|day)$/.exec(id)
  if (!counted) return null
  return {
    kind: COUNTED_KINDS[counted[2] as keyof typeof COUNTED_KINDS],
    count: Number(counted[1]),
  }
}

/**
 * Which window a plan limit is, from its id and its agent's English label. A per-model week of
 * Claude Code, `seven_day_fable`, and an Antigravity group's window, `five_hour_gemini_models`,
 * lead with their length; a Codex pool's, `gpt_5_3_codex_spark_five_hour`, ends with it. Their
 * model, group or pool is named in the label after the length, and an OpenCode provider's window
 * is `<provider>:<id>` under the label `<provider> · <window>`.
 */
export function windowParts(limit: Pick<PlanLimit, 'window' | 'label'>): WindowParts {
  let id = typeof limit.window === 'string' ? limit.window : ''
  let label = typeof limit.label === 'string' ? limit.label : ''
  let provider: string | null = null
  const colon = id.indexOf(':')
  if (colon >= 0) {
    id = id.slice(colon + 1)
    const split = label.indexOf(SEPARATOR)
    if (split >= 0) {
      provider = label.slice(0, split)
      label = label.slice(split + SEPARATOR.length)
    }
  }
  const unnamed: WindowParts = { provider, kind: null, count: null, scope: null }
  const dot = label.indexOf(SEPARATOR)
  const named = dot >= 0 ? label.slice(dot + SEPARATOR.length) : null

  const own = lengthOf(id)
  if (own) return { provider, ...own, scope: null }

  const led = /^(five_hour|seven_day)_/.exec(id)
  if (led) {
    // Without a label, as in a window known only by its id, the model is the id's end.
    const scope =
      named ??
      /^(?:Weekly|5-hour) (.+)$/.exec(label)?.[1] ??
      id
        .slice(led[0].length)
        .split('_')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ')
    return { provider, kind: led[1] as WindowKind, count: null, scope }
  }

  const ending =
    /_(five_hour|seven_day|monthly|annual|budget|usage|unlimited|\d+_(?:minute|hour|day))$/.exec(id)
  const pooled =
    ending && named
      ? (lengthOf(ending[1]!) ??
        (Object.hasOwn(OTHER_KINDS, ending[1]!)
          ? { kind: OTHER_KINDS[ending[1]!]!, count: null }
          : null))
      : null
  if (pooled) return { provider, ...pooled, scope: named }

  const other =
    (Object.hasOwn(OTHER_KINDS, id) ? OTHER_KINDS[id] : undefined) ??
    OTHER_PREFIXES.find(([prefix]) => id.startsWith(prefix))?.[1]
  return other ? { provider, kind: other, count: null, scope: null } : unnamed
}

/** From this share used, a window is nearly used up. */
export const NEAR_PERCENT = 90

/**
 * The one window that tells whether an agent would stop a session on `model`: the used-up one that
 * resets last, since that is when the agent can run again, else the fullest at 90% or more, the
 * later reset on a tie. Only windows that hold the model back count, and a window past its reset
 * is skipped, since its reading is from before it. A window with no known reset is taken as the
 * last to reset. Null when none is used up or nearly.
 */
export function holdingLimit(
  limits: readonly PlanLimit[],
  model: ConfigOption | undefined,
  now: number,
): { limit: PlanLimit; reached: boolean } | null {
  const current = limitsForModel(limits, model).filter(
    (limit) => limit.resetsAt === null || limit.resetsAt > now,
  )
  const resets = (limit: PlanLimit): number => limit.resetsAt ?? Infinity
  const reached = current
    .filter((limit) => limit.state === 'reached')
    .sort(
      (a, b) =>
        Number(Boolean(a.extraUsage)) - Number(Boolean(b.extraUsage)) || resets(b) - resets(a),
    )[0]
  if (reached) return { limit: reached, reached: true }
  const used = (limit: PlanLimit): number => Math.round(limit.usedPercent ?? -1)
  const near = current
    .filter((limit) => used(limit) >= NEAR_PERCENT)
    .sort((a, b) => used(b) - used(a) || resets(b) - resets(a))[0]
  return near ? { limit: near, reached: false } : null
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** When a window resets: the clock time today, with the weekday within six days, else the date. */
export function resetTimeText(at: number, now: number, locale: string): string {
  const day = (time: number): number => new Date(time).setHours(0, 0, 0, 0)
  // Rounded, since a day across a clock change is not 24 hours.
  const days = Math.round((day(at) - day(now)) / DAY)
  const clock: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
  const options: Intl.DateTimeFormatOptions =
    days === 0
      ? clock
      : days > 0 && days <= 6
        ? { ...clock, weekday: 'short' }
        : { ...clock, month: 'short', day: 'numeric' }
  return new Intl.DateTimeFormat(locale, options).format(at)
}

/** Localized templates for two-largest-unit relative plan-limit reset countdowns. */
export interface CountdownTextCatalog {
  minutes: (count: number) => string
  hours: (count: number) => string
  hoursMinutes: (hours: number, minutes: number) => string
  days: (count: number) => string
  daysHours: (days: number, hours: number) => string
}

/**
 * Formats a positive duration in its two largest units ("42m", "4h 46m", "5d 19h"), clamping
 * sub-minute positive durations to 1 minute; returns null when non-positive or non-finite.
 */
export function formatCountdown(ms: number, catalog: CountdownTextCatalog): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null
  if (ms < HOUR) {
    return catalog.minutes(Math.max(1, Math.floor(ms / MINUTE)))
  }
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR)
    const minutes = Math.floor((ms % HOUR) / MINUTE)
    return minutes ? catalog.hoursMinutes(hours, minutes) : catalog.hours(hours)
  }
  const days = Math.floor(ms / DAY)
  const hours = Math.floor((ms % DAY) / HOUR)
  return hours ? catalog.daysHours(days, hours) : catalog.days(days)
}

/**
 * Formats a plan-limit reset timestamp as a compact two-largest-unit relative countdown
 * ("5d 19h", "4h 46m", "42m"); returns null once the reset has passed.
 */
export function formatPlanResetShort(
  at: number,
  now: number,
  catalog: CountdownTextCatalog,
): string | null {
  return formatCountdown(at - now, catalog)
}

/**
 * Formats a plan-limit reset timestamp with a localized prefix/suffix ("Resets in 5d 19h");
 * returns null once the reset has passed.
 */
export function formatPlanReset(
  at: number,
  now: number,
  catalog: CountdownTextCatalog & { resetsIn: (time: string) => string },
): string | null {
  const time = formatPlanResetShort(at, now, catalog)
  return time === null ? null : catalog.resetsIn(time)
}

/** A plan limit notice: a window at 90%, used up, or reset after it was used up. */
export type PlanLimitNoticeLevel = 'near' | 'reached' | 'reset'

/** How full a plan limit is: under 70% used, 70 to 89%, or 90% and over. */
export type LimitLevel = 'ok' | 'warn' | 'bad'

/** Whether plan limits show the share used or the share left. */
export type LimitView = 'used' | 'left'

/** The percentage a window shows, from its whole percentage used; used and left add up to 100. */
export function shownPercent(used: number, view: LimitView): number {
  return view === 'left' ? Math.max(0, 100 - used) : used
}

/**
 * A plan limit's level, which colors its bar wherever one is shown. It goes by the whole
 * percentage the bar shows beside it, so "90%" never sits next to a yellow bar.
 */
export function limitLevel(limit: Pick<PlanLimit, 'usedPercent' | 'state'>): LimitLevel {
  if (limit.state === 'reached') return 'bad'
  const used = Math.round(limit.usedPercent ?? 0)
  if (used >= 90) return 'bad'
  if (used >= 70) return 'warn'
  return 'ok'
}

/** Concise model/pool scope name without a trailing "Model"/"Models" suffix; null when unscoped. */
export function shortLimitScope(limit: Pick<PlanLimit, 'window' | 'label'>): string | null {
  const scope = windowParts(limit).scope
  if (!scope) return null
  const stripped = scope.replace(/\s+models?$/i, '').trim()
  return stripped || scope.trim() || null
}

/** Ultra-compact scope name for narrow cards: strips trailing "Models" and shortens " and " to "/". */
export function compactLimitScope(limit: Pick<PlanLimit, 'window' | 'label'>): string | null {
  const short = shortLimitScope(limit)
  if (!short) return null
  return short.replace(/\s+and\s+/gi, '/')
}

/** Localized window naming callbacks for compact plan-limit surfaces. */
export interface CompactWindowTextCatalog {
  /** Full localized window name for unscoped limits without a provider prefix. */
  windowName: (kind: WindowKind, count: number | null) => string
  /** Compact period prefix used when paired with a model scope or provider. */
  compactWindowName: (kind: WindowKind, count: number | null) => string
  /** Joins a compact prefix and model scope with a tight separator. */
  compactScoped: (window: string, scope: string) => string
}

/**
 * Formats a plan limit window for narrow 2-column cards:
 * - Unscoped limits without a provider keep the full localized window name.
 * - Scoped limits pair a compact period prefix with a compacted model group name so the model
 *   group stays readable instead of truncating after the period prefix.
 * - Provider-prefixed limits use compact period names as well.
 * - Unknown window kinds fall back to the agent's own label.
 */
export function formatCompactWindowLabel(
  limit: Pick<PlanLimit, 'window' | 'label'>,
  catalog: CompactWindowTextCatalog,
): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const scope = compactLimitScope(limit)
  if (!scope && !parts.provider) return catalog.windowName(parts.kind, parts.count)
  const compact = catalog.compactWindowName(parts.kind, parts.count)
  const base = scope ? catalog.compactScoped(compact, scope) : compact
  return parts.provider ? catalog.compactScoped(parts.provider, base) : base
}

/**
 * Whether a plan limit window is currently exhausted: not covered by extra usage, not past its
 * reset time, and either marked `reached` or rounded to 100% used.
 */
export function isLimitExhausted(
  limit: Pick<PlanLimit, 'state' | 'usedPercent' | 'resetsAt' | 'extraUsage'>,
  now: number,
): boolean {
  if (limit.extraUsage) return false
  if (limit.resetsAt !== null && limit.resetsAt <= now) return false
  if (limit.state === 'reached') return true
  return limit.usedPercent !== null && Math.round(limit.usedPercent) >= 100
}

/** Options controlling how an agent's overall plan-limit summary is selected. */
export interface PlanLimitSummaryOptions {
  /** Harness identifier (e.g. `'antigravity'`, `'claude-code'`, `'codex'`). */
  harnessId?: string | null
  /** Current timestamp in epoch ms; windows with `resetsAt <= now` are treated as expired. */
  now: number
  /**
   * Keep expired windows normalized to 0% used (`ok`) instead of dropping them, for compact
   * surfaces such as the sidebar ring that stay visible while awaiting a fresh read.
   */
  keepExpired?: boolean
  /**
   * Active session model option. When supplied, focuses multi-pool summaries and filters
   * per-model slices to the quota pool matching this model, aligning with the composer tray.
   */
  model?: ConfigOption
}

/** One secondary (non-primary) model pool whose quota is currently exhausted. */
export interface SecondaryPoolExhaustion {
  /** The representative exhausted window for this pool (prefers weekly / later reset). */
  limit: PlanLimit
  /** Concise pool label without trailing "models" (e.g. "Claude and GPT", "Claude"). */
  pool: string
  /** Recognized window kind (e.g. "seven_day", "five_hour"), or null when unknown. */
  kind: WindowKind | null
}

/** Unified overall quota summary for one agent across settings, sidebar ring, and Dynamic Island. */
export interface AgentPlanLimitSummary {
  /**
   * The headline window representing this agent:
   * - For multi-pool harnesses (e.g. Antigravity): anchored to the selected pool (matching
   *   `model` when provided, else the Gemini primary pool). Uses the tightest active window in
   *   that pool when `model` is set; otherwise prefers an exhausted window (latest reset first),
   *   then a higher-severity weekly window over 5-hour, and otherwise 5-hour over weekly.
   * - For all other harnesses: the tightest active window (exhausted first, then highest used%).
   */
  primary: PlanLimit | null
  /**
   * Summary windows for the selected pool ordered longest-first (e.g. `[seven_day, five_hour]`)
   * so compact rings preserve dual-window concentric display without mixing unrelated pools.
   */
  poolWindows: PlanLimit[]
  /**
   * Concise short label for the selected pool (e.g. `"Gemini"`, `"Claude/GPT"`) when the agent
   * exposes multiple model quota pools; null for single-pool or plan-wide accounts.
   */
  poolLabel: string | null
  /** True when `primary` or any active window in `poolWindows` is exhausted. */
  primaryReached: boolean
  /**
   * Exhausted non-selected model pools (such as Claude / GPT on Antigravity when viewing Gemini),
   * deduplicated to one entry per pool in upstream order.
   */
  exhaustedSecondary: SecondaryPoolExhaustion[]
}

/** Text callbacks for formatting exhausted secondary pool hints in any i18n runtime. */
export interface PlanPoolTextCatalog {
  /** Localized window name for sentence context, or empty string when unsupported. */
  windowName: (kind: WindowKind, count: number | null) => string
  windowUsedUp: (pool: string, window: string) => string
  usedUp: (pool: string) => string
  manyUsedUp: (pools: string) => string
  separator: string
}

function limitFamilies(limit: PlanLimit): Set<ModelFamily> {
  const scope = windowParts(limit).scope
  const listed = (limit.models ?? []).map((name) => name.trim()).filter(Boolean)
  return modelFamilies(words(...listed, scope ?? undefined, limit.window, limit.label))
}

function pickExhaustedLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  const resets = (limit: PlanLimit): number => limit.resetsAt ?? Infinity
  let reached: PlanLimit | null = null
  for (const limit of limits) {
    if (!isLimitExhausted(limit, now)) continue
    if (!reached || resets(limit) > resets(reached)) reached = limit
  }
  return reached
}

function pickTightestLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  if (limits.length === 0) return null
  const reached = pickExhaustedLimit(limits, now)
  if (reached) return reached

  let fullest: PlanLimit | null = null
  for (const limit of limits) {
    if (limit.usedPercent === null) continue
    if (!fullest || limit.usedPercent > (fullest.usedPercent ?? -1)) fullest = limit
  }
  return fullest ?? limits[0] ?? null
}

function windowDurationRank(limit: Pick<PlanLimit, 'window' | 'label'>): number {
  const parts = windowParts(limit)
  switch (parts.kind) {
    case 'minutes':
      return (parts.count ?? 1) * MINUTE
    case 'five_hour':
      return 5 * HOUR
    case 'hours':
      return (parts.count ?? 1) * HOUR
    case 'daily':
      return DAY
    case 'days':
      return (parts.count ?? 1) * DAY
    case 'seven_day':
      return 7 * DAY
    case 'monthly':
      return 30 * DAY
    case 'annual':
      return 365 * DAY
    default:
      return -1
  }
}

function sortSummaryWindows(limits: readonly PlanLimit[]): PlanLimit[] {
  return limits
    .map((limit, index) => ({
      limit,
      duration: windowDurationRank(limit),
      scoped: windowParts(limit).scope !== null,
      index,
    }))
    .sort(
      (a, b) => b.duration - a.duration || Number(a.scoped) - Number(b.scoped) || a.index - b.index,
    )
    .map((entry) => entry.limit)
}

interface LimitPoolBucket {
  key: string
  scope: string | null
  shortName: string
  compactName: string
  limits: PlanLimit[]
  families: Set<ModelFamily>
}

function groupLimitPools(limits: readonly PlanLimit[]): LimitPoolBucket[] {
  const pools: LimitPoolBucket[] = []
  const byKey = new Map<string, LimitPoolBucket>()
  for (const limit of limits) {
    const scope = windowParts(limit).scope?.trim() || null
    const key = scope ? scope.toLowerCase() : '__plan__'
    let bucket = byKey.get(key)
    if (!bucket) {
      const shortName = shortLimitScope(limit) ?? scope ?? limit.label
      bucket = {
        key,
        scope,
        shortName,
        compactName: compactLimitScope(limit) ?? shortName,
        limits: [],
        families: new Set(),
      }
      byKey.set(key, bucket)
      pools.push(bucket)
    }
    bucket.limits.push(limit)
    for (const family of limitFamilies(limit)) bucket.families.add(family)
  }
  return pools
}

const LEVEL_RANK: Readonly<Record<LimitLevel, number>> = { ok: 0, warn: 1, bad: 2 }

function pickPoolSummaryLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  const reached = pickExhaustedLimit(limits, now)
  if (reached) return reached

  const findKind = (target: WindowKind): PlanLimit | null => {
    const matches = limits.filter((limit) => windowParts(limit).kind === target)
    if (matches.length === 0) return null
    return matches.find((limit) => limit.usedPercent !== null) ?? matches[0]!
  }
  const fiveHour = findKind('five_hour')
  const sevenDay = findKind('seven_day')
  if (fiveHour && sevenDay) {
    if (
      !sevenDay.extraUsage &&
      LEVEL_RANK[limitLevel(sevenDay)] > LEVEL_RANK[limitLevel(fiveHour)]
    ) {
      return sevenDay
    }
    return fiveHour
  }
  return fiveHour ?? sevenDay ?? pickTightestLimit(limits, now)
}

function pickPoolSummaryWindows(limits: readonly PlanLimit[], now: number): PlanLimit[] {
  const findKind = (target: WindowKind): PlanLimit | null => {
    const matches = limits.filter((limit) => windowParts(limit).kind === target)
    if (matches.length === 0) return null
    return matches.find((limit) => limit.usedPercent !== null) ?? matches[0]!
  }
  const sevenDay = findKind('seven_day')
  const fiveHour = findKind('five_hour')
  const timed = [sevenDay, fiveHour].filter((limit): limit is PlanLimit => limit !== null)
  if (timed.length > 0) return timed
  const fallback = pickTightestLimit(limits, now)
  return fallback ? [fallback] : []
}

function pickPrimaryAntigravityPool(pools: readonly LimitPoolBucket[]): LimitPoolBucket {
  const pureGemini = pools.filter(
    (pool) =>
      pool.families.has('gemini') && !pool.families.has('claude') && !pool.families.has('gpt'),
  )
  if (pureGemini.length > 0) {
    const broad = pureGemini.find((pool) => pool.shortName.toLowerCase() === 'gemini')
    if (broad) return broad
    const withFiveHour = pureGemini.find((pool) =>
      pool.limits.some((limit) => windowParts(limit).kind === 'five_hour'),
    )
    return withFiveHour ?? pureGemini[0]!
  }
  const anyGemini = pools.find((pool) => pool.families.has('gemini'))
  if (anyGemini) return anyGemini
  const unscoped = pools.find((pool) => pool.scope === null)
  return unscoped ?? pools[0]!
}

function hasModelSelection(model: ConfigOption | undefined): boolean {
  return typeof model?.value === 'string' && model.value.trim() !== ''
}

function limitTightnessRank(limit: PlanLimit | null, now: number): number {
  if (!limit) return -1
  if (isLimitExhausted(limit, now)) return 1000
  return limit.usedPercent ?? -1
}

function pickSelectedPool(
  pools: readonly LimitPoolBucket[],
  eligible: readonly PlanLimit[],
  harnessId: string | null,
  now: number,
  model: ConfigOption | undefined,
): { pool: LimitPoolBucket; matchedByModel: boolean } {
  if (hasModelSelection(model)) {
    const matched = limitsForModel(eligible, model)
    if (matched.length > 0) {
      const matchedWindows = new Set(matched.map((limit) => limit.window))
      const matchedPools = pools.filter((pool) =>
        pool.limits.some((limit) => matchedWindows.has(limit.window)),
      )
      const scopedMatched = matchedPools.filter((pool) => pool.scope !== null)
      const candidates = scopedMatched.length > 0 ? scopedMatched : matchedPools
      if (candidates.length === 1) return { pool: candidates[0]!, matchedByModel: true }
      if (candidates.length > 1) {
        let best = candidates[0]!
        let bestRank = limitTightnessRank(pickTightestLimit(best.limits, now), now)
        for (let i = 1; i < candidates.length; i += 1) {
          const next = candidates[i]!
          const nextRank = limitTightnessRank(pickTightestLimit(next.limits, now), now)
          if (nextRank > bestRank) {
            best = next
            bestRank = nextRank
          }
        }
        return { pool: best, matchedByModel: true }
      }
    }
  }
  const fallback =
    harnessId === 'antigravity'
      ? pickPrimaryAntigravityPool(pools)
      : (pools.find((pool) => pool.scope === null) ?? pools[0]!)
  return { pool: fallback, matchedByModel: false }
}

function pickSecondaryExhaustedLimit(exhausted: readonly PlanLimit[]): PlanLimit {
  const weekly = exhausted.filter((limit) => windowParts(limit).kind === 'seven_day')
  const candidates = weekly.length > 0 ? weekly : exhausted
  let chosen = candidates[0]!
  for (let i = 1; i < candidates.length; i += 1) {
    const next = candidates[i]!
    if ((next.resetsAt ?? Infinity) > (chosen.resetsAt ?? Infinity)) chosen = next
  }
  return chosen
}

function collectExhaustedSecondary(
  pools: readonly LimitPoolBucket[],
  excludedKey: string | null,
  now: number,
  scopedOnly = false,
): SecondaryPoolExhaustion[] {
  const exhaustedSecondary: SecondaryPoolExhaustion[] = []
  for (const pool of pools) {
    if (excludedKey !== null && pool.key === excludedKey) continue
    if (scopedOnly && pool.scope === null) continue
    const exhausted = pool.limits.filter((limit) => isLimitExhausted(limit, now))
    if (exhausted.length === 0) continue
    const chosen = pickSecondaryExhaustedLimit(exhausted)
    exhaustedSecondary.push({
      limit: chosen,
      pool: pool.shortName,
      kind: windowParts(chosen).kind,
    })
  }
  return exhaustedSecondary
}

/**
 * Selects the unified overall quota summary for an agent.
 *
 * Multi-pool harnesses (such as Antigravity with independent Gemini and Claude/GPT pools) anchor
 * to the active model's pool when `model` is provided, or to the Gemini primary pool otherwise,
 * preserving both timed windows (`seven_day` and `five_hour`) in `poolWindows` while keeping
 * exhausted non-selected pools isolated in `exhaustedSecondary`.
 *
 * Plan-wide harnesses keep all eligible windows by default, or filter to `limitsForModel` when
 * `model` is provided so unrelated exhausted per-model slices stay isolated.
 */
export function summarizeAgentPlanLimits(
  limits: readonly PlanLimit[],
  options: PlanLimitSummaryOptions,
): AgentPlanLimitSummary {
  const { harnessId = null, now, keepExpired = false, model } = options
  const eligible: PlanLimit[] = []
  for (const limit of limits) {
    const expired = limit.resetsAt !== null && limit.resetsAt <= now
    if (expired) {
      if (!keepExpired) continue
      eligible.push({
        ...limit,
        usedPercent: limit.usedPercent === null ? null : 0,
        state: 'ok',
      })
      continue
    }
    eligible.push(limit)
  }

  if (eligible.length === 0) {
    return {
      primary: null,
      poolWindows: [],
      poolLabel: null,
      primaryReached: false,
      exhaustedSecondary: [],
    }
  }

  const pools = groupLimitPools(eligible)
  const scopedPools = pools.filter((pool) => pool.scope !== null)
  const hasTimedBasePool = pools.some(
    (pool) => pool.scope === null && pool.limits.some((limit) => windowDurationRank(limit) >= 0),
  )
  const isMultiPool = harnessId === 'antigravity' || (scopedPools.length >= 2 && !hasTimedBasePool)

  if (!isMultiPool) {
    if (hasModelSelection(model)) {
      const matched = limitsForModel(eligible, model)
      if (matched.length > 0) {
        const matchedKeys = new Set(matched.map((limit) => limit.window))
        const excluded = eligible.filter((limit) => !matchedKeys.has(limit.window))
        const primary = pickTightestLimit(matched, now)
        const poolWindows = sortSummaryWindows(matched)
        return {
          primary,
          poolWindows,
          poolLabel: null,
          primaryReached: primary !== null && isLimitExhausted(primary, now),
          exhaustedSecondary: collectExhaustedSecondary(groupLimitPools(excluded), null, now, true),
        }
      }
    }
    const primary = pickTightestLimit(eligible, now)
    return {
      primary,
      poolWindows: sortSummaryWindows(eligible),
      poolLabel: null,
      primaryReached: primary !== null && isLimitExhausted(primary, now),
      exhaustedSecondary: [],
    }
  }

  const { pool: selectedPool, matchedByModel } = pickSelectedPool(
    pools,
    eligible,
    harnessId,
    now,
    model,
  )
  const poolWindows = pickPoolSummaryWindows(selectedPool.limits, now)
  const primary = matchedByModel
    ? pickTightestLimit(selectedPool.limits, now)
    : pickPoolSummaryLimit(selectedPool.limits, now)
  const primaryReached =
    poolWindows.some((limit) => isLimitExhausted(limit, now)) ||
    (primary !== null && isLimitExhausted(primary, now))
  const poolLabel =
    scopedPools.length > 1 && selectedPool.scope !== null ? selectedPool.compactName : null
  const exhaustedSecondary = collectExhaustedSecondary(pools, selectedPool.key, now)

  return { primary, poolWindows, poolLabel, primaryReached, exhaustedSecondary }
}

/** Formats exhausted secondary pool notices using localized templates from `catalog`. */
export function formatExhaustedSecondaryPools(
  exhausted: readonly SecondaryPoolExhaustion[],
  catalog: PlanPoolTextCatalog,
): string | null {
  if (exhausted.length === 0) return null
  if (exhausted.length === 1) {
    const entry = exhausted[0]!
    const parts = windowParts(entry.limit)
    const windowText = parts.kind ? catalog.windowName(parts.kind, parts.count) : ''
    return windowText ? catalog.windowUsedUp(entry.pool, windowText) : catalog.usedUp(entry.pool)
  }
  return catalog.manyUsedUp(exhausted.map((entry) => entry.pool).join(catalog.separator))
}

export interface PlanCardFaceLayout {
  /** Whether the card renders window amount or balance rows below the rings. */
  hasFooterRows: boolean
  /** Whether the ring + metrics row expands with flex-1 to stay vertically centered in grid rows. */
  centerBody: boolean
}

/** Resolves footer presence and body centering for a compact plan-limit card face. */
export function resolvePlanCardFaceLayout(input: {
  amountCount: number
  balanceCount: number
}): PlanCardFaceLayout {
  const hasFooterRows = input.amountCount > 0 || input.balanceCount > 0
  return { hasFooterRows, centerBody: !hasFooterRows }
}

/**
 * Compact display title for a plan-card model pool column: strips a trailing "Model"/"Models"
 * suffix (case-insensitive) and abbreviates " and " to " & ".
 */
export function formatPlanPoolTitle(name: string): string {
  const collapsed = name.trim().replace(/\s+/g, ' ')
  if (!collapsed) return ''
  const stripped = collapsed.replace(/\s+models?$/i, '').trim()
  const base = stripped || collapsed
  return base.replace(/\s+and\s+/gi, ' & ')
}

export interface PlanCardModelGroup<T extends { model: string | null; window: string }> {
  /** Normalized case-insensitive key for grouping windows of the same pool. */
  key: string
  /** Original trimmed pool name for tooltips and screen-reader labels. */
  fullName: string
  /** Compact display title for the column heading. */
  title: string
  /** Windows in this pool, preserving their incoming sorted order (outermost ring first). */
  windows: T[]
}

/**
 * Groups a plan card's windows by normalized model pool for side-by-side multi-ring rendering.
 *
 * Returns ordered groups only when at least one scoped 5-hour window exists, every window belongs
 * to a non-empty model pool (no top-level unscoped windows), and at least two distinct pools are
 * present. Returns null otherwise so single-pool, plan-wide, balance-only, and mixed-shape cards
 * keep the existing single-ring layout.
 */
export function groupPlanCardModelPools<T extends { model: string | null; window: string }>(
  windows: readonly T[],
): PlanCardModelGroup<T>[] | null {
  if (windows.length < 2) return null

  let hasScopedFiveHour = false
  const groups: PlanCardModelGroup<T>[] = []
  const byKey = new Map<string, PlanCardModelGroup<T>>()

  for (const entry of windows) {
    const fullName = entry.model?.trim() ?? ''
    if (!fullName) return null
    if (entry.window === 'five_hour') hasScopedFiveHour = true

    const title = formatPlanPoolTitle(fullName)
    const key = title.toLowerCase()
    let group = byKey.get(key)
    if (!group) {
      group = { key, fullName, title, windows: [] }
      byKey.set(key, group)
      groups.push(group)
    }
    group.windows.push(entry)
  }

  if (!hasScopedFiveHour || groups.length < 2) return null
  return groups
}
