// Which of an agent's plan-limit windows hold back one of its models, and how full one is.

import type { AgentAccount, PlanLimit } from './agent-host'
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

/**
 * Whether the agent itself says using its current model takes nothing from the plan, as Devin's
 * model selector does with "Free" in a model's description. Which models are free depends on the
 * plan and on promotions, so no names are listed here; without such a word the answer is no, and
 * only a turn the limit really stopped tells.
 */
export function modelOutsidePlan(model: ConfigOption | undefined): boolean {
  const value = typeof model?.value === 'string' ? model.value.trim() : ''
  if (!value) return false
  const choice = model?.choices?.find((c) => c.value === value)
  return (choice?.description ?? '')
    .split(/[\n|,;()\u00b7\u2022]/)
    .some((part) => part.trim().toLowerCase() === 'free')
}

/**
 * The windows of `limitsForModel` that can stop the model: a plan-wide window cannot stop one the
 * plan does not count, while a window of the model's own still can. For showing how full a plan
 * is, use `limitsForModel`.
 */
export function limitsHoldingModel(
  limits: readonly PlanLimit[],
  model: ConfigOption | undefined,
): PlanLimit[] {
  const applicable = limitsForModel(limits, model)
  if (!model || !modelOutsidePlan(model)) return applicable
  // Without a chosen model only the plan-wide windows apply.
  const planWide = new Set(limitsForModel(limits, { ...model, value: '' }))
  return applicable.filter((limit) => !planWide.has(limit))
}

/** Explicit network, transport, proxy, DNS, timeout, or EOF errors that are never plan limits. */
const NON_LIMIT_NETWORK_ERROR_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|ERR_SOCKET_CLOSED|ERR_SSL|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)\b|\b(?:unexpected\s+eof|eof)\b|network\s+(?:error|is\s+unreachable|unreachable|changed|offline|timeout)|host\s+is\s+unreachable|no\s+route\s+to\s+host|no\s+such\s+host|temporary\s+failure\s+in\s+name\s+resolution|getaddrinfo|dns\s+(?:lookup|resolution|error|fail)|dial\s+tcp|connection\s+(?:reset|refused|closed|aborted|timed\s*out|dropped|lost|failed|terminated)|socket\s+(?:hang\s+up|closed|reset|timeout)|broken\s+pipe|fetch\s+failed|error\s+connecting\s+to|timed\s+out|i\/o\s+timeout|tls\s+handshake\s+timeout|context\s+deadline\s+exceeded|client\.timeout|request\s+timeout|gateway\s+timeout|proxyconnect|proxy\s+(?:error|connection|timeout)|tunneling\s+socket\s+could\s+not\s+be\s+established|unable\s+to\s+verify\s+the\s+first\s+certificate|self[- ]signed\s+certificate|certificate\s+has\s+expired|internet\s+connection|网络连接|网络异常|网络错误|网络不可达|连接超时|请求超时|连接中断|连接已断开|连接被拒绝|无法连接|代理连接|没有在\s*\d+\s*秒内给出回复/i

/** Explicit model/executor config, context-window, or media-budget errors that are never limits. */
const NON_LIMIT_CONFIG_OR_AUTH_ERROR_RE =
  /plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model|failed\s+to\s+construct\s+executor|(?:plan\s+)?model\s+not\s+specified|no\s+model\s+specified|missing\s+model|invalid\s+model|unknown\s+model|authentication\s+required|\b(?:invalid_grant|unauthorized_client|invalid_client|deleted_client)\b|(?:please\s+)?sign\s+in\s+(?:again|first|with\s+your\s+account|to\s+(?:continue|use|view))|not\s+authenticated|not\s+logged\s+in|context_length_exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|mediaresolve|request\s+inline\s+media\s+budget\s+exceeded|request\s+media\s+exceeds\s+limit\s+\d+|inline\s+media\s+limit|尚未指定有效模型|未指定有效模型|缺少有效模型|模型参数无效|已登出|需要重新登录|内联媒体上限/i

export type TurnErrorKind =
  | 'quota_exhausted'
  | 'account_disabled_or_revoked'
  | 'content_restricted'
  | 'concurrency_limit'
  | 'generic'

