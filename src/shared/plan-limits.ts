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
  /plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model|failed\s+to\s+construct\s+executor|(?:plan\s+)?model\s+not\s+specified|no\s+model\s+specified|missing\s+model|invalid\s+model|unknown\s+model|authentication\s+required|\b(?:invalid_grant|unauthorized_client|invalid_client|deleted_client)\b|(?:please\s+)?sign\s+in\s+(?:again|first|with\s+your\s+account|to\s+(?:continue|use|view))|not\s+authenticated|not\s+logged\s+in|context_length_exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|尚未指定有效模型|未指定有效模型|缺少有效模型|模型参数无效|已登出|需要重新登录/i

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
  let id = limit.window
  let label = limit.label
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
    .sort((a, b) => resets(b) - resets(a))[0]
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
   * - For Antigravity: anchored to the Gemini primary pool, preferring its 5-hour window over
   *   its weekly window (then any other window in that pool).
   * - For all other harnesses: the tightest active window (exhausted first, then highest used%).
   */
  primary: PlanLimit | null
  /** True when `primary` is active (not expired) and exhausted. */
  primaryReached: boolean
  /**
   * Exhausted non-primary model pools (such as Claude / GPT on Antigravity), deduplicated to one
   * entry per pool in upstream order. Always empty for non-Antigravity harnesses.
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

function pickTightestLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  if (limits.length === 0) return null
  const resets = (limit: PlanLimit): number => limit.resetsAt ?? Infinity
  let reached: PlanLimit | null = null
  for (const limit of limits) {
    if (!isLimitExhausted(limit, now)) continue
    if (!reached || resets(limit) > resets(reached)) reached = limit
  }
  if (reached) return reached

  let fullest: PlanLimit | null = null
  for (const limit of limits) {
    if (limit.usedPercent === null) continue
    if (!fullest || limit.usedPercent > (fullest.usedPercent ?? -1)) fullest = limit
  }
  return fullest ?? limits[0] ?? null
}

interface LimitPoolBucket {
  key: string
  scope: string | null
  shortName: string
  limits: PlanLimit[]
  families: Set<ModelFamily>
}

function pickPoolSummaryLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  const findKind = (target: WindowKind): PlanLimit | null => {
    const matches = limits.filter((limit) => windowParts(limit).kind === target)
    if (matches.length === 0) return null
    return matches.find((limit) => limit.usedPercent !== null) ?? matches[0]!
  }
  return findKind('five_hour') ?? findKind('seven_day') ?? pickTightestLimit(limits, now)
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

/**
 * Selects the unified overall quota summary for an agent.
 *
 * Antigravity exposes independent model pools (Gemini primary vs. Claude / GPT secondary). Its
 * overall summary always anchors to the Gemini primary pool, preferring the 5-hour window over
 * the weekly window within that pool, and reports exhausted secondary pools separately so an
 * exhausted secondary pool never overwrites the overall summary with 0% / "Used up".
 *
 * Session-level checks continue to use `limitsForModel` / `holdingLimit` per active model.
 */
export function summarizeAgentPlanLimits(
  limits: readonly PlanLimit[],
  options: PlanLimitSummaryOptions,
): AgentPlanLimitSummary {
  const { harnessId = null, now, keepExpired = false } = options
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
    return { primary: null, primaryReached: false, exhaustedSecondary: [] }
  }

  if (harnessId !== 'antigravity') {
    const primary = pickTightestLimit(eligible, now)
    return {
      primary,
      primaryReached: primary !== null && isLimitExhausted(primary, now),
      exhaustedSecondary: [],
    }
  }

  const pools: LimitPoolBucket[] = []
  const byKey = new Map<string, LimitPoolBucket>()
  for (const limit of eligible) {
    const scope = windowParts(limit).scope?.trim() || null
    const key = scope ? scope.toLowerCase() : '__plan__'
    let bucket = byKey.get(key)
    if (!bucket) {
      bucket = {
        key,
        scope,
        shortName: shortLimitScope(limit) ?? scope ?? limit.label,
        limits: [],
        families: new Set(),
      }
      byKey.set(key, bucket)
      pools.push(bucket)
    }
    bucket.limits.push(limit)
    for (const family of limitFamilies(limit)) bucket.families.add(family)
  }

  const primaryPool = pickPrimaryAntigravityPool(pools)
  const primary = pickPoolSummaryLimit(primaryPool.limits, now)
  const primaryReached = primary !== null && isLimitExhausted(primary, now)

  const exhaustedSecondary: SecondaryPoolExhaustion[] = []
  for (const pool of pools) {
    if (pool.key === primaryPool.key) continue
    const exhausted = pool.limits.filter((limit) => isLimitExhausted(limit, now))
    if (exhausted.length === 0) continue
    const chosen = pickSecondaryExhaustedLimit(exhausted)
    exhaustedSecondary.push({
      limit: chosen,
      pool: pool.shortName,
      kind: windowParts(chosen).kind,
    })
  }

  return { primary, primaryReached, exhaustedSecondary }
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
