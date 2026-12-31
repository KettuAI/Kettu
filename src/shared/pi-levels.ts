// The thinking levels Pi offers for a model, as its launch on a model provider sets them and as the
// menus show them before a session exists.
//
// What Pi's Anthropic client has to be told about a Claude model. Pi never looks at the model's id:
// it keeps the budget form of thinking, which newer models answer with a 400, unless the model's
// entry says otherwise. Its own catalog carries these fields as data per model, so the rule here
// is the one that data follows (checked against @earendil-works/pi-ai 1.11.0).
// It differs in one safe way: a model that always thinks never gets a temperature either, which
// the API refuses beside thinking.

export interface PiClaudeTraits {
  compat: { forceAdaptiveThinking: true; supportsTemperature?: false }
  thinkingLevelMap: { off?: null; xhigh?: 'xhigh'; max: 'max' }
}

// A prefix is a path or a region or vendor made of letters (`anthropic/`, `us.anthropic.`, `aws-`).
// One with a digit names another model that only mentions Claude, such as a distilled one.
const PREFIX = String.raw`(?:^|[^a-z0-9._-])(?:[a-z]+[._-])*claude[._-]`
// At most two digits, so the date of `claude-sonnet-4-20250514` is no minor version.
const VERSION = String.raw`(\d{1,2})(?:[._-](\d{1,2}))?(?![a-z0-9])`
const FAMILY_FIRST = new RegExp(`${PREFIX}([a-z]+)[._-]?${VERSION}`)
const VERSION_FIRST = new RegExp(`${PREFIX}${VERSION}[._-]([a-z]+)`)
const LATEST = new RegExp(`${PREFIX}([a-z]+)[._-]latest(?![a-z0-9])`)

function claudeVersion(id: string): { family: string; version: number } | null {
  const text = id.toLowerCase()
  if (text.includes('distill')) return null
  const of = (family: string, major: string, minor: string | undefined) => ({
    family,
    version: Number(major) * 100 + Number(minor ?? 0),
  })
  const first = FAMILY_FIRST.exec(text)
  if (first) return of(first[1]!, first[2]!, first[3])
  const second = VERSION_FIRST.exec(text)
  if (second) return of(second[3]!, second[1]!, second[2])
  const latest = LATEST.exec(text)
  return latest ? { family: latest[1]!, version: Infinity } : null
}

/** The fields a Claude model from 4.6 on needs, or null for an older one and any other model. */
export function piClaudeTraits(id: string): PiClaudeTraits | null {
  const claude = claudeVersion(id)
  if (!claude || claude.version < 406) return null
  const { family, version } = claude
  const since47 = version >= 407
  // Thinking cannot be turned off on Opus and Sonnet from 5.5 on, nor on the families above them.
  const alwaysThinks =
    family === 'opus' || family === 'sonnet' ? version >= 505 : family !== 'haiku'
  return {
    compat: {
      forceAdaptiveThinking: true,
      ...(since47 ? { supportsTemperature: false as const } : {}),
    },
    thinkingLevelMap: {
      ...(alwaysThinks ? { off: null } : {}),
      ...(since47 ? { xhigh: 'xhigh' as const } : {}),
      max: 'max',
    },
  }
}

const PI_THINKING_LEVELS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/**
 * The levels Pi derives from a model's `reasoning` flag and optional `thinkingLevelMap`: `off` to
 * `high` unless one is null, and `xhigh` and `max` only when they are mapped.
 */
export function piThinkingLevels(model: {
  reasoning?: boolean
  thinkingLevelMap?: Readonly<Record<string, string | null | undefined>>
}): string[] {
  if (model.reasoning !== true) return []
  const map = model.thinkingLevelMap
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return typeof mapped === 'string'
    return true
  })
}

/** The thinking-level map a provider's model gets when it lists none of its own. */
export function piProviderThinkingLevelMap(
  id: string,
  protocol: string | null | undefined,
): PiClaudeTraits['thinkingLevelMap'] | { xhigh: 'xhigh'; max: 'max' } | undefined {
  if (protocol === 'anthropic' && isClaudeModel(id)) return piClaudeTraits(id)?.thinkingLevelMap
  return { xhigh: 'xhigh', max: 'max' }
}

function isClaudeModel(id: string): boolean {
  return claudeVersion(id) !== null || /^(?:[^/]+\/)?claude(?:[._-]|$)/i.test(id.trim())
}

/** The levels of a provider's model that lists none of its own, on the protocol Pi reaches it on. */
export function piProviderLevels(id: string, protocol: string | null | undefined): string[] {
  return piThinkingLevels({
    reasoning: true,
    thinkingLevelMap: piProviderThinkingLevelMap(id, protocol),
  })
}