export interface TurnErrorInput {
  message?: string | null
  code?: string | null
  data?: unknown
  rawMessage?: string | null
}

export interface TurnErrorClassification {
  kind: TurnErrorKind
  /** True only for explicit quota exhaustion or disabled/revoked account errors. */
  allowAccountSwitch: boolean
  /** Distinguishes disabled/turned-off accounts from revoked/expired credentials. */
  accountIssue?: 'disabled' | 'revoked'
}

const CONTENT_RESTRICTED_CODE_RE =
  /^(?:content_filter(?:ed)?|content_policy(?:_violation)?|policy_violation|safety(?:_filter|_block|_violation)?|prohibited_content|blocklist|recitation|copyright(?:_violation)?|moderation(?:_blocked)?|sensitive_content|input_blocked|output_blocked|harm_category|dangerous_content|invalid_prompt_safety)$/i

const CONTENT_RESTRICTED_MESSAGE_RE =
  /\bcontent[_\s-]?(?:filter(?:ed)?|policy|restriction|restricted|violation|moderation|blocked|safety)\b|\bpolicy[_\s-]?violation\b|\bviolat(?:es?|ed|ing)\s+(?:our\s+|the\s+)?(?:usage\s+|content\s+|safety\s+)?polic(?:y|ies)\b|\b(?:usage|content|safety|acceptable\s+use)\s+polic(?:y|ies)\s+(?:violation|restrict(?:ed|ion)?|block(?:ed)?)\b|\bprohibited[_\s-]?content\b|\b(?:blocked|rejected|flagged)\s+(?:by|for|due\s+to)\s+(?:the\s+|our\s+|upstream\s+)?(?:safety|content|policy|moderation|copyright)\b|\bsafety\s+(?:filter|settings?|block(?:ed)?|policy|restriction|violation|guidelines?)\b|\b(?:harm_category|block_reason|finish_reason)\s*[:=]\s*["']?(?:safety|recitation|prohibited_content|blocklist)\b|\bcopyright(?:ed)?\s+(?:material|content|restriction|violation|policy|claim|blocked|infringement)\b|\brecitation\s+(?:block(?:ed)?|filter(?:ed)?|check|limit|policy)\b|\bmoderation\s+(?:block(?:ed)?|filter(?:ed)?|rejected|flagged|policy)\b|\b(?:inappropriate|unsafe|disallowed|sensitive)\s+content\b|请求内容命中(?:上游)?限制规则|(?:请求|输入|输出)?内容(?:命中|触发|违反|不符合)[^\n]{0,24}(?:限制|安全|合规|审核|风控|政策|策略|规范|版权)|(?:请求)?内容(?:受限|违规|被拦截|被过滤|被拒绝)|命中(?:上游|内容|安全|审核|风控|合规)限制规则|版权(?:受限|限制|保护|违规|拦截)|(?:安全|内容|合规|敏感)(?:策略|审核|过滤|风控)(?:拦截|限制|拒绝|触发)/i

const CONCURRENCY_LIMIT_CODE_RE =
  /^(?:concurrency_limit(?:_exceeded)?|concurrent_requests?_exceeded|too_many_concurrent_requests|max_concurrency_exceeded|in_flight_limit|rpm_limit|tpm_limit|qps_limit|rps_limit|burst_limit|overloaded(?:_error)?|service_overloaded|server_overloaded|rate_limit_temporary)$/i

const EXPLICIT_CONCURRENCY_LIMIT_RE =
  /\btoo\s+many\s+concurrent\s+(?:requests?|connections?|calls?|streams?|sessions?|turns?)\b|\bconcurren(?:t|cy)\s+(?:requests?\s+)?(?:limit|cap|quota|threshold)\b|\b(?:max(?:imum)?|exceed(?:ed|s)?)\s+concurren(?:t|cy)\b|\bin[- ]?flight\s+(?:requests?\s+)?limit\b|\bactive\s+requests?\s+limit\b|并发(?:请求|连接|调用)?(?:数)?(?:超限|上限|已满|限制|过多|达到上限)|同时(?:请求|连接|调用)(?:数)?(?:过多|超限|上限)/i

const TRANSIENT_RATE_LIMIT_RE =
  /\b(?:requests?|tokens?)\s+per\s+(?:sec(?:ond)?|min(?:ute)?)\s*(?:\([a-z]+\)\s*)?(?:limit|exceeded|reached)?\b|\b(?:qps|rps|rpm|tpm)\s+(?:limit|exceeded|reached)\b|\btoo\s+many\s+requests?\s+(?:per\s+(?:sec(?:ond)?|min(?:ute)?)|in\s+a\s+short\s+(?:time|period)|from\s+your\s+ip)\b|\b(?:temporarily|temporary)\s+(?:rate[- ]?limit(?:ed)?|overload(?:ed)?|busy|unavailable)\b|\b(?:server|service|model|upstream)\s+(?:is\s+)?(?:temporarily\s+)?overload(?:ed)?\b|\boverloaded_error\b|请求过于频繁|请求频率(?:过高|超限|限制)|瞬时限流|并发限制/i

const QUOTA_EXHAUSTED_CODE_RE =
  /^(?:.*_quota_(?:exceeded|exhausted|reached)|quota_(?:exceeded|exhausted|reached)|insufficient_quota|.*_usage_limit_(?:reached|exceeded)|usage_limit_(?:reached|exceeded)|usageLimitExceeded|plan_limit_(?:reached|exceeded)|sessionBudgetExceeded|projectSpendLimitExceeded|organizationSpendLimitExceeded)$/i

const EXPLICIT_QUOTA_EXHAUSTED_RE =
  /\b(?:individual|third[- ]party|model|plan|weekly|daily|monthly|5[- ]?hour|usage|api\s*key)?\s*quota\s+(?:reached|exhausted|exceeded|depleted|limit\s+(?:reached|exceeded))\b|\b(?:you(?:'ve| have)\s+)?(?:hit|reached|exceeded)\s+(?:your\s+)?(?:(?:5[- ]?hour|five[- ]?hour|weekly|7[- ]?day|seven[- ]?day|daily|monthly|plan|usage|current)\s+)?(?:usage\s+)?(?:limit|quota)\b|\b(?:5[- ]?hour|five[- ]?hour|weekly|7[- ]?day|seven[- ]?day|daily|monthly|plan|usage)\s+limit\s+(?:(?:has\s+been|is|was)\s+)?(?:reached|exceeded|hit|exhausted)\b|(?:API\s*key|账号|套餐|模型|周期|今日|本周|本月|5\s*小时|五小时)?(?:额度|配额|用量限额|套餐限额)(?:已用完|已耗尽|耗尽|已达上限|达到上限|超限|用尽)|已达(?:到)?(?:套餐|使用|用量|周期|5\s*小时|每周)?限额/i

const ACCOUNT_DISABLED_CODE_RE =
  /^(?:account_disabled|account_suspended|account_deactivated|account_banned|account_terminated|account_closed|user_disabled|organization_disabled|api_key_disabled)$/i

const ACCOUNT_REVOKED_CODE_RE =
  /^(?:invalid_grant|token_revoked|token_expired|invalid_token|invalid_api_key|api_key_invalid|api_key_revoked|unauthorized_client|invalid_client|deleted_client|authentication_error|unauthenticated|auth_required|credentials?_revoked|credentials?_expired|credentials?_invalid)$/i

const ACCOUNT_DISABLED_MESSAGE_RE =
  /\b(?:account|user|workspace|organization|member)\s+(?:is\s+|has\s+been\s+)?(?:disabled|suspended|deactivated|banned|terminated|revoked|closed)\b|\b(?:account|user)_disabled\b|\bapi\s*key\s+(?:is\s+|has\s+been\s+)?(?:disabled|deactivated|suspended)\b|\bis\s+turned\s+off\.\s*turn\s+it\s+on\s+in\s+settings\b|(?:账号|智能体)(?:已)?(?:停用|禁用|关闭|封禁|注销|撤销)|API\s*Key\s*(?:已)?(?:禁用|停用)|已停用。到设置\s*›\s*智能体/i

const AGENT_UNAVAILABLE_DISABLED_RE = /\b(?:disabled|turned\s+off)\b|已停用|已禁用/i

const ACCOUNT_REVOKED_MESSAGE_RE =
  /\b(?:invalid_grant|unauthorized_client|invalid_client|deleted_client|token_revoked|token_expired|invalid_api_key)\b|\b(?:oauth\s+)?(?:access\s+|refresh\s+)?token\s+(?:has\s+been\s+|is\s+)?(?:expired\s+or\s+)?(?:revoked|expired|invalid)\b|\bcredentials?\s+(?:have\s+been\s+|are\s+|is\s+)?(?:revoked|expired|invalid)\b|\b(?:revoked|expired|invalid)\s+(?:api\s*key|credentials?|(?:oauth|access|refresh)\s+token)\b|\bapi\s*key\s+(?:is\s+|has\s+been\s+)?(?:invalid|revoked|expired)\b|\bauthentication\s+required\b|\bnot\s+authenticated\b|\bnot\s+logged\s+in\b|(?:please\s+)?sign\s+in\s+(?:again|first|with\s+your\s+account|to\s+(?:continue|use|view))|(?:凭据|令牌|登录|授权)(?:已)?(?:失效|撤销|过期|无效)|API\s*Key\s*(?:已)?(?:失效|无效|撤销)|已登出|需要重新登录/i

const AGY_OUT_OF_CREDIT_RE =
  /ai\s+credits?\s+balance\s+is\s+too\s+low|credit\s+balance\s+is\s+too\s+low|insufficient\s+balance/i

const AGY_QUOTA_REACHED_RE =
  /\b(?:individual|third[- ]party|model|plan|weekly|daily|5[- ]?hour|usage)?\s*quota\s+(?:reached|exhausted|exceeded|limit\s+(?:reached|exceeded))\b|\b(?:5[- ]?hour|five[- ]?hour|weekly|7[- ]?day|seven[- ]?day|daily|monthly|plan|usage)\s+limit\s+(?:(?:has\s+been|is|was)\s+)?(?:reached|exceeded|hit|exhausted)\b|(?:API\s*key|账号|套餐|模型)?(?:额度|配额)(?:已用完|已耗尽|耗尽|已达上限|达到上限|用尽)/i

const AGY_RESOURCE_EXHAUSTED_RE = /\b(?:RESOURCE_EXHAUSTED|ResourceExhausted)\b/i
const AGY_HTTP_429_RE = /\b429\b/
const AGY_EXPLICIT_QUOTA_CUE_RE =
  /\b(?:quota|resets?\s+(?:in|after)|upgrade\s+your\s+subscription)\b|额度|配额|用量限额|套餐限额/i

const STRUCTURED_CODE_KEYS = [
  'code',
  'type',
  'reason',
  'finishReason',
  'finish_reason',
  'blockReason',
  'block_reason',
  'codexErrorInfo',
] as const

const STRUCTURED_TEXT_KEYS = ['message', 'detail', 'error_description'] as const

function collectStructuredErrorMeta(
  value: unknown,
  out: { codes: string[]; texts: string[] },
  depth = 0,
): void {
  if (depth > 4 || value === null || value === undefined) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) out.texts.push(trimmed)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStructuredErrorMeta(item, out, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  const record = value as Record<string, unknown>
  for (const key of STRUCTURED_CODE_KEYS) {
    const field = record[key]
    if (typeof field === 'string' && field.trim()) {
      out.codes.push(field.trim())
    } else if (typeof field === 'object' && field !== null) {
      for (const nestedKey of Object.keys(field as Record<string, unknown>)) {
        if (nestedKey.trim()) out.codes.push(nestedKey.trim())
      }
      collectStructuredErrorMeta(field, out, depth + 1)
    }
  }
  for (const key of STRUCTURED_TEXT_KEYS) {
    const field = record[key]
    if (typeof field === 'string' && field.trim()) out.texts.push(field.trim())
  }
  for (const nestedKey of ['error', 'data', 'details', 'cause'] as const) {
    if (record[nestedKey] !== undefined) {
      collectStructuredErrorMeta(record[nestedKey], out, depth + 1)
    }
  }
}

function collectEmbeddedJsonMeta(text: string, out: { codes: string[]; texts: string[] }): void {
  if (!text.includes('{')) return
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      if (depth > 0) inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}' && depth > 0) {
      depth -= 1
      if (depth === 0 && start !== -1) {
        const candidate = text.slice(start, i + 1)
        start = -1
        try {
          collectStructuredErrorMeta(JSON.parse(candidate) as unknown, out, 0)
        } catch {
          // Ignore non-JSON brace blocks and continue scanning.
        }
      }
    }
  }
}

