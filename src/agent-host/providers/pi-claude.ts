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
