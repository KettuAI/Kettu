// The effort levels each Claude model offers, by its name. The agent host and the menus read them
// here, so a level shown for a model of a provider is one its session takes.

import { canonicalClaudeModel } from './agents'

export type ClaudeFamily = 'fable' | 'opus' | 'sonnet' | 'haiku'

export const ALL_CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const CLAUDE_4_6_EFFORTS = ['low', 'medium', 'high', 'max'] as const

export const LEGACY_CLAUDE_3_RE =
  /(?:^|[^a-z0-9])claude-3(?:[.-]\d{1,2})?-(?:opus|sonnet|haiku)(?=$|[^a-z0-9])/
export const VERSIONED_CLAUDE_MODEL_RE =
  /(?:^|[^a-z0-9])(fable|opus|sonnet|haiku)[\s_-]+(\d{1,2})(?:[.-](\d{1,2})(?=$|[^0-9]))?(?=$|[^0-9])/

/**
 * Resolves documented Claude Code effort levels from a versioned Claude model id or label
 * (`code.claude.com/docs/en/model-config`). Returns `null` when `text` does not name a versioned
 * Claude model, `[]` when it names a known version that does not support effort (e.g. Haiku 4.5,
 * Sonnet 4.5, Opus 4.5, Claude 3.x), or the supported level list otherwise.
 */
export function documentedClaudeEfforts(
  text: string | undefined,
  restrictFamily?: ClaudeFamily,
): string[] | null {
  if (!text) return null
  const normalized = canonicalClaudeModel(text)
  if (LEGACY_CLAUDE_3_RE.test(normalized)) return []
  const match = VERSIONED_CLAUDE_MODEL_RE.exec(normalized)
  if (!match) return null
  const family = match[1] as ClaudeFamily
  if (restrictFamily && family !== restrictFamily) return null
  const major = Number(match[2])
  const minor = match[3] !== undefined ? Number(match[3]) : 0
  switch (family) {
    case 'fable':
      return [...ALL_CLAUDE_EFFORTS]
    case 'opus':
      if (major >= 5 || (major === 4 && minor >= 7)) return [...ALL_CLAUDE_EFFORTS]
      if (major === 4 && minor === 6) return [...CLAUDE_4_6_EFFORTS]
      return []
    case 'sonnet':
      if (major >= 5 || (major === 4 && minor >= 7)) return [...ALL_CLAUDE_EFFORTS]
      if (major === 4 && minor === 6) return [...CLAUDE_4_6_EFFORTS]
      return []
    case 'haiku':
      if (major >= 6 || (major === 5 && minor >= 5)) return [...ALL_CLAUDE_EFFORTS]
      return []
  }
}