/**
 * Classifies a turn/connect error into strict categories so account switching only happens on
 * explicit quota exhaustion or disabled/revoked accounts, and never on content/policy/copyright
 * restrictions, concurrency/transient rate limits, or unclassified generic errors.
 */
export function classifyTurnError(
  input: string | TurnErrorInput | null | undefined,
): TurnErrorClassification {
  if (input === null || input === undefined) {
    return { kind: 'generic', allowAccountSwitch: false }
  }
  const normalized: TurnErrorInput = typeof input === 'string' ? { message: input } : input
  const meta = { codes: [] as string[], texts: [] as string[] }
  if (typeof normalized.message === 'string' && normalized.message.trim()) {
    meta.texts.push(normalized.message.trim())
    collectEmbeddedJsonMeta(normalized.message, meta)
  }
  if (typeof normalized.rawMessage === 'string' && normalized.rawMessage.trim()) {
    meta.texts.push(normalized.rawMessage.trim())
    collectEmbeddedJsonMeta(normalized.rawMessage, meta)
  }
  if (normalized.data !== undefined) {
    collectStructuredErrorMeta(normalized.data, meta, 0)
  }

  const combinedText = meta.texts.join('\n')
  const hostCode = typeof normalized.code === 'string' ? normalized.code.trim().toLowerCase() : ''

  // 1. Content/policy/safety/copyright restrictions never cross-account switch, even on HTTP 429
  // or RESOURCE_EXHAUSTED responses.
  if (
    meta.codes.some((code) => CONTENT_RESTRICTED_CODE_RE.test(code)) ||
    (combinedText !== '' && CONTENT_RESTRICTED_MESSAGE_RE.test(combinedText))
  ) {
    return { kind: 'content_restricted', allowAccountSwitch: false }
  }

  // 2. Explicit concurrency/in-flight limits never cross-account switch, even on HTTP 429 or
  // RESOURCE_EXHAUSTED responses.
  if (
    meta.codes.some((code) => CONCURRENCY_LIMIT_CODE_RE.test(code)) ||
    (combinedText !== '' && EXPLICIT_CONCURRENCY_LIMIT_RE.test(combinedText))
  ) {
    return { kind: 'concurrency_limit', allowAccountSwitch: false }
  }

  // 3. Explicit quota exhaustion takes precedence over generic HTTP 403/rate-limit wrappers, while
  // keeping pay-as-you-go out-of-credit errors on their dedicated flow.
  const isOutOfCreditMessage = combinedText !== '' && AGY_OUT_OF_CREDIT_RE.test(combinedText)
  const isNetworkError = combinedText !== '' && NON_LIMIT_NETWORK_ERROR_RE.test(combinedText)
  if (
    !isOutOfCreditMessage &&
    !isNetworkError &&
    (meta.codes.some((code) => QUOTA_EXHAUSTED_CODE_RE.test(code)) ||
      (combinedText !== '' &&
        (EXPLICIT_QUOTA_EXHAUSTED_RE.test(combinedText) ||
          (AGY_RESOURCE_EXHAUSTED_RE.test(combinedText) &&
            AGY_EXPLICIT_QUOTA_CUE_RE.test(combinedText)) ||
          (AGY_HTTP_429_RE.test(combinedText) && AGY_EXPLICIT_QUOTA_CUE_RE.test(combinedText)))))
  ) {
    return { kind: 'quota_exhausted', allowAccountSwitch: true }
  }

  // 4. Explicit disabled/suspended account or revoked/expired credentials (excluding transient
  // network errors unless an explicit non-network auth/disabled code is present).
  const hasExplicitDisabledCode =
    meta.codes.some((code) => ACCOUNT_DISABLED_CODE_RE.test(code)) ||
    (hostCode === 'agent_unavailable' &&
      combinedText !== '' &&
      AGENT_UNAVAILABLE_DISABLED_RE.test(combinedText))
  const hasExplicitRevokedCode =
    hostCode === 'auth_required' || meta.codes.some((code) => ACCOUNT_REVOKED_CODE_RE.test(code))
  if (
    hasExplicitDisabledCode ||
    (!isNetworkError && combinedText !== '' && ACCOUNT_DISABLED_MESSAGE_RE.test(combinedText))
  ) {
    return {
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'disabled',
    }
  }
  if (
    hasExplicitRevokedCode ||
    (!isNetworkError && combinedText !== '' && ACCOUNT_REVOKED_MESSAGE_RE.test(combinedText))
  ) {
    return {
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'revoked',
    }
  }

  // 5. Transient burst/frequency/overload rate limits stay on the original account.
  if (!isNetworkError && combinedText !== '' && TRANSIENT_RATE_LIMIT_RE.test(combinedText)) {
    return { kind: 'concurrency_limit', allowAccountSwitch: false }
  }

  return { kind: 'generic', allowAccountSwitch: false }
}

