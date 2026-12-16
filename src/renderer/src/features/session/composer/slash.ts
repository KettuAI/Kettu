import {
  keepsCompletedSlash,
  nextSlashPopoverState,
  slashAt,
  slashPopoverAt,
  SlashPopoverTracker,
  startsSlashWord,
  type CompletedSlash,
  type SkillToken,
  type Slash,
  type SlashPopoverTrackerState,
} from '@shared/slash'
import { isSkillCommand, type SlashCommand } from '@shared/thread'
import { prioritizeSlashCommands } from '@renderer/features/swarm/swarm-model'

export {
  keepsCompletedSlash,
  nextSlashPopoverState,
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

/**
 * The length of the command the text starts with: `/` and one of the names exactly, case included,
 * since the agent receives the text as typed, then a space, a line break or nothing. 0 for none.
 */
export function leadingCommand(text: string, names: readonly string[]): number {
  const match = /^\/(\S+)(?=[ \n]|$)/.exec(text)
  return match && names.includes(match[1]) ? match[0].length : 0
}

/**
 * The text with an exclusive command at its start in place of the word `slash` was typing, and
 * where the caret goes: after the command when the word led the text, else where the word was.
 * Only a leading command whose name is in `names` is replaced, so stacked skills stay intact.
 */
export function placeCommand(
  text: string,
  slash: Slash,
  name: string,
  names: readonly string[],
): { text: string; caret: number } {
  const end = slash.start + 1 + slash.query.length
  const head = `/${name} `
  if (slash.start === 0) {
    const after = text.slice(end)
    return { text: `${head}${after.startsWith(' ') ? after.slice(1) : after}`, caret: head.length }
  }
  const before = text.slice(0, slash.start)
  const after = text.slice(end)
  let rest = before + (before.endsWith(' ') && after.startsWith(' ') ? after.slice(1) : after)
  let caret = before.length
  const led = leadingCommand(rest, names)
  if (led) {
    const drop = rest[led] === ' ' ? led + 1 : led
    rest = rest.slice(drop)
    caret -= drop
  }
  const blank = rest.length - rest.trimStart().length
  return { text: `${head}${rest.slice(blank)}`, caret: head.length + Math.max(0, caret - blank) }
}

/**
 * The text with a stackable skill inserted inline at the word `slash` was typing, leaving any
 * earlier skills or leading command untouched, and the caret after the trailing space.
 */
export function insertSkill(
  text: string,
  slash: Slash,
  name: string,
): { text: string; caret: number } {
  const end = slash.start + 1 + slash.query.length
  const before = `${text.slice(0, slash.start)}/${name}`
  const after = text.slice(end)
  const next = after.startsWith(' ') ? `${before}${after}` : `${before} ${after}`
  return { text: next, caret: before.length + 1 }
}

/**
 * Applies a chosen slash entry: stackable skills insert inline at `slash`, while exclusive
 * commands move to position 0 and replace only another leading exclusive command.
 */
export function applySlashChoice(
  text: string,
  slash: Slash,
  chosen: SlashCommand,
  commands: readonly SlashCommand[],
): { text: string; caret: number } {
  if (isSkillCommand(chosen)) return insertSkill(text, slash, chosen.name)
  const exclusive = commands.filter((c) => !isSkillCommand(c)).map((c) => c.name)
  return placeCommand(text, slash, chosen.name, exclusive)
}

export interface ActiveSlashItems {
  /** The leading exclusive command at position 0, if any. */
  command: SlashCommand | null
  /** Distinct stackable skills referenced anywhere in the message, in order of first appearance. */
  skills: SlashCommand[]
}

interface SlashIndex {
  exclusiveNames: string[]
  exclusiveByName: Map<string, SlashCommand>
  skillByName: Map<string, SlashCommand>
  sortedSkills: string[]
}

const slashIndexCache = new WeakMap<readonly SlashCommand[], SlashIndex>()

function indexSlashCommands(commands: readonly SlashCommand[]): SlashIndex {
  const cached = slashIndexCache.get(commands)
  if (cached) return cached
  const exclusiveNames: string[] = []
  const exclusiveByName = new Map<string, SlashCommand>()
  const skillByName = new Map<string, SlashCommand>()
  for (const command of commands) {
    if (isSkillCommand(command)) {
      if (!skillByName.has(command.name)) skillByName.set(command.name, command)
    } else {
      exclusiveNames.push(command.name)
      if (!exclusiveByName.has(command.name)) exclusiveByName.set(command.name, command)
    }
  }
  const index: SlashIndex = {
    exclusiveNames,
    exclusiveByName,
    skillByName,
    sortedSkills: sortSkillNames([...skillByName.keys()]),
  }
  slashIndexCache.set(commands, index)
  return index
}

/** Resolves the leading exclusive command and all active skills currently present in `text`. */
export function activeSlashItems(
  text: string,
  commands: readonly SlashCommand[],
): ActiveSlashItems {
  const { exclusiveNames, exclusiveByName, skillByName, sortedSkills } =
    indexSlashCommands(commands)
  const led = leadingCommand(text, exclusiveNames)
  const command = led ? (exclusiveByName.get(text.slice(1, led)) ?? null) : null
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
  return { command, skills }
}
