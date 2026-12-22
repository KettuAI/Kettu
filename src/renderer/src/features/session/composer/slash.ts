import {
  applySlashChoice,
  insertSkill,
  keepsCompletedSlash,
  leadingCommand,
  leadingCommands,
  leadingNames,
  nextSlashPopoverState,
  placeCommand,
  slashAt,
  slashPopoverAt,
  SlashPopoverTracker,
  startsSlashWord,
  type CompletedSlash,
  type SkillToken,
  type Slash,
  type SlashPopoverTrackerState,
} from '@shared/slash'
import { isSkillCommand, isStackableCommand, type SlashCommand } from '@shared/thread'
import { prioritizeSlashCommands } from '@renderer/features/swarm/swarm-model'

export {
  applySlashChoice,
  insertSkill,
  keepsCompletedSlash,
  leadingCommand,
  leadingCommands,
  leadingNames,
  nextSlashPopoverState,
  placeCommand,
  slashAt,
  slashPopoverAt,
  SlashPopoverTracker,
  type CompletedSlash,
  type Slash,
  type SlashPopoverTrackerState,
}

/** Characters that cleanly end an inline `/skill` token (matching `@shared/slash`). */
const SKILL_TOKEN_END = /[\s.,;:!?)\]}>'"。，；：！？）、]/

function endsSlashWord(text: string, pos: number): boolean {
  if (pos >= text.length) return true
  const ch = text[pos]!
  return SKILL_TOKEN_END.test(ch) || ch.charCodeAt(0) > 0x7f
}

/** Deduplicates and sorts skill names longest-first so shorter prefixes never shadow longer ones. */
export function sortSkillNames(skillNames: readonly string[]): string[] {
  return [...new Set(skillNames.filter(Boolean))].sort((a, b) => b.length - a.length)
}

/**
 * Finds every `/name` skill token in `text` using an already deduplicated, longest-first
 * `sortedSkillNames` list (same match semantics as `findSkillTokens` without per-call sorting).
 */
export function findSortedSkillTokens(
  text: string,
  sortedSkillNames: readonly string[],
): SkillToken[] {
  if (sortedSkillNames.length === 0 || !text.includes('/')) return []
  const tokens: SkillToken[] = []
  let i = 0
  while (i < text.length) {
    const at = text.indexOf('/', i)
    if (at < 0) break
    if (!startsSlashWord(text, at)) {
      i = at + 1
      continue
    }
    let matched: string | null = null
    for (const name of sortedSkillNames) {
      const end = at + 1 + name.length
      if (text.startsWith(name, at + 1) && endsSlashWord(text, end)) {
        matched = name
        break
      }
    }
    if (matched) {
      const to = at + 1 + matched.length
      tokens.push({ from: at, to, name: matched })
      i = to
    } else {
      i = at + 1
    }
  }
  return tokens
}

/** The commands whose name holds the query, those that start with it first, each in the agent's order. */
export function orderSlashMatches(
  commands: readonly SlashCommand[],
  query: string,
): SlashCommand[] {
  const needle = query.toLowerCase()
  const starts: SlashCommand[] = []
  const contains: SlashCommand[] = []
  for (const command of commands) {
    const name = command.name.toLowerCase()
    if (name.startsWith(needle)) starts.push(command)
    else if (name.includes(needle)) contains.push(command)
  }
  // 将多代理协作命令（/swarm board、/swarm）置顶于前缀匹配组前端，其余命令保持原序。
  return [...prioritizeSlashCommands(starts), ...contains]
}

export interface ActiveSlashItems {
  /** The commands the message starts with, each once: one, or several that stack. */
  commands: SlashCommand[]
  /** Distinct stackable skills referenced anywhere in the message, in order of first appearance. */
  skills: SlashCommand[]
}

interface SlashIndex {
  exclusiveNames: string[]
  stackableNames: string[]
  exclusiveByName: Map<string, SlashCommand>
  skillByName: Map<string, SlashCommand>
  sortedSkills: string[]
}

const slashIndexCache = new WeakMap<readonly SlashCommand[], SlashIndex>()

function indexSlashCommands(commands: readonly SlashCommand[]): SlashIndex {
  const cached = slashIndexCache.get(commands)
  if (cached) return cached
  const exclusiveNames: string[] = []
  const stackableNames: string[] = []
  const exclusiveByName = new Map<string, SlashCommand>()
  const skillByName = new Map<string, SlashCommand>()
  for (const command of commands) {
    if (isSkillCommand(command)) {
      if (!skillByName.has(command.name)) skillByName.set(command.name, command)
    } else {
      exclusiveNames.push(command.name)
      if (isStackableCommand(command)) stackableNames.push(command.name)
      if (!exclusiveByName.has(command.name)) exclusiveByName.set(command.name, command)
    }
  }
  const index: SlashIndex = {
    exclusiveNames,
    stackableNames,
    exclusiveByName,
    skillByName,
    sortedSkills: sortSkillNames([...skillByName.keys()]),
  }
  slashIndexCache.set(commands, index)
  return index
}

/** Resolves the leading commands and all active skills currently present in `text`. */
export function activeSlashItems(
  text: string,
  commands: readonly SlashCommand[],
): ActiveSlashItems {
  const { exclusiveNames, stackableNames, exclusiveByName, skillByName, sortedSkills } =
    indexSlashCommands(commands)
  const leading = leadingCommands(text, exclusiveNames, stackableNames)
  const led = leading.at(-1)?.to ?? 0
  const active = [...new Set(leading.map((token) => token.name))].flatMap(
    (name) => exclusiveByName.get(name) ?? [],
  )
  const skills: SlashCommand[] = []
  if (sortedSkills.length > 0) {
    const seen = new Set<string>()
    for (const token of findSortedSkillTokens(text, sortedSkills)) {
      if (token.from < led || seen.has(token.name)) continue
      seen.add(token.name)
      const entry = skillByName.get(token.name)
      if (entry) skills.push(entry)
    }
  }
  return { commands: active, skills }
}