/**
 * Whether a turn failure is an explicit non-limit error (network/transport, missing model, auth,
 * context overflow, inline media budget, content restriction, concurrency/transient rate limit, or
 * disabled/revoked account). Such failures must never be classified as `reason: 'limit'` or
 * scheduled for `continueAfterLimit`.
 */
export function isNonLimitTurnError(message: string | null | undefined): boolean {
  if (typeof message !== 'string') return false
  const text = message.trim()
  if (!text) return false
  if (NON_LIMIT_NETWORK_ERROR_RE.test(text) || NON_LIMIT_CONFIG_OR_AUTH_ERROR_RE.test(text)) {
    return true
  }
  const kind = classifyTurnError(text).kind
  return (
    kind === 'content_restricted' ||
    kind === 'concurrency_limit' ||
    kind === 'account_disabled_or_revoked'
  )
}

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
 * `RESOURCE_EXHAUSTED` / HTTP 429 errors carrying explicit quota cues) so limit handling does not
 * depend solely on cached `/usage` polling catching up first.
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
    (AGY_RESOURCE_EXHAUSTED_RE.test(text) && AGY_EXPLICIT_QUOTA_CUE_RE.test(text)) ||
    (AGY_HTTP_429_RE.test(text) && AGY_EXPLICIT_QUOTA_CUE_RE.test(text))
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
  | 'resource_pack'
  | 'org_resource_pack'

