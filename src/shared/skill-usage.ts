// Pure helpers for tracking when installed Skills were last used from the thread model,
// determining whether a harness can report Skill usage, and classifying 30-day unused Skills.

import { harnessOf, type AgentId } from './agents'
import type { MarketSkill, SkillUsageEntry } from './marketplace'
import type { ThreadEntry, ToolEntry } from './thread'

/** A Skill unused for at least 30 days enters the "Not used in 30 days" filter. */
export const SKILL_UNUSED_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000

/** Recent updates stay in the Updates page's "Updated in the last 7 days" section for 7 days. */
export const RECENT_UPDATE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Folder-loading harnesses that can apply Skills silently without emitting a structured Skill load
 * event in the thread model. Other harnesses either emit a dedicated Skill tool call (Claude Code,
 * OpenCode), expand or read SKILL.md visibly (Pi), or read Skills through Kettu's `read_skill` tool.
 */
const UNOBSERVABLE_SKILL_HARNESSES: ReadonlySet<string> = new Set(['codex'])

/** Whether the harness reliably surfaces Skill usage through Kettu's thread model or MCP tools. */
export function isHarnessSkillUsageObservable(agentId: AgentId): boolean {
  return !UNOBSERVABLE_SKILL_HARNESSES.has(harnessOf(agentId))
}

function matchKnownSkill(raw: string | undefined, knownNames: ReadonlySet<string>): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/^['"`‘“]+|['"`’”]+$/g, '')
  if (!trimmed) return null
  if (knownNames.has(trimmed)) return trimmed
  const stripped = trimmed.replace(/^[/|$]+/, '')
  if (knownNames.has(stripped)) return stripped
  const colon = stripped.lastIndexOf(':')
  if (colon >= 0) {
    const suffix = stripped.slice(colon + 1)
    if (knownNames.has(suffix)) return suffix
  }
  return null
}

function isSkillToolTitle(title: string): boolean {
  const lower = title.toLowerCase()
  return (
    lower.includes('load skill') ||
    lower.includes('加载技能') ||
    lower.includes('read_skill') ||
    lower.includes('read a skill') ||
    lower === 'skill'
  )
}

function skillNameFromLocationPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/')
  const match = /\/([^/]+)\/SKILL\.md$/i.exec(normalized)
  return match?.[1] ?? null
}

function extractFromToolEntry(entry: ToolEntry, knownNames: ReadonlySet<string>): string[] {
  const found = new Set<string>()
  const add = (candidate: string | undefined) => {
    const matched = matchKnownSkill(candidate, knownNames)
    if (matched) found.add(matched)
  }

  // 1. Kettu's own `read_skill` tool attaches structured `{ name, folder, text }`.
  if (
    entry.structured &&
    typeof entry.structured.name === 'string' &&
    typeof entry.structured.folder === 'string'
  ) {
    add(entry.structured.name)
  }

  // 2. Structured JSON `rawInput` (Claude Code `Skill`, OpenCode `skill`, MCP `read_skill`).
  if (entry.rawInput) {
    const trimmed = entry.rawInput.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        if (typeof parsed.skill === 'string') add(parsed.skill)
        if (typeof parsed.skillName === 'string') add(parsed.skillName)
        if (typeof parsed.name === 'string' && isSkillToolTitle(entry.title)) {
          add(parsed.name)
        }
      } catch {
        // Ignore partial / non-JSON streaming inputs.
      }
    }
  }

  // 3. Dedicated Skill tool titles (Claude Code `Load skill: <name>`, OpenCode EN/zh-CN).
  const colonMatch = /^Load skill:\s*(.+)$/i.exec(entry.title.trim())
  if (colonMatch) add(colonMatch[1])

  const quotedMatch = /^(?:Load skill|加载技能)\s+['"‘](.+?)['"’]$/i.exec(entry.title.trim())
  if (quotedMatch) add(quotedMatch[1])

  // 4. Direct reads of `<skill-dir>/SKILL.md` in tool locations (e.g. Pi or Read tool).
  for (const loc of entry.locations) {
    const dirName = skillNameFromLocationPath(loc.path)
    if (dirName) add(dirName)
  }

  return [...found]
}

/**
 * Extracts installed Skill names invoked or loaded in a single live thread entry.
 * Only names present in `knownNames` are returned so unrelated commands or filenames are ignored.
 */
