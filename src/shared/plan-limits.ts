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
 * The windows that hold back the model `model` has chosen. A per-model window, such as
 * `seven_day_fable` or a Codex pool, counts only on a model that names it, so a used-up Fable week
 * does not stop Opus; a window naming none of the menu's models or families counts for all of them,
 * and so does every window when the model is not known. Model-pool windows (such as Antigravity's
 * Gemini Models vs Claude and GPT models) match by explicit model list, scope branch, or model
 * family, and never fall back across disjoint model families.
 */
export function limitsForModel(
  limits: readonly PlanLimit[],
  model: ConfigOption | undefined,
): PlanLimit[] {
  const rawValue = typeof model?.value === 'string' ? model.value.trim() : ''
  if (!rawValue) return [...limits]
  const choices = model?.choices ?? []
  const baseValue = stripEffortValue(rawValue).toLowerCase()
  const current =
    choices.find((c) => c.value === rawValue) ??
    choices.find((c) => c.modelId === rawValue) ??
    choices.find(
      (c) => c.value.toLowerCase() === baseValue || c.modelId?.toLowerCase() === baseValue,
    )
  const known = words(rawValue, ...choices.flatMap((c) => [c.value, c.name, c.modelId]))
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
    const isGrouped = listed.length > 0
    const isScoped = isGrouped || (scope !== null && (families.size > 0 || scopeKnown))
    const exactModel = isGrouped && listed.some((name) => matchesModelName(own, name))
    const exactScope = branches.length > 0 && matchesScopeBranches(own, branches)
    const familyPool = hasFamilyOverlap(ownFamilies, poolFamilies)
    const sameFamily = hasFamilyOverlap(ownFamilies, families)
    const disjointFamily = ownFamilies.size > 0 && families.size > 0 && !sameFamily
    return {
      limit,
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
        return ownFamilies.size === 0
      }
      return entry.exactScope || entry.familyPool
    })
    .map((entry) => entry.limit)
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
  tool_calls: 'tool_calls',
  glm: 'usage',
}

// Window ids that carry a vendor's own suffix: a budget's id, a token window's unit, a GLM limit's
// type and a Kimi window's length.
const OTHER_PREFIXES: readonly (readonly [string, WindowKind])[] = [
  ['budget_', 'budget'],
  ['tokens_', 'tokens'],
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

  const ending = /_(five_hour|seven_day|monthly|annual|\d+_(?:minute|hour|day))$/.exec(id)
  const pooled = ending && named ? lengthOf(ending[1]!) : null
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

const DAY = 24 * 60 * 60_000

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

/** A plan limit notice: a window at 90%, used up, or reset after it was used up. */
export type PlanLimitNoticeLevel = 'near' | 'reached' | 'reset'

/** How full a plan limit is: under 70% used, 70 to 89%, or 90% and over. */
export type LimitLevel = 'ok' | 'warn' | 'bad'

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