/** Whether a window kind represents an additive credit resource pack rather than a periodic cap. */
export function isResourcePackWindowKind(kind: WindowKind | null): boolean {
  return kind === 'resource_pack' || kind === 'org_resource_pack'
}

/** Whether a plan limit represents an additive credit resource pack. */
export function isResourcePackLimit(limit: Pick<PlanLimit, 'window' | 'label'>): boolean {
  return isResourcePackWindowKind(windowParts(limit).kind)
}

/** The windows a compact card draws as rings, ordered from innermost to outermost. */
export const RING_WINDOWS = [
  'org_resource_pack',
  'resource_pack',
  'five_hour',
  'seven_day',
  'monthly',
  'annual',
  'budget',
  'usage',
  'unlimited',
] as const
export type RingWindow = (typeof RING_WINDOWS)[number]

/** Maps window ids and recognized WindowKinds to their compact ring window slot. */
export const RING_OF: Readonly<Record<string, RingWindow>> = {
  org_resource_pack: 'org_resource_pack',
  resource_pack: 'resource_pack',
  five_hour: 'five_hour',
  rolling: 'five_hour',
  seven_day: 'seven_day',
  weekly: 'seven_day',
  monthly: 'monthly',
  annual: 'annual',
  budget: 'budget',
  usage: 'usage',
  unlimited: 'unlimited',
}