export function extractUsedSkillNamesFromEntry(
  entry: ThreadEntry,
  knownNames: ReadonlySet<string>,
): string[] {
  if (knownNames.size === 0) return []
  if (entry.kind === 'tool') return extractFromToolEntry(entry, knownNames)
  if (entry.kind !== 'user') return []

  const found = new Set<string>()
  const add = (candidate: string | undefined) => {
    const matched = matchKnownSkill(candidate, knownNames)
    if (matched) found.add(matched)
  }

  for (const part of entry.content) {
    if (part.type !== 'text' || !part.text) continue
    const text = part.text

    // Pi XML skill block: <skill name="foo" ...>
    for (const match of text.matchAll(/<skill\s+[^>]*\bname=["']([^"']+)["']/gi)) {
      add(match[1])
    }

    // Pi explicit slash form: /skill:foo
    for (const match of text.matchAll(/(?:^|\s)\/skill:([a-z0-9][a-z0-9_-]*)/gi)) {
      add(match[1])
    }

    // Leading slash invocation: /foo or /kettu:foo
    const leadingSlash = /^\s*\/([a-z0-9][a-z0-9_:-]*)(?=\s|$)/i.exec(text)
    if (leadingSlash) add(leadingSlash[1])

    // Codex explicit $skill mention: $foo
    for (const match of text.matchAll(/(?:^|\s)\$([a-z0-9][a-z0-9_-]*)(?=\s|$|[.,!?;:])/gi)) {
      add(match[1])
    }
  }

  return [...found]
}

export type SkillUsageStatusKind =
  'used' | 'stale' | 'never_fresh' | 'never_stale' | 'off' | 'unknown'

export interface EvaluatedSkillUsage {
  /** Whether at least one harness receiving this Skill can report usage. */
  observable: boolean
  kind: SkillUsageStatusKind
  /** True only for enabled, observable Skills unused for at least 30 days. */
  unusedIn30Days: boolean
  lastUsedAt: number | null
  disabledAt: number | null
}

/**
 * Evaluates a Skill's usage status and 30-day inactivity flag.
 * Where no harness assigned to the Skill can report usage, returns `kind: 'unknown'` and
 * `unusedIn30Days: false` so the UI shows nothing and excludes the Skill from the 30-day filter.
 */
export function evaluateSkillUsage(
  skill: Pick<MarketSkill, 'id' | 'on' | 'agents'>,
  entry: SkillUsageEntry | undefined,
  enabledAgents: readonly AgentId[],
  now: number,
  trackedSince?: number | null,
): EvaluatedSkillUsage {
  const assigned: readonly AgentId[] =
    skill.agents === 'all' ? enabledAgents : skill.agents.filter((id) => enabledAgents.includes(id))

  let observable = true
  if (skill.agents !== 'all' && skill.agents.length > 0) {
    observable = skill.agents.some((id) => isHarnessSkillUsageObservable(id))
  } else if (assigned.length > 0) {
    observable = assigned.some((id) => isHarnessSkillUsageObservable(id))
  }

  if (!skill.on) {
    return {
      observable,
      kind: 'off',
      unusedIn30Days: false,
      lastUsedAt: entry?.lastUsedAt ?? null,
      disabledAt: entry?.disabledAt ?? null,
    }
  }

  if (!observable) {
    return {
      observable: false,
      kind: 'unknown',
      unusedIn30Days: false,
      lastUsedAt: null,
      disabledAt: null,
    }
  }

  if (entry?.lastUsedAt != null) {
    const age = now - entry.lastUsedAt
    if (age >= SKILL_UNUSED_THRESHOLD_MS) {
      return {
        observable: true,
        kind: 'stale',
        unusedIn30Days: true,
        lastUsedAt: entry.lastUsedAt,
        disabledAt: null,
      }
    }
    return {
      observable: true,
      kind: 'used',
      unusedIn30Days: false,
      lastUsedAt: entry.lastUsedAt,
      disabledAt: null,
    }
  }

  const since = entry?.firstSeenAt ?? trackedSince ?? now
  if (now - since >= SKILL_UNUSED_THRESHOLD_MS) {
    return {
      observable: true,
      kind: 'never_stale',
      unusedIn30Days: true,
      lastUsedAt: null,
      disabledAt: null,
    }
  }

  return {
    observable: true,
    kind: 'never_fresh',
    unusedIn30Days: false,
    lastUsedAt: null,
    disabledAt: null,
  }
}

/** Whether a timestamp falls within the 7-day recent-updates window. */
export function isWithinRecentUpdateWindow(
  updatedAt: number | null | undefined,
  now: number,
): boolean {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return false
  const age = now - updatedAt
  return age >= -60_000 && age <= RECENT_UPDATE_WINDOW_MS
}