/**
 * Formats amount footer rows on a compact plan card: a single amount row stays plain, while
 * multiple rows prepend each window's short prefix (e.g. "30d · 2,000 / 2,000 credits").
 */
export function formatPlanCardAmountRows(
  rows: readonly { id: string; prefix: string; amount: string }[],
): { id: string; amount: string }[] {
  const withPrefix = rows.length > 1
  return rows.map((row) => ({
    id: row.id,
    amount: withPrefix && row.prefix ? `${row.prefix} · ${row.amount}` : row.amount,
  }))
}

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
  resource_pack: 'resource_pack',
  org_resource_pack: 'org_resource_pack',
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
    /_(five_hour|seven_day|monthly|annual|budget|usage|unlimited|resource_pack|org_resource_pack|\d+_(?:minute|hour|day))$/.exec(
      id,
    )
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

function hasActiveCapacity(limit: PlanLimit): boolean {
  if (limit.extraUsage) return false
  if (limit.state === 'reached') return false
  return limit.usedPercent === null || Math.round(limit.usedPercent) < 100
}

/**
 * Orders exhausted limits when picking the headline blocking window:
 * 1. Genuinely blocking windows (`!extraUsage`) before covered (`extraUsage: true`) windows.
 * 2. Periodic/non-resource-pack windows (e.g. `monthly` with its reset time) before additive
 *    resource packs (`resource_pack` / `org_resource_pack`), because monthly replenishment
 *    restores usage even when a depleted one-time pack never resets.
 * 3. Later reset timestamp first (unknown reset treated as Infinity).
 */
export function compareReachedLimits(a: PlanLimit, b: PlanLimit): number {
  const extraDiff = Number(Boolean(a.extraUsage)) - Number(Boolean(b.extraUsage))
  if (extraDiff !== 0) return extraDiff
  const packDiff = Number(isResourcePackLimit(a)) - Number(isResourcePackLimit(b))
  if (packDiff !== 0) return packDiff
  return (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity)
}

/**
 * The one window that tells whether an agent would stop a session on `model`: the used-up one that
 * resets last, since that is when the agent can run again, else the fullest at 90% or more, the
 * later reset on a tie. Only windows that hold the model back count, and a window past its reset
 * is skipped, since its reading is from before it. A window with no known reset is taken as the
 * last to reset, except that periodic windows take priority over additive resource packs when both
 * are exhausted. Null when none is used up or nearly.
 */
export function holdingLimit(
  limits: readonly PlanLimit[],
  model: ConfigOption | undefined,
  now: number,
): { limit: PlanLimit; reached: boolean } | null {
  const current = limitsHoldingModel(limits, model).filter(
    (limit) => limit.resetsAt === null || limit.resetsAt > now,
  )
  const anyHasCapacity = current.some(hasActiveCapacity)
  const hasActiveNonPack = current.some(
    (limit) => !isResourcePackLimit(limit) && hasActiveCapacity(limit),
  )
  const hasActiveResourcePack = current.some(
    (limit) => isResourcePackLimit(limit) && hasActiveCapacity(limit),
  )

  const blockingReached = current
    .filter(
      (limit) => isLimitExhausted(limit, now) && (!isResourcePackLimit(limit) || !anyHasCapacity),
    )
    .sort(compareReachedLimits)[0]
  if (blockingReached) return { limit: blockingReached, reached: true }

  if (!hasActiveResourcePack) {
    const coveredReached = current
      .filter((limit) => limit.extraUsage === true && limit.state === 'reached')
      .sort(compareReachedLimits)[0]
    if (coveredReached) return { limit: coveredReached, reached: true }
  }

  const resets = (limit: PlanLimit): number => limit.resetsAt ?? Infinity
  const used = (limit: PlanLimit): number => Math.round(limit.usedPercent ?? -1)
  const near = current
    .filter(
      (limit) =>
        !limit.extraUsage &&
        (!isResourcePackLimit(limit) || (!hasActiveNonPack && hasActiveCapacity(limit))) &&
        used(limit) >= NEAR_PERCENT,
    )
    .sort((a, b) => used(b) - used(a) || resets(b) - resets(a))[0]
  return near ? { limit: near, reached: false } : null
}

/**
 * The windows that keep work nobody watches, a Bot's or a routine's, from starting on `model`, the
 * agent's own when null: `holdingLimit`'s first, then the others used up or nearly. A window the
 * user lets extra usage cover holds nothing back. Empty when the work may start.
 */
export function unattendedLimits(
  limits: readonly PlanLimit[],
  modelOption: ConfigOption | undefined,
  model: string | null | undefined,
  now: number,
): PlanLimit[] {
  const chosen = typeof model === 'string' ? model.trim() : ''
  const target = chosen ? modelOptionForValue(modelOption, chosen) : modelOption
  const eligible = limits.filter((limit) => !limit.extraUsage)
  const first = holdingLimit(eligible, target, now)?.limit
  if (!first) return []
  const others = limitsHoldingModel(eligible, target).filter(
    (limit) =>
      limit !== first &&
      (limit.resetsAt === null || limit.resetsAt > now) &&
      // A resource pack holds only when no other window does, and the other way around.
      isResourcePackLimit(limit) === isResourcePackLimit(first) &&
      (isLimitExhausted(limit, now) || Math.round(limit.usedPercent ?? -1) >= NEAR_PERCENT),
  )
  return [first, ...others]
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
  const anyHasCapacity = limits.some(hasActiveCapacity)
  let reached: PlanLimit | null = null
  for (const limit of limits) {
    if (!isLimitExhausted(limit, now)) continue
    if (isResourcePackLimit(limit) && anyHasCapacity) continue
    if (!reached || compareReachedLimits(limit, reached) < 0) reached = limit
  }
  return reached
}

function pickTightestFromPool(
  limits: readonly PlanLimit[],
  now: number,
  tieBreakByReset = false,
): PlanLimit | null {
  if (limits.length === 0) return null
  const reached = pickExhaustedLimit(limits, now)
  if (reached) return reached

  const pickFullest = (pool: readonly PlanLimit[]): PlanLimit | null => {
    let fullest: PlanLimit | null = null
    for (const limit of pool) {
      if (limit.usedPercent === null) continue
      if (!fullest) {
        fullest = limit
        continue
      }
      const diff = limit.usedPercent - (fullest.usedPercent ?? -1)
      if (
        diff > 0 ||
        (tieBreakByReset &&
          diff === 0 &&
          (limit.resetsAt ?? Infinity) < (fullest.resetsAt ?? Infinity))
      ) {
        fullest = limit
      }
    }
    return fullest ?? pool[0] ?? null
  }

  const uncovered = limits.filter((limit) => !limit.extraUsage)
  const activeNonPack = uncovered.filter((limit) => !isResourcePackLimit(limit))
  if (activeNonPack.length > 0) return pickFullest(activeNonPack)

  const activePack = uncovered.filter(
    (limit) => isResourcePackLimit(limit) && hasActiveCapacity(limit),
  )
  if (activePack.length > 0) return pickFullest(activePack)

  if (uncovered.length > 0) return pickFullest(uncovered)

  const coveredReached = limits
    .filter(
      (limit) =>
        limit.state === 'reached' ||
        (limit.usedPercent !== null && Math.round(limit.usedPercent) >= 100),
    )
    .sort(compareReachedLimits)[0]
  return coveredReached ?? pickFullest(limits)
}

function pickTightestLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  return pickTightestFromPool(limits, now, false)
}

/**
 * Selects the active plan limit for compact session surfaces (such as the Composer tray):
 * skips expired windows, surfaces genuinely blocking limits first (preferring periodic windows
 * over additive resource packs on dual exhaustion), and switches seamlessly to an active resource
 * pack when the main pool is covered by `extraUsage: true`.
 */
export function selectActiveModelLimit(
  limits: readonly PlanLimit[],
  now: number,
): PlanLimit | null {
  const active = limits.filter((limit) => limit.resetsAt === null || limit.resetsAt > now)
  return pickTightestFromPool(active, now, true)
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

/**
 * Whether composer quota surfaces (tray pill and context popover) should render plan limits for
 * `account`: native subscription accounts always opt in, external quota accounts opt in when they
 * carry limits (excluding cloud proxies with no limits such as AWS Bedrock or Azure AI Foundry),
 * API keys / gateways / unauthenticated accounts stay hidden, and unknown accounts show whatever
 * limits the agent reports.
 */
export function showsPlanLimitsForAccount(
  account: Pick<AgentAccount, 'kind'> | null,
  limits: readonly PlanLimit[],
): boolean {
  if (!account) return limits.length > 0
  if (account.kind === 'account') return true
  return account.kind === 'external' && limits.length > 0
}
